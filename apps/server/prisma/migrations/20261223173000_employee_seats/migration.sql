BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='membership'
    AND policyname='membership_definer_helper_select' AND current_user=ANY(roles)) THEN
    RAISE EXCEPTION 'EMPLOYEE_MIGRATION_REQUIRES_LOGIN_HELPER_OWNER';
  END IF;
END $$;

-- Distinguish enterprise rollout from a person's activation eligibility. Even
-- an initial execution excluded by the A backfill remains identity-only.
CREATE TABLE public.workspace_employee_policy (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  seat_limit integer CHECK (seat_limit > 0)
);
REVOKE ALL ON public.workspace_employee_policy FROM PUBLIC,gain_saas_app,gain_saas_admin;
ALTER TABLE public.workspace_employee_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_employee_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY employee_policy_owner ON public.workspace_employee_policy TO CURRENT_USER USING(true) WITH CHECK(true);
CREATE POLICY employee_policy_read ON public.workspace_employee_policy FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
GRANT SELECT ON public.workspace_employee_policy TO gain_saas_app;

-- Acquire the D writer lock before the backfill snapshot.
CREATE FUNCTION public.register_employee_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO public.workspace_employee_policy(workspace_id) VALUES (NEW.workspace_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.register_employee_policy() FROM PUBLIC,gain_saas_app;
CREATE TRIGGER register_employee_policy AFTER UPDATE OF executed_at ON public.enterprise_execution_clearance
  FOR EACH ROW WHEN (OLD.executed_at IS NULL AND NEW.executed_at IS NOT NULL AND NEW.previous_owner_id IS NULL)
  EXECUTE FUNCTION public.register_employee_policy();

INSERT INTO public.workspace_employee_policy(workspace_id)
  SELECT workspace_id FROM public.enterprise_execution_clearance
  WHERE executed_at IS NOT NULL AND previous_owner_id IS NULL;
CREATE OR REPLACE FUNCTION public.keep_owner_registry_closed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM public.workspace_employee_policy WHERE workspace_id=NEW.workspace_id) THEN
    NEW.enabled := false;
  END IF;
  RETURN NEW;
END $$;

-- Never silently leave an earlier enterprise running on an ambiguous rollout.
DO $$
DECLARE wid uuid;
BEGIN
  FOR wid IN SELECT workspace_id FROM public.workspace_employee_policy LOOP
    PERFORM set_config('app.current_workspace_id',wid::text,true);
    IF EXISTS (SELECT FROM public.workspace_registry WHERE workspace_id=wid AND enabled)
      THEN RAISE EXCEPTION 'RECONCILE_EMPLOYEE_ROLLOUT'; END IF;
  END LOOP;
END $$;

ALTER TABLE public.membership ADD COLUMN employee_name text, ADD COLUMN position text,
  ADD CONSTRAINT employee_position CHECK ((employee_name IS NULL AND position IS NULL)
    OR (employee_name IS NOT NULL AND length(btrim(employee_name)) BETWEEN 1 AND 80
      AND position IS NOT NULL AND position IN ('admin','supervisor','sales'))) NOT VALID;

CREATE TABLE public.employee_operation (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('create','cancel','resend')),
  fingerprint text NOT NULL,
  notification text NOT NULL CHECK(notification IN ('none','unavailable','pending','sent','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,request_id),
  CONSTRAINT employee_actor FOREIGN KEY(workspace_id,actor_id) REFERENCES public.membership(workspace_id,id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT employee_target FOREIGN KEY(workspace_id,membership_id) REFERENCES public.membership(workspace_id,id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
REVOKE ALL ON public.employee_operation FROM PUBLIC,gain_saas_app,gain_saas_admin;
ALTER TABLE public.employee_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_operation FORCE ROW LEVEL SECURITY;
CREATE POLICY employee_operation_scope ON public.employee_operation
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
GRANT SELECT,INSERT,UPDATE(notification) ON public.employee_operation TO gain_saas_app;

-- Keep reviews, contract writes and delivery credentials outside the tenant role.
-- Called under the approval and membership locks. Lock the policy while counting.
CREATE FUNCTION public.app_employee_authority() RETURNS TABLE(owner_id uuid,seat_limit integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  RETURN QUERY
    SELECT e.owner_membership_id,p.seat_limit
    FROM public.workspace_employee_policy p
    JOIN public.enterprise e USING(workspace_id)
    JOIN public.enterprise_owner_activation a ON a.workspace_id=p.workspace_id AND a.enterprise_id=e.id
    JOIN public.admin_application_review r ON r.reference=a.reference
    WHERE p.workspace_id=public.current_workspace_id() AND e.verification_status='verified'
      AND a.activated_at IS NOT NULL AND a.revoked_at IS NULL AND r.stage='approved'
      AND NOT EXISTS (SELECT FROM public.admin_application_review d WHERE d.stage='disputed'
        AND (d.subject_key=r.subject_key OR d.target_workspace_id=p.workspace_id))
    FOR SHARE OF p,e,a;
END $$;
REVOKE ALL ON FUNCTION public.app_employee_authority() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_employee_authority() TO gain_saas_app;
-- A cancellation also disables the login account. An unexpected second
-- employment must stop the operation even when it is outside tenant RLS.
CREATE FUNCTION public.app_pending_employee_is_unique(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.membership m
    WHERE m.id=target AND m.workspace_id=public.current_workspace_id() AND m.status='pending_activation'
      AND NOT EXISTS (SELECT FROM public.membership other WHERE other.user_id=m.user_id AND other.id<>m.id
        AND other.status NOT IN ('left','removed','departed','cancelled'))
  )
$$;
REVOKE ALL ON FUNCTION public.app_pending_employee_is_unique(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_pending_employee_is_unique(uuid) TO gain_saas_app;
COMMIT;
