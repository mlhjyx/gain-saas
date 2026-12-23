BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.employee_operation VALIDATE CONSTRAINT employee_operation_action_check;
COMMIT;
