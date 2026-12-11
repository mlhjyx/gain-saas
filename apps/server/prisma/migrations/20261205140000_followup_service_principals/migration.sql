BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.followup_service_principal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  job_code text NOT NULL CHECK (job_code IN (
    'imap_ingest', 'followup_scheduler', 'outcome_dispatch', 'outreach_send',
    'outreach_metrics', 'outreach_reconciliation', 'outreach_health', 'outreach_bounce_writeback'
  )),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, job_code)
);

ALTER TABLE public.followup_service_principal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.followup_service_principal FORCE ROW LEVEL SECURITY;
CREATE POLICY followup_service_principal_tenant_isolation ON public.followup_service_principal
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.followup_service_principal FROM PUBLIC, gain_saas_app;
GRANT SELECT ON public.followup_service_principal TO gain_saas_app;

CREATE FUNCTION public.app_followup_service_principal(requested_job text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  principal_id uuid;
BEGIN
  IF requested_job IS NULL OR requested_job NOT IN (
    'imap_ingest', 'followup_scheduler', 'outcome_dispatch', 'outreach_send',
    'outreach_metrics', 'outreach_reconciliation', 'outreach_health', 'outreach_bounce_writeback'
  ) THEN
    RAISE EXCEPTION 'unsupported follow-up job' USING ERRCODE = '22023';
  END IF;

  -- Provisioning and archiving serialize on the workspace row. Never re-enable a disabled principal.
  PERFORM 1 FROM public.workspace w
  WHERE w.id = ws AND w.status = 'ACTIVE' AND w.status_note IS DISTINCT FROM 'PURGED'
    AND NOT EXISTS (SELECT 1 FROM public.workspace_purge_receipt r WHERE r.workspace_id = ws)
  FOR SHARE OF w;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT p.id INTO principal_id
  FROM public.followup_service_principal p WHERE p.workspace_id = ws AND p.job_code = requested_job;
  IF NOT FOUND THEN
    INSERT INTO public.followup_service_principal (workspace_id, job_code)
    VALUES (ws, requested_job) ON CONFLICT (workspace_id, job_code) DO NOTHING;
  END IF;

  SELECT p.id INTO principal_id
  FROM public.followup_service_principal p WHERE p.workspace_id = ws AND p.job_code = requested_job AND p.enabled;
  RETURN principal_id;
END
$$;
REVOKE ALL ON FUNCTION public.app_followup_service_principal(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_followup_service_principal(text) TO gain_saas_app;

-- Apply the same FORCE RLS admission to historical active workspaces.
DO $$
DECLARE
  ws uuid;
  job text;
  previous_ws text := pg_catalog.current_setting('app.current_workspace_id', true);
BEGIN
  FOR ws IN SELECT id FROM public.workspace WHERE status = 'ACTIVE' ORDER BY id LOOP
    PERFORM pg_catalog.set_config('app.current_workspace_id', ws::text, true);
    FOREACH job IN ARRAY ARRAY[
      'imap_ingest', 'followup_scheduler', 'outcome_dispatch', 'outreach_send',
      'outreach_metrics', 'outreach_reconciliation', 'outreach_health', 'outreach_bounce_writeback'
    ] LOOP
      PERFORM public.app_followup_service_principal(job);
    END LOOP;
  END LOOP;
  PERFORM pg_catalog.set_config('app.current_workspace_id', coalesce(previous_ws, ''), true);
END
$$;

CREATE FUNCTION public.app_purge_followup_service_principals()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  deleted integer;
BEGIN
  PERFORM 1 FROM public.workspace WHERE id = ws AND status = 'ARCHIVED' AND status_note = 'PURGED' FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace service principals are not eligible for purge' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.followup_service_principal WHERE workspace_id = ws;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END
$$;
REVOKE ALL ON FUNCTION public.app_purge_followup_service_principals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_purge_followup_service_principals() TO gain_saas_app;

ALTER TABLE public.opportunity_outcome
  ADD COLUMN actor_kind text,
  ADD COLUMN service_principal_id uuid,
  ADD CONSTRAINT opportunity_outcome_actor_consistent CHECK (
    CASE actor_kind
      WHEN 'user' THEN service_principal_id IS NULL
      WHEN 'service' THEN source = 'SYSTEM' AND service_principal_id IS NOT NULL AND created_by = service_principal_id
      ELSE actor_kind IS NULL AND service_principal_id IS NULL
    END
  ) NOT VALID,
  ADD CONSTRAINT opportunity_outcome_workspace_id_service_principal_id_fkey
    FOREIGN KEY (workspace_id, service_principal_id)
    REFERENCES public.followup_service_principal(workspace_id, id)
    ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
CREATE INDEX opportunity_outcome_workspace_id_service_principal_id_idx
  ON public.opportunity_outcome(workspace_id, service_principal_id);

COMMIT;
