BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- No backfill. The tenant application only consumes explicit appointments.
CREATE TABLE public.employee_project_access (
  workspace_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  position text NOT NULL CHECK (position IN ('owner','admin','supervisor','sales')),
  scope text NOT NULL CHECK (scope IN ('self','department','enterprise')),
  department_id uuid,
  revoked_at timestamptz,
  PRIMARY KEY (workspace_id,membership_id),
  FOREIGN KEY (workspace_id,membership_id) REFERENCES public.membership(workspace_id,id)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  CHECK (scope <> 'enterprise' OR position IN ('owner','admin')),
  CHECK (scope <> 'department' OR (position <> 'sales' AND department_id IS NOT NULL))
);
CREATE TABLE public.employee_project_collaboration (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  owner_membership_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (workspace_id,project_id,membership_id),
  FOREIGN KEY (workspace_id,project_id) REFERENCES public.purchase_project(workspace_id,id)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  FOREIGN KEY (workspace_id,owner_membership_id) REFERENCES public.membership(workspace_id,id)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  FOREIGN KEY (workspace_id,membership_id) REFERENCES public.membership(workspace_id,id)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  CHECK (membership_id <> owner_membership_id AND isfinite(expires_at))
);
CREATE INDEX employee_project_collaborator ON public.employee_project_collaboration (workspace_id,membership_id);
CREATE INDEX employee_project_grant_owner ON public.employee_project_collaboration (workspace_id,owner_membership_id);

ALTER TABLE public.employee_project_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_project_access FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_project_collaboration ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_project_collaboration FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_project_access,public.employee_project_collaboration FROM PUBLIC,gain_saas_admin,gain_saas_app;
CREATE POLICY project_access_owner ON public.employee_project_access TO CURRENT_USER USING(true) WITH CHECK(true);
CREATE POLICY project_collaboration_owner ON public.employee_project_collaboration TO CURRENT_USER USING(true) WITH CHECK(true);
CREATE POLICY project_access_read ON public.employee_project_access FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
CREATE POLICY project_collaboration_read ON public.employee_project_collaboration FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
GRANT SELECT ON public.employee_project_access,public.employee_project_collaboration TO gain_saas_app;

-- Revocation is part of the original write, including a pause followed by
-- reinstatement or a reassignment back to the same person.
CREATE FUNCTION public.retire_employee_project_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='membership' THEN
    UPDATE public.employee_project_access SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.id AND revoked_at IS NULL;
    UPDATE public.employee_project_collaboration SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND (membership_id=OLD.id OR owner_membership_id=OLD.id)
        AND revoked_at IS NULL;
  ELSE
    UPDATE public.employee_project_collaboration SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND project_id=OLD.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.retire_employee_project_access() FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER retire_project_appointment AFTER UPDATE OF status,role,position,user_id ON public.membership
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.role IS DISTINCT FROM NEW.role
    OR OLD.position IS DISTINCT FROM NEW.position OR OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION public.retire_employee_project_access();
CREATE TRIGGER retire_project_sharing AFTER UPDATE OF owner_membership_id ON public.purchase_project
  FOR EACH ROW WHEN (OLD.owner_membership_id IS DISTINCT FROM NEW.owner_membership_id)
  EXECUTE FUNCTION public.retire_employee_project_access();
COMMIT;
