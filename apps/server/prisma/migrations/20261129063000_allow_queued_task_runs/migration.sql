-- The execution API can return QUEUED before the linked run completes.
-- Existing rows already satisfy the broader check, so install it without a blocking scan.
ALTER TABLE "task_run"
  DROP CONSTRAINT "task_run_status_check",
  ADD CONSTRAINT "task_run_status_check"
    CHECK ("status" IN ('QUEUED', 'RUNNING', 'DONE', 'PARTIAL', 'FAILED', 'CANCELLED')) NOT VALID;

ALTER TABLE "task_run" VALIDATE CONSTRAINT "task_run_status_check";
