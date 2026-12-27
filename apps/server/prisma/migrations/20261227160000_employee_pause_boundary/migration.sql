BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Historical pauses and writes by older applications keep a NULL ordinal.
ALTER TABLE public.employee_operation
  ADD COLUMN pause_ordinal integer,
  ADD CONSTRAINT employee_operation_pause_ordinal_check
    CHECK (pause_ordinal IS NULL OR (action = 'pause' AND pause_ordinal > 0)) NOT VALID;
COMMIT;

-- Release the exclusive lock before scanning existing rows.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.employee_operation VALIDATE CONSTRAINT employee_operation_pause_ordinal_check;
COMMIT;
