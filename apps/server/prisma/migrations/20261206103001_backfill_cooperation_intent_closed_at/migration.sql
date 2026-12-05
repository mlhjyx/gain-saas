BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Historical closure times were not stored. The last update is an approximation.
UPDATE public.cooperation_intent
SET closed_at = updated_at
WHERE status = 'CLOSED' AND closed_at IS NULL;

COMMIT;
