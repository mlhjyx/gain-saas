BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE task_run VALIDATE CONSTRAINT task_run_dispatch_shape_v3;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE task_run DROP CONSTRAINT IF EXISTS task_run_dispatch_shape_v2;
COMMIT;
