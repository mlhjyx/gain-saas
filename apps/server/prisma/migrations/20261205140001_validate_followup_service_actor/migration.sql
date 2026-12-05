BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.opportunity_outcome VALIDATE CONSTRAINT opportunity_outcome_actor_consistent;
ALTER TABLE public.opportunity_outcome VALIDATE CONSTRAINT opportunity_outcome_workspace_id_service_principal_id_fkey;
COMMIT;
