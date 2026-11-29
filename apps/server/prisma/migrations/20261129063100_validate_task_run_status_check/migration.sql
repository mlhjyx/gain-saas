-- The previous migration commits before validation takes its lighter lock.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "task_run" VALIDATE CONSTRAINT "task_run_status_check";
COMMIT;
