BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.admin_identity
  VALIDATE CONSTRAINT platform_grant_pair;

COMMIT;
