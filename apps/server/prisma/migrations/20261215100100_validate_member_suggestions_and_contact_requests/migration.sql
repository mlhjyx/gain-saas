BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public."company_onboarding_suggestion" VALIDATE CONSTRAINT "company_onboarding_suggestion_workspace_id_fkey";
ALTER TABLE public."contact_lookup_request" VALIDATE CONSTRAINT "contact_lookup_request_workspace_id_fkey";
ALTER TABLE public."company_onboarding_suggestion" VALIDATE CONSTRAINT "company_onboarding_suggestion_shape";
ALTER TABLE public."contact_lookup_request" VALIDATE CONSTRAINT "contact_lookup_request_shape";
COMMIT;
