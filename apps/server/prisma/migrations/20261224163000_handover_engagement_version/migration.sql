BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
-- The existing tenant policy and owner update grant still apply.
GRANT UPDATE (version) ON public.followup_engagement TO gain_saas_app;
COMMIT;
