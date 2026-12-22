BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- This projection is populated by the storage domain, never by a trial or a support action.
CREATE TABLE public.admin_member_storage_snapshot (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL,
  membership_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('observed', 'isolated')),
  observed_at timestamptz NOT NULL,
  valid_until timestamptz NOT NULL CHECK (valid_until > observed_at),
  mode text NOT NULL CHECK (mode IN ('inherit', 'limited', 'disabled', 'unlimited')),
  limit_bytes bigint,
  used_bytes bigint NOT NULL CHECK (used_bytes >= 0),
  reserved_bytes bigint NOT NULL CHECK (reserved_bytes >= 0),
  guaranteed_bytes bigint NOT NULL CHECK (guaranteed_bytes >= 0),
  workspace_limit_bytes bigint NOT NULL CHECK (workspace_limit_bytes >= 0),
  workspace_used_bytes bigint NOT NULL CHECK (workspace_used_bytes >= used_bytes),
  workspace_reserved_bytes bigint NOT NULL CHECK (workspace_reserved_bytes >= reserved_bytes),
  others_unused_bytes bigint NOT NULL CHECK (others_unused_bytes >= 0),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, membership_id, observed_at),
  FOREIGN KEY (workspace_id, membership_id) REFERENCES public.membership(workspace_id, id) ON DELETE CASCADE,
  CHECK ((mode = 'limited' AND limit_bytes IS NOT NULL AND limit_bytes >= 0)
    OR (mode <> 'limited' AND limit_bytes IS NULL))
);

-- A follow-up links to the original dispatch or pre-admission request. It cannot authorize a retry.
CREATE TABLE public.admin_support_case (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  id uuid PRIMARY KEY,
  task_run_id uuid,
  request_id uuid,
  reason text NOT NULL CHECK (reason IN ('customer', 'supplier', 'handoff', 'dispute', 'unknown')),
  owner_id uuid NOT NULL,
  isolated boolean NOT NULL DEFAULT false,
  state text NOT NULL CHECK (state IN ('waiting', 'reviewed', 'closed')),
  next_step varchar(180) NOT NULL CHECK (length(btrim(next_step)) > 0),
  review_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'closed') = (review_at IS NULL)),
  CHECK (task_run_id IS NOT NULL OR request_id IS NOT NULL),
  FOREIGN KEY (workspace_id, task_run_id) REFERENCES public.task_run(workspace_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, task_run_id),
  UNIQUE (workspace_id, request_id)
);
CREATE INDEX admin_support_case_workspace_id_state_review_at_idx
  ON public.admin_support_case(workspace_id, state, review_at);

CREATE TABLE public.admin_support_audit (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  case_id uuid,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  detail jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_support_audit_workspace_id_case_id_at_idx
  ON public.admin_support_audit(workspace_id, case_id, at);

ALTER TABLE public.admin_member_storage_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_member_storage_snapshot FORCE ROW LEVEL SECURITY;
ALTER TABLE public.admin_support_case ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_support_case FORCE ROW LEVEL SECURITY;
ALTER TABLE public.admin_support_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_support_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY member_storage_scope ON public.admin_member_storage_snapshot
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY support_case_scope ON public.admin_support_case
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY support_audit_scope ON public.admin_support_audit
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.admin_member_storage_snapshot, public.admin_support_case, public.admin_support_audit
  FROM PUBLIC, gain_saas_app;

-- No direct SELECT on users, ops_user or admin_workspace_grant for the management principal.
CREATE FUNCTION public.admin_support_scope()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT g.workspace_id
    FROM public.admin_workspace_grant g
    JOIN public.admin_identity i ON i.ops_user_id = g.ops_user_id
    JOIN public.ops_user u ON u.id = g.ops_user_id
    JOIN public.workspace w ON w.id = g.workspace_id
   WHERE session_user = 'gain_saas_admin' AND g.workspace_id = public.current_workspace_id()
     AND g.ops_user_id = NULLIF(current_setting('app.current_admin_user_id', true), '')::uuid
     AND g.role IN ('support', 'operator', 'reviewer') AND g.revoked_at IS NULL
     AND g.expires_at > statement_timestamp() AND i.revoked_at IS NULL
     AND u.status = 'active' AND w.status = 'ACTIVE'
$$;
REVOKE ALL ON FUNCTION public.admin_support_scope() FROM PUBLIC, gain_saas_app;

CREATE FUNCTION public.admin_support_people(q text)
RETURNS TABLE ("membershipId" uuid, "userId" uuid, email text, role text,
               status text, "accountStatus" text, "joinedAt" timestamp)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id, u.id, left(u.email, 1) || '***@' || left(split_part(u.email, '@', 2), 1) || '***',
         m.role, m.status, u.status, m.created_at
    FROM public.membership m JOIN public.users u ON u.id = m.user_id
   WHERE m.workspace_id = public.admin_support_scope()
     AND (q = '' OR lower(u.email) = lower(q) OR u.id::text = lower(q))
   ORDER BY m.user_id LIMIT 51
$$;

-- Only the migration owner operating the fixed definer query can list possible assignees.
-- User-facing access is checked and scoped in the same transaction before this read.
CREATE POLICY support_owner_candidates ON public.admin_workspace_grant FOR SELECT TO CURRENT_USER
  USING (session_user = 'gain_saas_admin' AND workspace_id = public.current_workspace_id());
CREATE FUNCTION public.admin_support_owners()
RETURNS TABLE (id uuid, label text, "expiresAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, left(u.email, 1) || '*** · ' || left(u.id::text, 8), g.expires_at
    FROM public.admin_workspace_grant g
    JOIN public.admin_identity i ON i.ops_user_id = g.ops_user_id
    JOIN public.ops_user u ON u.id = i.ops_user_id
   WHERE g.workspace_id = public.admin_support_scope() AND g.role IN ('support', 'operator', 'reviewer')
     AND g.revoked_at IS NULL AND i.revoked_at IS NULL AND u.status = 'active'
     AND g.expires_at > statement_timestamp()
   ORDER BY u.id
$$;
REVOKE ALL ON FUNCTION public.admin_support_people(text), public.admin_support_owners()
  FROM PUBLIC, gain_saas_app;

COMMIT;
