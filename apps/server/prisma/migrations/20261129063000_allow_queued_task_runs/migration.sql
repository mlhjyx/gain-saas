-- The execution API can return QUEUED before the linked run completes.
-- Replace the check atomically without scanning existing rows under the table lock.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "task_run"
  DROP CONSTRAINT "task_run_status_check",
  ADD CONSTRAINT "task_run_status_check"
    CHECK ("status" IN ('QUEUED', 'RUNNING', 'DONE', 'PARTIAL', 'FAILED', 'CANCELLED')) NOT VALID;
COMMIT;
