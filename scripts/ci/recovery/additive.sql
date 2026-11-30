BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE public.wallet_hold ADD COLUMN ci_recovery_note text;
COMMIT;
