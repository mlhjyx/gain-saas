BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF current_user = 'gain_saas_app' THEN
    RAISE EXCEPTION 'RLS_DEFINER_POLICY_OWNER_MUST_NOT_BE_APP_ROLE';
  END IF;
END $$;

CREATE TYPE "JoinRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED');
CREATE TABLE public.workspace_join_request (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  applicant_id uuid UNIQUE,
  company_name varchar(128) NOT NULL,
  status "JoinRequestStatus" NOT NULL DEFAULT 'PENDING',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
ALTER TABLE public.workspace_join_request
  ADD CONSTRAINT workspace_join_request_workspace_id_fkey FOREIGN KEY (workspace_id)
    REFERENCES public.workspace(id) ON DELETE CASCADE ON UPDATE CASCADE NOT VALID,
  ADD CONSTRAINT workspace_join_request_applicant_id_fkey FOREIGN KEY (applicant_id)
    REFERENCES public.users(id) ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE public.workspace_join_request VALIDATE CONSTRAINT workspace_join_request_workspace_id_fkey;
ALTER TABLE public.workspace_join_request VALIDATE CONSTRAINT workspace_join_request_applicant_id_fkey;
CREATE INDEX workspace_join_request_workspace_id_status_expires_at_idx
  ON public.workspace_join_request(workspace_id, status, expires_at);

ALTER TABLE public.workspace_join_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_join_request FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_join_request_tenant_isolation ON public.workspace_join_request
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
-- Pre-session lookup follows the existing invitation/login helper owner policy.
CREATE POLICY workspace_join_request_definer_helper_select ON public.workspace_join_request FOR SELECT TO CURRENT_USER USING (true);
REVOKE ALL ON TABLE public.workspace_join_request FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.workspace_join_request TO gain_saas_app;

CREATE FUNCTION public.app_join_request_workspace(p_applicant uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT workspace_id FROM public.workspace_join_request WHERE applicant_id = p_applicant AND status = 'PENDING'
$$;
REVOKE ALL ON FUNCTION public.app_join_request_workspace(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_join_request_workspace(uuid) TO gain_saas_app;

-- Cleanup must see even inactive memberships in another workspace.
CREATE FUNCTION public.app_join_applicant_can_delete(p_applicant uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.workspace_join_request
    WHERE workspace_id = public.current_workspace_id() AND applicant_id = p_applicant
      AND status IN ('REJECTED', 'EXPIRED')
  ) AND NOT EXISTS (SELECT FROM public.membership WHERE user_id = p_applicant)
$$;
REVOKE ALL ON FUNCTION public.app_join_applicant_can_delete(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_join_applicant_can_delete(uuid) TO gain_saas_app;
COMMIT;
