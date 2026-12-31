BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "event_inbox" ADD COLUMN "projection_applied_at" TIMESTAMPTZ;
COMMIT;
