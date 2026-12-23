BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.admin_identity VALIDATE CONSTRAINT intake_grant_pair;
COMMIT;
