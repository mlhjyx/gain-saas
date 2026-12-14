BEGIN;
SET LOCAL lock_timeout = '5s';

-- S-230: 合作表单留言放宽至 2000 字（PG 扩宽 VARCHAR 长度仅修改元数据，无表重写）。
ALTER TABLE public."cooperation_intent"
  ALTER COLUMN "message" TYPE VARCHAR(2000);

-- S-241: 采购录入来源渠道增加 phone（电话）与 social（社媒），先挂 NOT VALID 约束避免全表长锁。
ALTER TABLE public."purchase_source"
  ADD CONSTRAINT "purchase_source_shape_v2"
  CHECK (
    revision > 0
    AND origin IN ('manual', 'delivery', 'mail', 'form', 'chat')
    AND kind IN ('delivery', 'site', 'email', 'whatsapp', 'phone', 'social', 'fair', 'manual')
    AND (kind = 'delivery') = (delivery_id IS NOT NULL)
    AND (origin = 'delivery') = (kind = 'delivery')
  ) NOT VALID;

COMMIT;
