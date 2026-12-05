BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TYPE "CooperationIntentStatus" ADD VALUE 'ERASED';
ALTER TABLE "cooperation_intent" ADD COLUMN "erased_at" TIMESTAMP(3);

COMMIT;
