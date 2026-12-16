BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. 私密个人提醒的原截止时间与原子改期历史（仅本人可见，不写入管理员通用审计表）
ALTER TABLE "chat_personal_reminder"
  ADD COLUMN "original_due_at" TIMESTAMPTZ,
  ADD COLUMN "original_time_zone" TEXT,
  ADD COLUMN "reschedule_history" JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE "chat_personal_reminder" ADD CONSTRAINT "chat_personal_reminder_history_shape"
  CHECK (
    jsonb_typeof("reschedule_history") = 'array'
    AND ("original_time_zone" IS NULL OR char_length(trim("original_time_zone")) > 0)
  ) NOT VALID;

-- 仅授予新可写列 reschedule_history 的 UPDATE；original_due_at 与 original_time_zone 创建后保持不可变。
GRANT UPDATE ("reschedule_history") ON public."chat_personal_reminder" TO gain_saas_app;

-- 2. 允许仅附报价文件的草稿，商业条款为空时保持 NULL（不可伪造），且数据库层禁止未补齐条款进入确认/审批/生效态。
ALTER TABLE "purchase_quote_version"
  ALTER COLUMN "quantity_terms" DROP NOT NULL,
  ALTER COLUMN "currency" DROP NOT NULL,
  ALTER COLUMN "price_terms" DROP NOT NULL,
  ALTER COLUMN "incoterm" DROP NOT NULL,
  ALTER COLUMN "named_place" DROP NOT NULL,
  ALTER COLUMN "lead_time_terms" DROP NOT NULL,
  ALTER COLUMN "payment_terms" DROP NOT NULL;

ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_shape_v2"
  CHECK (
    revision > 0
    AND (currency IS NULL OR currency ~ '^[A-Z]{3}$')
    AND recipient_binding_hash ~ '^[0-9a-f]{64}$'
    AND terms_digest ~ '^[0-9a-f]{64}$'
    AND attachment_manifest_digest ~ '^[0-9a-f]{64}$'
    AND status IN ('draft', 'confirmed', 'pending_approval', 'approved', 'superseded', 'revoked')
    AND (NOT special_discount OR status <> 'confirmed')
    AND (status <> 'approved' OR (approved_by_membership_id IS NOT NULL AND approved_at IS NOT NULL))
    AND (status <> 'revoked' OR revoked_at IS NOT NULL)
    AND (
      (
        quantity_terms IS NOT NULL
        AND currency IS NOT NULL
        AND price_terms IS NOT NULL
        AND incoterm IS NOT NULL AND char_length(trim(incoterm)) > 0
        AND named_place IS NOT NULL AND char_length(trim(named_place)) > 0
        AND lead_time_terms IS NOT NULL
        AND payment_terms IS NOT NULL AND char_length(trim(payment_terms)) > 0
      )
      OR (
        status IN ('draft', 'revoked')
        AND jsonb_typeof(pending_fields) = 'array'
        AND jsonb_array_length(pending_fields) > 0
      )
    )
  ) NOT VALID;

COMMIT;
