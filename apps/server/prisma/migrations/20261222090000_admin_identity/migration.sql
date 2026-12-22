BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- No implicit operator grants, runtime role creation, or production enrollment.
CREATE TABLE public.admin_identity (
  ops_user_id uuid PRIMARY KEY REFERENCES public.ops_user(id) ON DELETE CASCADE ON UPDATE CASCADE,
  factor_jwe text NOT NULL,
  last_counter bigint,
  revoked_at timestamptz,
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);

CREATE TABLE public.admin_workspace_grant (
  ops_user_id uuid NOT NULL REFERENCES public.admin_identity(ops_user_id) ON DELETE CASCADE ON UPDATE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE ON UPDATE CASCADE,
  role text NOT NULL CHECK (role IN ('support', 'operator', 'reviewer', 'finance')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (ops_user_id, workspace_id)
);

CREATE TABLE public.admin_session (
  id uuid PRIMARY KEY,
  ops_user_id uuid NOT NULL REFERENCES public.admin_identity(ops_user_id) ON DELETE CASCADE ON UPDATE CASCADE,
  authorization_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX admin_session_ops_user_id_expires_at_idx ON public.admin_session(ops_user_id, expires_at);

CREATE TABLE public.admin_login_throttle (
  key text PRIMARY KEY,
  count integer NOT NULL DEFAULT 0,
  reset_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX admin_login_throttle_reset_at_idx ON public.admin_login_throttle(reset_at);

-- Undo the default privileges granted to the customer application by earlier migrations.
REVOKE ALL ON public.admin_identity, public.admin_workspace_grant, public.admin_session, public.admin_login_throttle
  FROM PUBLIC, gain_saas_app;

-- The scope picker needs this operator's grants before a workspace has been selected.
-- Direct grant-table access is never given to the login role.
ALTER TABLE public.admin_workspace_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_workspace_grant FORCE ROW LEVEL SECURITY;
CREATE POLICY admin_grant_actor_isolation ON public.admin_workspace_grant
  USING (ops_user_id = NULLIF(current_setting('app.current_admin_user_id', true), '')::uuid)
  WITH CHECK (ops_user_id = NULLIF(current_setting('app.current_admin_user_id', true), '')::uuid);

-- A revoked grant must not revive a prior session when the same scope is later restored.
CREATE FUNCTION public.admin_rotate_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.revision := gen_random_uuid();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_rotate_revision() FROM PUBLIC;
CREATE TRIGGER admin_grant_revision BEFORE UPDATE ON public.admin_workspace_grant
  FOR EACH ROW EXECUTE FUNCTION public.admin_rotate_revision();
CREATE TRIGGER admin_identity_revision BEFORE UPDATE OF factor_jwe, revoked_at ON public.admin_identity
  FOR EACH ROW EXECUTE FUNCTION public.admin_rotate_revision();

-- The management principal can only ask for one enrolled, active operator. It has
-- no direct SELECT on credentials of other members of the original ops console.
CREATE FUNCTION public.admin_login_account(login_email text)
RETURNS TABLE (ops_user_id uuid, password_hash text, operator_revision text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, u.password_hash, u.xmin::text
  FROM public.ops_user u JOIN public.admin_identity i ON i.ops_user_id = u.id
  WHERE u.email = login_email AND u.status = 'active' AND i.revoked_at IS NULL
$$;
REVOKE ALL ON FUNCTION public.admin_login_account(text) FROM PUBLIC, gain_saas_app;

-- SELECT FOR SHARE requires UPDATE privileges. Permit only this locked read, never
-- direct writes to an operator, customer workspace or grant from the admin process.
CREATE FUNCTION public.admin_locked_grants(actor_id uuid)
RETURNS TABLE (
  workspace_id uuid, workspace_name text, role text, expires_at timestamptz,
  grant_revision uuid, identity_revision uuid, operator_revision text, workspace_status_at timestamp,
  email text
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT w.id, w.name, g.role, g.expires_at, g.revision, i.revision, u.xmin::text,
         w.status_updated_at, u.email
  FROM public.admin_identity i
  JOIN public.ops_user u ON u.id = i.ops_user_id
  JOIN public.admin_workspace_grant g ON g.ops_user_id = i.ops_user_id
  JOIN public.workspace w ON w.id = g.workspace_id
  WHERE i.ops_user_id = actor_id AND i.revoked_at IS NULL AND u.status = 'active'
    AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() AND w.status = 'ACTIVE'
  ORDER BY w.id
  FOR SHARE OF u, i, g, w
$$;
REVOKE ALL ON FUNCTION public.admin_locked_grants(uuid) FROM PUBLIC, gain_saas_app;
COMMIT;
