BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.workspace ADD COLUMN inactive_since timestamp(3);

-- The last recorded status update is a conservative lower bound on continuous inactivity.
UPDATE public.workspace
SET inactive_since = status_updated_at
WHERE status IN ('DISABLED', 'ARCHIVED')
  AND status_note IS DISTINCT FROM 'PURGED'
  AND status_updated_by IS NOT NULL
  AND status_updated_at BETWEEN created_at AND (clock_timestamp() AT TIME ZONE 'UTC');

CREATE FUNCTION public.workspace_track_inactive_since()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'ACTIVE' THEN
    NEW.inactive_since := NULL;
  ELSIF NEW.status_note IS NOT DISTINCT FROM 'PURGED' THEN
    -- Keep the original inactive date on the purged workspace shell.
    IF TG_OP = 'UPDATE' THEN
      NEW.inactive_since := OLD.inactive_since;
    END IF;
  ELSIF TG_OP = 'INSERT' OR OLD.inactive_since IS NULL OR OLD.status = 'ACTIVE' THEN
    NEW.inactive_since := clock_timestamp() AT TIME ZONE 'UTC';
  ELSE
    NEW.inactive_since := OLD.inactive_since;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER workspace_track_inactive_since
BEFORE INSERT OR UPDATE OF status ON public.workspace
FOR EACH ROW EXECUTE FUNCTION public.workspace_track_inactive_since();

CREATE TABLE public.workspace_purge_approval (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  inactive_since timestamp(3),
  requested_by uuid NOT NULL,
  reason varchar(500) NOT NULL,
  requested_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_by uuid,
  approved_at timestamp(3),
  expires_at timestamp(3) NOT NULL,
  consumed_at timestamp(3)
);
CREATE INDEX workspace_purge_approval_workspace_id_requested_at_idx
  ON public.workspace_purge_approval (workspace_id, requested_at);

ALTER TABLE public.workspace_purge_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_purge_approval FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_purge_approval_tenant_isolation ON public.workspace_purge_approval
  TO gain_saas_app
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.workspace_purge_approval FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.workspace_purge_approval TO gain_saas_app;

ALTER TABLE public.workspace_purge_receipt
  ADD COLUMN exception_approval_id uuid,
  ADD COLUMN exception_reason varchar(500),
  ADD COLUMN approved_by uuid,
  ADD COLUMN approved_at timestamp(3);
CREATE UNIQUE INDEX workspace_purge_receipt_exception_approval_id_key
  ON public.workspace_purge_receipt (exception_approval_id);

COMMIT;
