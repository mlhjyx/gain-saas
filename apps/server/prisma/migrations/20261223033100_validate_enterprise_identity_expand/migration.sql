BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
ALTER TABLE public.users VALIDATE CONSTRAINT users_active_password;
COMMIT;
