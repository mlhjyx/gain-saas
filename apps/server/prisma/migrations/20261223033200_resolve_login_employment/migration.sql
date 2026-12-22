BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Expand only. No existing workspace is automatically certified or assigned an owner.
-- The migration role must see the same membership set as the existing login helpers.
DO $$
BEGIN
  IF current_user = 'gain_saas_app' OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'membership'
      AND policyname = 'membership_definer_helper_select' AND current_user = ANY(roles)
  ) THEN
    RAISE EXCEPTION 'EMPLOYMENT_MIGRATION_REQUIRES_LOGIN_HELPER_OWNER';
  END IF;
END $$;

-- Zero rows permits checking a legacy application. Any other ambiguity returns
-- a single review result with no employer identifiers, even on a disabled space.
CREATE FUNCTION public.app_find_login_employment(p_user uuid)
RETURNS TABLE(resolution text, id uuid, workspace_id uuid, role text, workspace_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH occupied AS (
    SELECT m.id, m.workspace_id, m.role, m.status
    FROM public.membership m
    WHERE m.user_id = p_user AND m.status NOT IN ('left','removed','departed','cancelled')
    LIMIT 2
  ), eligible AS (
    SELECT m.id, m.workspace_id, m.role, w.status::text AS workspace_status
    FROM occupied m JOIN public.workspace w ON w.id = m.workspace_id
    WHERE (SELECT count(*) FROM occupied) = 1 AND m.status = 'active' AND m.role IN ('admin','member')
  )
  SELECT 'single', e.id, e.workspace_id, e.role, e.workspace_status FROM eligible e
  UNION ALL
  SELECT 'review', NULL, NULL, NULL, NULL
  WHERE EXISTS (SELECT FROM occupied) AND NOT EXISTS (SELECT FROM eligible)
$$;
REVOKE ALL ON FUNCTION public.app_find_login_employment(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_find_login_employment(uuid) TO gain_saas_app;

-- Keep login, session issuance, SSE and available-admin eligibility aligned.
CREATE OR REPLACE FUNCTION public.app_can_login_workspace(p_user uuid, p_workspace uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.app_find_login_employment(p_user) m
    JOIN public.users u ON u.id = p_user
    WHERE m.resolution = 'single' AND m.workspace_id = p_workspace AND m.workspace_status = 'ACTIVE'
      AND u.status = 'active' AND btrim(u.password_hash) <> ''
  )
$$;
COMMIT;
