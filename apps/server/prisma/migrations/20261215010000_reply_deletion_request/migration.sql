BEGIN;
SET LOCAL lock_timeout = '5s';
-- Informational classification only. No consent, suppression or data deletion.
ALTER TYPE "OutreachReplyClassification" ADD VALUE 'DELETION_REQUEST';
COMMIT;
