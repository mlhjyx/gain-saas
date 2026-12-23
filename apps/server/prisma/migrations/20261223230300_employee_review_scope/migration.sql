BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_app','gain_saas_admin') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='admin_application_review'
      AND policyname='review_definer' AND current_user=ANY(roles)
  ) OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='enterprise_execution_clearance'
      AND policyname='execution_owner' AND current_user=ANY(roles)
  ) THEN RAISE EXCEPTION 'EMPLOYEE_REVIEW_REQUIRES_REVIEW_HELPER_OWNER'; END IF;
END $$;

-- A handover may be followed by another one. Each completed handover
-- authorizes only one appointment of that particular former owner.
CREATE UNIQUE INDEX employee_assignment_once ON public.employee_operation
  (workspace_id,membership_id,handover_ref) WHERE action='assign';

-- Only return a decision for the caller's current workspace. Legacy
-- companies can lack an initial activation, even after a formal transfer.
-- Match an explicit target or a subject from an executed clearance.
CREATE FUNCTION public.app_employee_undisputed() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.current_workspace_id() IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.admin_application_review d
    WHERE d.stage='disputed' AND (
      d.target_workspace_id=public.current_workspace_id() OR EXISTS (
        SELECT FROM public.enterprise_execution_clearance c
        JOIN public.admin_application_review r ON r.reference=c.reference
        WHERE c.workspace_id=public.current_workspace_id() AND c.executed_at IS NOT NULL
          AND r.subject_key=d.subject_key
      )
    )
  )
$$;
REVOKE ALL ON FUNCTION public.app_employee_undisputed() FROM PUBLIC,gain_saas_admin;
GRANT EXECUTE ON FUNCTION public.app_employee_undisputed() TO gain_saas_app;
COMMIT;
