BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.admin_workspace_grant VALIDATE CONSTRAINT admin_workspace_grant_role_check;
COMMIT;
