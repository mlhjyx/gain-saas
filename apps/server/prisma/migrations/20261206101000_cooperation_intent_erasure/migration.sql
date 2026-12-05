BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TYPE "CooperationIntentStatus" ADD VALUE IF NOT EXISTS 'ERASED';
-- Cast to text because PostgreSQL cannot use a new enum value before commit.
ALTER TABLE "cooperation_intent"
  ADD COLUMN "erased_at" TIMESTAMP(3),
  ADD CONSTRAINT "cooperation_intent_erased_pii_cleared_chk" CHECK (
    ("status"::text = 'ERASED') = ("erased_at" IS NOT NULL)
    AND ("erased_at" IS NULL OR (
      "name" = '' AND "email" = ''
      AND "company" IS NULL AND "contact" IS NULL AND "industry" IS NULL
      AND "region" IS NULL AND "message" IS NULL AND "note" IS NULL
      AND "ip_hash" IS NULL AND "user_agent" IS NULL AND "handled_by" IS NULL AND "handled_at" IS NULL
    ))
  ) NOT VALID;

COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "cooperation_intent" VALIDATE CONSTRAINT "cooperation_intent_erased_pii_cleared_chk";

COMMIT;
