-- 疑似拒联待核（试点）。只新增表、约束、触发器与权限，不改动已有表的数据。
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "outreach_recipient_review" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "kind" TEXT NOT NULL,
    "address_key" TEXT NOT NULL,
    "recipient_email" TEXT NOT NULL,
    "contact_ref" UUID NOT NULL,
    "contact_point_id" UUID,
    "batch_id" UUID NOT NULL,
    "draft_id" UUID NOT NULL,
    "send_id" UUID NOT NULL,
    "reply_id" UUID NOT NULL,
    "inbound_message_id" UUID,
    "mailbox_id" UUID,
    "message_digest" CHAR(64) NOT NULL,
    "source" TEXT NOT NULL,
    "sender_verified" BOOLEAN NOT NULL,
    "signals" JSONB NOT NULL,
    "long_reply" BOOLEAN NOT NULL,
    "subject_only" BOOLEAN NOT NULL,
    "automatic" BOOLEAN NOT NULL,
    "legacy_action" TEXT NOT NULL,
    "excerpt" TEXT,
    "review_original" TEXT,
    "excerpt_truncated" BOOLEAN NOT NULL DEFAULT false,
    "original_erased_at" TIMESTAMPTZ,
    "received_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMPTZ,
    "decided_by" UUID,
    "decision_note" VARCHAR(500),
    "decision_command_id" UUID,
    "decision_digest" CHAR(64),
    "consent_id" UUID,
    "suppression_queue_id" UUID,
    "decision_local_stop" TEXT,
    "decision_sync" TEXT,

    CONSTRAINT "outreach_recipient_review_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "outreach_recipient_review_workspace_id_id_key" ON "outreach_recipient_review"("workspace_id", "id");
CREATE UNIQUE INDEX "outreach_recipient_review_workspace_id_message_digest_key" ON "outreach_recipient_review"("workspace_id", "message_digest");
CREATE UNIQUE INDEX "outreach_recipient_review_workspace_id_reply_id_key" ON "outreach_recipient_review"("workspace_id", "reply_id");
CREATE UNIQUE INDEX "outreach_recipient_review_workspace_id_decision_command_id_key" ON "outreach_recipient_review"("workspace_id", "decision_command_id");
CREATE INDEX "outreach_recipient_review_workspace_id_address_key_status_idx" ON "outreach_recipient_review"("workspace_id", "address_key", "status");
CREATE INDEX "outreach_recipient_review_workspace_id_status_created_at_id_idx" ON "outreach_recipient_review"("workspace_id", "status", "created_at", "id");

ALTER TABLE "outreach_recipient_review" ADD CONSTRAINT "outreach_recipient_review_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "outreach_recipient_review" ADD CONSTRAINT "outreach_recipient_review_workspace_id_send_id_fkey"
  FOREIGN KEY ("workspace_id", "send_id") REFERENCES "outreach_send"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "outreach_recipient_review" ADD CONSTRAINT "outreach_recipient_review_workspace_id_reply_id_fkey"
  FOREIGN KEY ("workspace_id", "reply_id") REFERENCES "outreach_reply"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
-- 只清空 inbound_message_id，保留 workspace_id。
ALTER TABLE "outreach_recipient_review" ADD CONSTRAINT "outreach_recipient_review_workspace_id_inbound_message_id_fkey"
  FOREIGN KEY ("workspace_id", "inbound_message_id") REFERENCES "followup_message"("workspace_id", "id")
  ON DELETE SET NULL ("inbound_message_id") ON UPDATE CASCADE NOT VALID;

ALTER TABLE "outreach_recipient_review" ADD CONSTRAINT "outreach_recipient_review_shape" CHECK (
  status IN ('PENDING', 'CONFIRMED', 'DISMISSED')
  AND kind IN ('REFUSAL', 'REPORT')
  AND source IN ('imap', 'manual')
  AND legacy_action IN ('NONE', 'OPT_OUT', 'UNSUBSCRIBE', 'COMPLAINT')
  AND message_digest ~ '^[0-9a-f]{64}$'
  AND jsonb_typeof(signals) = 'array'
  AND length(address_key) BETWEEN 1 AND 256
  AND (status = 'PENDING') = (decided_at IS NULL)
  AND (status = 'PENDING') = (decided_by IS NULL)
  AND (status = 'PENDING') = (decision_command_id IS NULL)
  AND (status = 'PENDING') = (decision_digest IS NULL)
  AND (decision_digest IS NULL OR decision_digest ~ '^[0-9a-f]{64}$')
  AND (status = 'CONFIRMED' OR (consent_id IS NULL AND suppression_queue_id IS NULL
    AND decision_local_stop IS NULL AND decision_sync IS NULL))
  AND (decision_local_stop IS NULL OR decision_local_stop IN ('written', 'existing'))
  AND (decision_sync IS NULL OR decision_sync IN ('queued', 'local_only', 'skipped_invalid'))
  AND (status = 'PENDING' OR excerpt IS NULL)
  AND (original_erased_at IS NULL OR excerpt IS NULL)
  AND (review_original IS NULL OR (status = 'PENDING' AND original_erased_at IS NULL AND source = 'manual'))
) NOT VALID;

-- 已裁决事项不得改判或重开；已清空的摘录与擦除标记不可恢复。
CREATE FUNCTION public.outreach_recipient_review_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.status <> 'PENDING' AND (
    NEW.status IS DISTINCT FROM OLD.status OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
    OR NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
    OR NEW.decision_command_id IS DISTINCT FROM OLD.decision_command_id
    OR NEW.decision_digest IS DISTINCT FROM OLD.decision_digest
    OR NEW.consent_id IS DISTINCT FROM OLD.consent_id
    OR NEW.suppression_queue_id IS DISTINCT FROM OLD.suppression_queue_id
    OR NEW.decision_local_stop IS DISTINCT FROM OLD.decision_local_stop
    OR NEW.decision_sync IS DISTINCT FROM OLD.decision_sync
  ) THEN
    RAISE EXCEPTION 'RECIPIENT_REVIEW_DECIDED' USING ERRCODE = '23514';
  END IF;
  IF OLD.inbound_message_id IS NOT NULL AND NEW.inbound_message_id IS NULL THEN
    NEW.excerpt := NULL;
    NEW.review_original := NULL;
    NEW.excerpt_truncated := false;
    NEW.original_erased_at := coalesce(OLD.original_erased_at, clock_timestamp());
  END IF;
  IF (NEW.review_original IS NOT NULL AND NEW.review_original IS DISTINCT FROM OLD.review_original)
    OR (OLD.excerpt IS NULL AND NEW.excerpt IS NOT NULL)
    OR (OLD.original_erased_at IS NOT NULL AND NEW.original_erased_at IS DISTINCT FROM OLD.original_erased_at) THEN
    RAISE EXCEPTION 'RECIPIENT_REVIEW_ERASURE_FINAL' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outreach_recipient_review_guard BEFORE UPDATE ON public.outreach_recipient_review
  FOR EACH ROW EXECUTE FUNCTION public.outreach_recipient_review_guard();

-- 原邮件被擦除或冻结时，在同一事务内清空待核摘录（调用方的空间上下文与行级权限照常生效）。
CREATE FUNCTION public.outreach_recipient_review_erase_original() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.erased_at IS NOT NULL AND OLD.erased_at IS NULL)
    OR (NEW.erasure_hold_at IS NOT NULL AND OLD.erasure_hold_at IS NULL) THEN
    UPDATE public.outreach_recipient_review
       SET excerpt = NULL, review_original = NULL, excerpt_truncated = false,
           original_erased_at = coalesce(original_erased_at, clock_timestamp())
     WHERE workspace_id = NEW.workspace_id AND inbound_message_id = NEW.id
       AND (excerpt IS NOT NULL OR original_erased_at IS NULL);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER followup_message_recipient_review_erasure AFTER UPDATE OF erased_at, erasure_hold_at
  ON public.followup_message FOR EACH ROW EXECUTE FUNCTION public.outreach_recipient_review_erase_original();

ALTER TABLE public.outreach_recipient_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_recipient_review FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.outreach_recipient_review FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, DELETE ON public.outreach_recipient_review TO gain_saas_app;
GRANT UPDATE (status, decided_at, decided_by, decision_note, decision_command_id, decision_digest, consent_id,
  suppression_queue_id, decision_local_stop, decision_sync, excerpt, review_original, excerpt_truncated, original_erased_at)
  ON public.outreach_recipient_review TO gain_saas_app;
CREATE POLICY tenant_read ON public.outreach_recipient_review FOR SELECT TO gain_saas_app
  USING (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid);
CREATE POLICY tenant_insert ON public.outreach_recipient_review FOR INSERT TO gain_saas_app
  WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid
    AND status = 'PENDING');
CREATE POLICY tenant_update ON public.outreach_recipient_review FOR UPDATE TO gain_saas_app
  USING (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid);
-- 仅已确认物理清理的空间可删除。
CREATE POLICY tenant_purge ON public.outreach_recipient_review FOR DELETE TO gain_saas_app
  USING (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM public.workspace w WHERE w.id = workspace_id
      AND w.status = 'ARCHIVED' AND w.status_note = 'PURGED'));
REVOKE ALL ON FUNCTION public.outreach_recipient_review_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.outreach_recipient_review_erase_original() FROM PUBLIC;
COMMIT;

-- 新表为空，单独事务校验约束。
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public."outreach_recipient_review" VALIDATE CONSTRAINT "outreach_recipient_review_workspace_id_fkey";
ALTER TABLE public."outreach_recipient_review" VALIDATE CONSTRAINT "outreach_recipient_review_workspace_id_send_id_fkey";
ALTER TABLE public."outreach_recipient_review" VALIDATE CONSTRAINT "outreach_recipient_review_workspace_id_reply_id_fkey";
ALTER TABLE public."outreach_recipient_review" VALIDATE CONSTRAINT "outreach_recipient_review_workspace_id_inbound_message_id_fkey";
ALTER TABLE public."outreach_recipient_review" VALIDATE CONSTRAINT "outreach_recipient_review_shape";
COMMIT;
