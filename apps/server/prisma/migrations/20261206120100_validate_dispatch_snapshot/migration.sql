BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE task_run VALIDATE CONSTRAINT task_run_dispatch_shape;
COMMIT;
