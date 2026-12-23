BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_app','gain_saas_admin') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='membership'
      AND policyname='membership_definer_helper_select' AND current_user=ANY(roles)
  ) THEN RAISE EXCEPTION 'EMPLOYEE_ACTIVATION_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- Existing action keys remain unique across the entire employee lifecycle.
-- New pauses and appointments bind the current person, not just a mailbox.
ALTER TABLE public.employee_operation
  ADD COLUMN handover_ref uuid,
  ADD COLUMN subject_binding text,
  DROP CONSTRAINT employee_operation_action_check,
  ADD CONSTRAINT employee_operation_action_check CHECK (
    action IN ('create','cancel','resend') OR (action IN ('pause','resume') AND notification='none')
      OR (action='assign' AND notification='none' AND handover_ref IS NOT NULL AND subject_binding IS NOT NULL)
  ) NOT VALID;

-- Only disclose the last completed handover for a current, in-scope
-- membership. Never grant Web direct access to the management ledger.
CREATE FUNCTION public.app_employee_handover(target uuid)
RETURNS TABLE(reference uuid, sole boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT (
    SELECT c.reference FROM public.enterprise_execution_clearance c
    WHERE c.workspace_id=m.workspace_id AND c.previous_owner_id=m.id AND c.executed_at IS NOT NULL
    ORDER BY c.executed_at DESC, c.reference DESC LIMIT 1
  ), NOT EXISTS (
    SELECT FROM public.membership other WHERE other.user_id=m.user_id AND other.id<>m.id
      AND other.status NOT IN ('left','removed','departed','cancelled')
  )
  FROM public.membership m
  WHERE m.id=target AND m.workspace_id=public.current_workspace_id() AND m.status IN ('active','paused')
$$;
REVOKE ALL ON FUNCTION public.app_employee_handover(uuid) FROM PUBLIC,gain_saas_admin;
GRANT EXECUTE ON FUNCTION public.app_employee_handover(uuid) TO gain_saas_app;
COMMIT;
