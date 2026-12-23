BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- These records predate any tenant. The public application can neither review
-- a submission nor grant an account, and data access is scoped per transaction.
CREATE TABLE public.enterprise_application (
  reference uuid PRIMARY KEY,
  request_id uuid NOT NULL UNIQUE,
  payload text NOT NULL,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','reviewing','needs_info','closed')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  code_hash text,
  code_expires_at timestamptz,
  CHECK ((code_hash IS NULL) = (code_expires_at IS NULL))
);
CREATE TABLE public.enterprise_supplement (
  id uuid PRIMARY KEY,
  reference uuid NOT NULL REFERENCES public.enterprise_application(reference) ON DELETE RESTRICT ON UPDATE RESTRICT,
  request_id uuid NOT NULL,
  payload text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reference,request_id)
);
ALTER TABLE public.enterprise_application ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_application FORCE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_supplement ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_supplement FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.enterprise_application, public.enterprise_supplement FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT (reference, request_id, payload), UPDATE (code_hash, code_expires_at)
  ON public.enterprise_application TO gain_saas_app;
GRANT SELECT, INSERT (id, reference, request_id, payload) ON public.enterprise_supplement TO gain_saas_app;

CREATE POLICY application_read ON public.enterprise_application FOR SELECT TO gain_saas_app USING (
  request_id = NULLIF(current_setting('app.intake_request',true),'')::uuid
  OR reference = NULLIF(current_setting('app.intake_reference',true),'')::uuid
);
CREATE POLICY application_submit ON public.enterprise_application FOR INSERT TO gain_saas_app
  WITH CHECK (request_id = NULLIF(current_setting('app.intake_request',true),'')::uuid AND status='received');
CREATE POLICY application_verify ON public.enterprise_application FOR UPDATE TO gain_saas_app
  USING (reference = NULLIF(current_setting('app.intake_reference',true),'')::uuid)
  WITH CHECK (reference = NULLIF(current_setting('app.intake_reference',true),'')::uuid);
CREATE POLICY supplement_scope ON public.enterprise_supplement TO gain_saas_app
  USING (reference = NULLIF(current_setting('app.intake_reference',true),'')::uuid)
  WITH CHECK (reference = NULLIF(current_setting('app.intake_reference',true),'')::uuid);
COMMIT;
