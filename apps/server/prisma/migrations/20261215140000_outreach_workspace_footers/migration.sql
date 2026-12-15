-- L-S1-F: per-workspace outreach footer configuration (US CAN-SPAM postal address + FR/EU CNIL/GDPR source notice template).

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.outreach_workspace_footer_config (
  workspace_id              UUID PRIMARY KEY REFERENCES public.workspace(id) ON DELETE CASCADE,
  us_postal_address         TEXT,
  us_postal_address_source  VARCHAR(32),
  fr_source_notice_template TEXT,
  updated_by                VARCHAR(200),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'outreach_workspace_footer_config_us_source_check'
      AND conrelid = 'public.outreach_workspace_footer_config'::regclass
  ) THEN
    ALTER TABLE public.outreach_workspace_footer_config
      ADD CONSTRAINT outreach_workspace_footer_config_us_source_check
      CHECK (
        us_postal_address_source IS NULL
        OR us_postal_address_source IN ('manual', 'engine_auto')
      ) NOT VALID;
  END IF;
END $$;

ALTER TABLE public.outreach_workspace_footer_config
  VALIDATE CONSTRAINT outreach_workspace_footer_config_us_source_check;

ALTER TABLE public.outreach_workspace_footer_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_workspace_footer_config FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.outreach_workspace_footer_config FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.outreach_workspace_footer_config TO gain_saas_app;

DROP POLICY IF EXISTS tenant_isolation ON public.outreach_workspace_footer_config;
CREATE POLICY tenant_isolation ON public.outreach_workspace_footer_config
  FOR ALL TO gain_saas_app
  USING (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid);

COMMIT;
