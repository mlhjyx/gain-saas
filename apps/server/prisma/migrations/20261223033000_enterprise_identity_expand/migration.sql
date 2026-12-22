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

CREATE TABLE public.enterprise (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL UNIQUE REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  legal_name text,
  registration_region text,
  registration_number text,
  verification_status text NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending','verified','disputed')),
  owner_membership_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL,
  CONSTRAINT enterprise_owner_in_workspace FOREIGN KEY (workspace_id,owner_membership_id)
    REFERENCES public.membership(workspace_id,id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT enterprise_verified_identity CHECK (verification_status <> 'verified' OR (
    NULLIF(btrim(legal_name),'') IS NOT NULL AND owner_membership_id IS NOT NULL
    AND NULLIF(btrim(registration_region),'') IS NOT NULL AND NULLIF(btrim(registration_number),'') IS NOT NULL
  ))
);
ALTER TABLE public.enterprise ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise FORCE ROW LEVEL SECURITY;
CREATE POLICY enterprise_tenant_isolation ON public.enterprise
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.enterprise FROM PUBLIC, gain_saas_app;
-- No runtime writes until the verification workflow and its operator are approved.
GRANT SELECT (id,workspace_id,verification_status,owner_membership_id) ON public.enterprise TO gain_saas_app;

-- Existing non-null password hashes are untouched. Do not create a passwordless
-- record while an old application version is still reading users.
ALTER TABLE public.users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE public.users ADD CONSTRAINT users_active_password
  CHECK (status <> 'active' OR password_hash IS NOT NULL) NOT VALID;

-- Only historical terminal rows release a slot. Unknown states block login.
CREATE FUNCTION public.app_can_login_workspace(p_user uuid, p_workspace uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.membership m
    JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.user_id=p_user AND m.workspace_id=p_workspace
      AND m.status='active' AND m.role IN ('admin','member')
      AND u.status='active' AND btrim(u.password_hash) <> '' AND w.status='ACTIVE'
      AND NOT EXISTS (
        SELECT FROM public.membership other WHERE other.user_id=p_user AND other.id<>m.id
          AND other.status NOT IN ('left','removed','departed','cancelled')
      )
  )
$$;
REVOKE ALL ON FUNCTION public.app_can_login_workspace(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_can_login_workspace(uuid,uuid) TO gain_saas_app;

-- A legacy invite or application may only create a first employment. This is
-- checked in a separate statement after the user's row lock is acquired.
CREATE FUNCTION public.app_legacy_first_employment(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT FROM public.users WHERE id=p_user AND status='active' AND btrim(password_hash) <> '')
    AND NOT EXISTS (SELECT FROM public.membership WHERE user_id=p_user)
$$;
REVOKE ALL ON FUNCTION public.app_legacy_first_employment(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_legacy_first_employment(uuid) TO gain_saas_app;

-- Protect new lifecycle states even if an older cleanup worker is still running.
CREATE OR REPLACE FUNCTION public.app_join_applicant_can_delete(p_applicant uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.workspace_join_request j JOIN public.users u ON j.applicant_id=u.id
    WHERE j.workspace_id=public.current_workspace_id() AND j.applicant_id=p_applicant
      AND j.status IN ('REJECTED','EXPIRED') AND u.status='active' AND btrim(u.password_hash) <> ''
  ) AND NOT EXISTS (SELECT FROM public.membership WHERE user_id=p_applicant)
$$;
REVOKE ALL ON FUNCTION public.app_join_applicant_can_delete(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_join_applicant_can_delete(uuid) TO gain_saas_app;
COMMIT;
