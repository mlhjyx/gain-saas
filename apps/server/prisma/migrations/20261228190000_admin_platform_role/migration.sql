BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_admin', 'gain_saas_app') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'membership'
      AND policyname = 'membership_definer_helper_select' AND current_user = ANY(roles)
  ) THEN RAISE EXCEPTION 'PLATFORM_ROLE_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- Explicit platform-level grants (global cooperation intents, global provider health)
-- are strictly independent of workspace grants and enterprise intake roles.
-- No implicit enrollment or promotion of existing workspace operators/reviewers.
ALTER TABLE public.admin_identity
  ADD COLUMN platform_role text,
  ADD COLUMN platform_expires_at timestamptz,
  ADD CONSTRAINT platform_grant_pair CHECK (
    (platform_role IS NULL) = (platform_expires_at IS NULL)
    AND (platform_role IS NULL OR platform_role IN ('super_admin', 'ops_support'))
  ) NOT VALID;

CREATE TRIGGER admin_platform_revision
  BEFORE UPDATE OF platform_role, platform_expires_at ON public.admin_identity
  FOR EACH ROW EXECUTE FUNCTION public.admin_rotate_revision();

CREATE FUNCTION public.admin_platform_actor(actor uuid)
RETURNS TABLE(role text, expires_at timestamptz, identity_revision uuid, operator_revision text, email text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT i.platform_role, i.platform_expires_at, i.revision, u.xmin::text, u.email
  FROM public.admin_identity i
  JOIN public.ops_user u ON u.id = i.ops_user_id
  WHERE session_user = 'gain_saas_admin'
    AND i.ops_user_id = actor
    AND actor = NULLIF(current_setting('app.current_admin_user_id', true), '')::uuid
    AND u.status = 'active'
    AND i.revoked_at IS NULL
    AND i.platform_role IS NOT NULL
    AND i.platform_expires_at > clock_timestamp()
  FOR SHARE OF i, u
$$;

REVOKE ALL ON FUNCTION public.admin_platform_actor(uuid) FROM PUBLIC, gain_saas_app;
COMMIT;
