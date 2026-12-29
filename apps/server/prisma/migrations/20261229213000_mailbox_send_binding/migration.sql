BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The existing batch owns its mailbox FK. A completed, deletable enterprise
-- mailbox may later be set null by that FK. The actor and version stay historical.
ALTER TABLE public.outreach_batch
  ADD COLUMN mailbox_user_id uuid,
  ADD COLUMN mailbox_membership_id uuid,
  ADD COLUMN mailbox_ownership_version integer,
  ADD COLUMN mailbox_bound_at timestamptz(3),
  ADD CONSTRAINT outreach_batch_mailbox_binding CHECK (
    (mailbox_user_id IS NULL AND mailbox_membership_id IS NULL AND
     mailbox_ownership_version IS NULL AND mailbox_bound_at IS NULL)
    OR (mailbox_user_id IS NOT NULL AND mailbox_membership_id IS NOT NULL AND
        mailbox_ownership_version IS NOT NULL AND mailbox_ownership_version > 0 AND
        mailbox_bound_at IS NOT NULL AND isfinite(mailbox_bound_at))
  ) NOT VALID;

-- Reuse the existing IMAP lease policy and migration owner requirements.
-- Only a configured, classified row may consume a slot in the new worker.
-- The workspace-bound worker checks the person again before connecting.
DO $$
DECLARE
  v_owner name := current_user;
  v_is_super boolean;
  v_bypass_rls boolean;
  v_select_roles name[];
  v_update_roles name[];
BEGIN
  IF v_owner = 'gain_saas_app' THEN
    RAISE EXCEPTION 'Migration owner must not be runtime role gain_saas_app';
  END IF;

  SELECT r.rolsuper, r.rolbypassrls
  INTO v_is_super, v_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = v_owner;

  IF COALESCE(v_is_super, false) OR COALESCE(v_bypass_rls, false) THEN
    RAISE EXCEPTION 'Migration owner % must be NOSUPERUSER NOBYPASSRLS', v_owner;
  END IF;

  SELECT p.roles INTO v_select_roles
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'outreach_mailbox'
    AND p.policyname = 'outreach_mailbox_definer_helper_select';

  IF v_select_roles IS NULL OR NOT (v_owner = ANY(v_select_roles)) THEN
    RAISE EXCEPTION 'Migration owner % does not match outreach_mailbox_definer_helper_select roles (%)', v_owner, v_select_roles;
  END IF;

  SELECT p.roles INTO v_update_roles
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'outreach_mailbox'
    AND p.policyname = 'outreach_mailbox_definer_helper_update';

  IF v_update_roles IS NULL OR NOT (v_owner = ANY(v_update_roles)) THEN
    RAISE EXCEPTION 'Migration owner % does not match outreach_mailbox_definer_helper_update roles (%)', v_owner, v_update_roles;
  END IF;
END
$$;

CREATE FUNCTION public.app_claim_byo_imap_mailboxes_v3(
  p_limit integer,
  p_now timestamptz,
  p_lease_token uuid,
  p_lease_until timestamptz,
  p_min_poll_before timestamptz DEFAULT NULL
)
RETURNS TABLE(
  id uuid,
  workspace_id uuid,
  address text,
  auth_mode text,
  imap_host text,
  imap_port integer,
  imap_secure boolean,
  imap_mailbox text,
  credentials_ciphertext text,
  oauth_token_expires_at timestamptz,
  imap_consecutive_failures integer,
  imap_backoff_until timestamptz,
  imap_uid_validity bigint,
  imap_last_uid bigint,
  imap_cursor_folder text,
  imap_cursor_since timestamptz,
  imap_last_polled_at timestamptz,
  ownership_version integer
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH due AS (
    SELECT m.id
    FROM public.outreach_mailbox m
    JOIN public.workspace w ON w.id = m.workspace_id
    WHERE m.state = 'ACTIVE'
      AND w.status = 'ACTIVE'::"WorkspaceStatus"
      AND m.kind IN ('shared', 'assigned', 'personal')
      AND NOT m.management_paused AND m.ownership_version > 0
      AND m.credentials_ciphertext IS NOT NULL AND m.imap_host IS NOT NULL
      AND (m.imap_lease_token IS NULL OR m.imap_lease_until IS NULL OR m.imap_lease_until <= p_now)
      AND (m.imap_backoff_until IS NULL OR m.imap_backoff_until <= p_now)
      AND (p_min_poll_before IS NULL OR m.imap_last_polled_at IS NULL OR m.imap_last_polled_at <= p_min_poll_before)
    ORDER BY COALESCE(m.imap_last_polled_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, m.id ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 500))
    FOR UPDATE OF m SKIP LOCKED
  )
  UPDATE public.outreach_mailbox m
  SET imap_lease_token = p_lease_token,
      imap_lease_until = p_lease_until
  FROM due
  WHERE m.id = due.id
  RETURNING
    m.id,
    m.workspace_id,
    m.address::text,
    m.auth_mode::text,
    m.imap_host::text,
    m.imap_port,
    m.imap_secure,
    m.imap_mailbox::text,
    m.credentials_ciphertext,
    m.oauth_token_expires_at,
    m.imap_consecutive_failures,
    m.imap_backoff_until,
    m.imap_uid_validity,
    m.imap_last_uid,
    m.imap_cursor_folder::text,
    m.imap_cursor_since,
    m.imap_last_polled_at,
    m.ownership_version
$$;

REVOKE ALL ON FUNCTION public.app_claim_byo_imap_mailboxes_v3(integer, timestamptz, uuid, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_byo_imap_mailboxes_v3(integer, timestamptz, uuid, timestamptz, timestamptz) TO gain_saas_app;
COMMIT;
