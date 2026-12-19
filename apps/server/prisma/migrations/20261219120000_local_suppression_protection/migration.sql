BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF current_user = 'gain_saas_app' THEN
    RAISE insufficient_privilege USING MESSAGE = 'local suppression requires a separate migration owner';
  END IF;
END $$;

CREATE TABLE public.outreach_local_suppression_fact (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  channel text NOT NULL DEFAULT 'email' CHECK (channel = 'email'),
  purpose text NOT NULL CHECK (purpose IN ('OUTREACH', 'MANUAL_REPLY')),
  source_type text NOT NULL CHECK (source_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  source_event_id uuid NOT NULL,
  target_ordinal integer NOT NULL CHECK (target_ordinal >= 0),
  signal_type text NOT NULL,
  protection_level text NOT NULL,
  is_revocable boolean NOT NULL,
  sync_state text NOT NULL CHECK (sync_state IN ('LOCAL_ONLY', 'PENDING', 'SYNCED', 'TERMINAL_FAILED')),
  address_match_kind text NOT NULL,
  match_key_id text,
  match_index text,
  contact_ref uuid,
  contact_ref_basis_kind text,
  contact_ref_basis_id uuid,
  effective_from timestamptz(3) NOT NULL,
  effective_until timestamptz(3),
  revoked_at timestamptz(3),
  revoked_by uuid,
  revoke_command_id uuid,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT local_suppression_fact_event_key UNIQUE (workspace_id, channel, purpose, source_type, source_event_id, target_ordinal),
  CONSTRAINT local_suppression_fact_revoke_key UNIQUE (workspace_id, revoke_command_id),
  CONSTRAINT local_suppression_fact_interval CHECK (
    isfinite(effective_from)
    AND (effective_until IS NULL OR (isfinite(effective_until) AND effective_until > effective_from))
  ),
  CONSTRAINT local_suppression_fact_signal CHECK (
    (signal_type = 'recipient_request' AND protection_level = 'PREFERENCE' AND is_revocable)
    OR (signal_type IN ('unsubscribe', 'unsubscribe_link', 'complaint') AND protection_level = 'LEGAL' AND NOT is_revocable)
    OR (signal_type = 'hard_bounce' AND protection_level = 'ADDRESS_ONLY' AND NOT is_revocable
        AND contact_ref IS NULL AND address_match_kind IN ('CANONICAL_EMAIL', 'REVIEW_ADDRESS'))
  ),
  CONSTRAINT local_suppression_fact_contact CHECK (
    (contact_ref IS NULL AND contact_ref_basis_kind IS NULL AND contact_ref_basis_id IS NULL)
    OR (contact_ref IS NOT NULL AND contact_ref_basis_kind IS NOT DISTINCT FROM 'LOCAL_CONSENT' AND contact_ref_basis_id IS NOT NULL)
  ),
  CONSTRAINT local_suppression_fact_address CHECK (
    (address_match_kind = 'NONE' AND match_key_id IS NULL AND match_index IS NULL AND contact_ref IS NOT NULL)
    OR (address_match_kind IN ('CANONICAL_EMAIL', 'REVIEW_ADDRESS')
        AND match_key_id IS NOT NULL AND match_index IS NOT NULL
        AND match_index ~ '^bi:v2:[A-Za-z0-9_-]{1,32}:[0-9a-f]{64}$'
        AND split_part(match_index, ':', 3) = match_key_id)
  ),
  CONSTRAINT local_suppression_fact_review_local CHECK (address_match_kind <> 'REVIEW_ADDRESS' OR sync_state = 'LOCAL_ONLY'),
  CONSTRAINT local_suppression_fact_revocation CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL AND revoke_command_id IS NULL)
    OR (is_revocable AND revoked_at IS NOT NULL AND isfinite(revoked_at) AND revoked_at >= effective_from
        AND (effective_until IS NULL OR revoked_at < effective_until)
        AND revoked_by IS NOT NULL AND revoke_command_id IS NOT NULL)
  )
);

CREATE INDEX local_suppression_fact_generation_idx
  ON public.outreach_local_suppression_fact (workspace_id, channel, purpose, match_key_id)
  WHERE revoked_at IS NULL AND match_key_id IS NOT NULL;
CREATE INDEX local_suppression_fact_address_idx
  ON public.outreach_local_suppression_fact (workspace_id, channel, purpose, match_index)
  WHERE revoked_at IS NULL AND match_index IS NOT NULL;
CREATE INDEX local_suppression_fact_contact_idx
  ON public.outreach_local_suppression_fact (workspace_id, channel, purpose, contact_ref)
  WHERE revoked_at IS NULL AND contact_ref IS NOT NULL;

CREATE TABLE public.outreach_local_suppression_hold (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  channel text NOT NULL DEFAULT 'email' CHECK (channel = 'email'),
  purpose text NOT NULL CHECK (purpose IN ('OUTREACH', 'MANUAL_REPLY')),
  source_type text NOT NULL CHECK (source_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  source_event_id uuid NOT NULL,
  target_ordinal integer NOT NULL CHECK (target_ordinal >= 0),
  signal_type text NOT NULL CHECK (signal_type IN ('recipient_request', 'unsubscribe', 'unsubscribe_link', 'complaint', 'hard_bounce')),
  hold_kind text NOT NULL CHECK (hold_kind IN ('HISTORICAL_GAP', 'KEY_UNAVAILABLE', 'UNRESOLVED_TARGET')),
  address_match_kind text NOT NULL,
  contact_ref uuid,
  contact_ref_basis_kind text,
  contact_ref_basis_id uuid,
  effective_from timestamptz(3) NOT NULL,
  effective_until timestamptz(3),
  resolved_at timestamptz(3),
  resolved_by uuid,
  resolution_code text,
  resolution_audit_id uuid,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT local_suppression_hold_audit_key UNIQUE (workspace_id, resolution_audit_id),
  CONSTRAINT local_suppression_hold_interval CHECK (
    isfinite(effective_from)
    AND (effective_until IS NULL OR (isfinite(effective_until) AND effective_until > effective_from))
  ),
  CONSTRAINT local_suppression_hold_address CHECK (
    (hold_kind = 'KEY_UNAVAILABLE' AND address_match_kind IN ('CANONICAL_EMAIL', 'REVIEW_ADDRESS'))
    OR (hold_kind <> 'KEY_UNAVAILABLE' AND address_match_kind = 'NONE')
  ),
  CONSTRAINT local_suppression_hold_contact CHECK (
    (contact_ref IS NULL AND contact_ref_basis_kind IS NULL AND contact_ref_basis_id IS NULL)
    OR (contact_ref IS NOT NULL AND contact_ref_basis_kind IS NOT DISTINCT FROM 'LOCAL_CONSENT'
        AND contact_ref_basis_id IS NOT NULL AND signal_type <> 'hard_bounce' AND hold_kind <> 'UNRESOLVED_TARGET')
  ),
  CONSTRAINT local_suppression_hold_resolution CHECK (
    (resolved_at IS NULL AND resolved_by IS NULL AND resolution_code IS NULL AND resolution_audit_id IS NULL)
    OR (resolved_at IS NOT NULL AND isfinite(resolved_at) AND resolved_at >= created_at AND resolved_by IS NOT NULL
        AND resolution_code IS NOT NULL AND resolution_code ~ '^[A-Z][A-Z0-9_]{0,63}$' AND resolution_audit_id IS NOT NULL)
  )
);

-- NULL contact_ref represents workspace scope. Resolved history never occupies an active key.
CREATE UNIQUE INDEX local_suppression_hold_active_event_idx ON public.outreach_local_suppression_hold
  (workspace_id, channel, purpose, source_type, source_event_id, target_ordinal, hold_kind, contact_ref)
  NULLS NOT DISTINCT WHERE resolved_at IS NULL;
CREATE INDEX local_suppression_hold_event_idx ON public.outreach_local_suppression_hold
  (workspace_id, channel, purpose, source_type, source_event_id, target_ordinal);
CREATE INDEX local_suppression_hold_active_scope_idx ON public.outreach_local_suppression_hold
  (workspace_id, channel, purpose, contact_ref) WHERE resolved_at IS NULL;

REVOKE ALL ON public.outreach_local_suppression_fact, public.outreach_local_suppression_hold FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT ON public.outreach_local_suppression_fact, public.outreach_local_suppression_hold TO gain_saas_app;
GRANT UPDATE (sync_state, revoked_at, revoked_by, revoke_command_id) ON public.outreach_local_suppression_fact TO gain_saas_app;
GRANT UPDATE (resolved_at, resolved_by, resolution_code, resolution_audit_id) ON public.outreach_local_suppression_hold TO gain_saas_app;

ALTER TABLE public.outreach_local_suppression_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_local_suppression_fact FORCE ROW LEVEL SECURITY;
CREATE POLICY local_read ON public.outreach_local_suppression_fact FOR SELECT TO gain_saas_app
  USING (workspace_id = public.current_workspace_id());
CREATE POLICY local_insert ON public.outreach_local_suppression_fact FOR INSERT TO gain_saas_app
  WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY local_update ON public.outreach_local_suppression_fact FOR UPDATE TO gain_saas_app
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY purge_read ON public.outreach_local_suppression_fact FOR SELECT TO CURRENT_USER
  USING (
    workspace_id = public.current_workspace_id() AND EXISTS (
      SELECT 1 FROM public.workspace w WHERE w.id = workspace_id
        AND w.status = 'ARCHIVED' AND w.status_note IS NOT DISTINCT FROM 'PURGED'
    )
  );
CREATE POLICY purge_delete ON public.outreach_local_suppression_fact FOR DELETE TO CURRENT_USER
  USING (
    workspace_id = public.current_workspace_id() AND EXISTS (
      SELECT 1 FROM public.workspace w WHERE w.id = workspace_id
        AND w.status = 'ARCHIVED' AND w.status_note IS NOT DISTINCT FROM 'PURGED'
    )
  );

ALTER TABLE public.outreach_local_suppression_hold ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_local_suppression_hold FORCE ROW LEVEL SECURITY;
CREATE POLICY local_read ON public.outreach_local_suppression_hold FOR SELECT TO gain_saas_app
  USING (workspace_id = public.current_workspace_id());
CREATE POLICY local_insert ON public.outreach_local_suppression_hold FOR INSERT TO gain_saas_app
  WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY local_update ON public.outreach_local_suppression_hold FOR UPDATE TO gain_saas_app
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY purge_read ON public.outreach_local_suppression_hold FOR SELECT TO CURRENT_USER
  USING (
    workspace_id = public.current_workspace_id() AND EXISTS (
      SELECT 1 FROM public.workspace w WHERE w.id = workspace_id
        AND w.status = 'ARCHIVED' AND w.status_note IS NOT DISTINCT FROM 'PURGED'
    )
  );
CREATE POLICY purge_delete ON public.outreach_local_suppression_hold FOR DELETE TO CURRENT_USER
  USING (
    workspace_id = public.current_workspace_id() AND EXISTS (
      SELECT 1 FROM public.workspace w WHERE w.id = workspace_id
        AND w.status = 'ARCHIVED' AND w.status_note IS NOT DISTINCT FROM 'PURGED'
    )
  );

CREATE FUNCTION public.guard_local_suppression_write() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws_status text;
  ws_note text;
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM public.current_workspace_id() THEN
    RAISE insufficient_privilege USING MESSAGE = 'invalid local suppression workspace context';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE serialization_failure USING MESSAGE = 'local suppression writes require a new read committed transaction';
  END IF;

  -- Callers take their workspace lock before business locks. Direct updates may already hold
  -- a business row lock on entry, so they must fail immediately on a conflicting workspace lock.
  SELECT status::text, status_note INTO ws_status, ws_note
  FROM public.workspace WHERE id = NEW.workspace_id FOR SHARE NOWAIT;

  IF NOT FOUND OR (ws_status = 'ARCHIVED' AND ws_note IS NOT DISTINCT FROM 'PURGED') THEN
    RAISE insufficient_privilege USING MESSAGE = 'workspace unavailable for local suppression writes';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.contact_ref IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.outreach_consent c
      WHERE c.id = NEW.contact_ref_basis_id AND c.workspace_id = NEW.workspace_id
        AND c.contact_ref = NEW.contact_ref AND c.channel = 'email'
    ) THEN
      RAISE check_violation USING MESSAGE = 'invalid local suppression contact reference';
    END IF;
    IF TG_TABLE_NAME = 'outreach_local_suppression_fact' THEN
      IF num_nonnulls(NEW.revoked_at, NEW.revoked_by, NEW.revoke_command_id) <> 0 THEN
        RAISE check_violation USING MESSAGE = 'cannot prefill a local suppression revocation';
      END IF;
    ELSIF num_nonnulls(NEW.resolved_at, NEW.resolved_by, NEW.resolution_code, NEW.resolution_audit_id) <> 0 THEN
      RAISE check_violation USING MESSAGE = 'cannot prefill a local suppression resolution';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'outreach_local_suppression_fact' THEN
    IF (to_jsonb(OLD) - ARRAY['sync_state', 'revoked_at', 'revoked_by', 'revoke_command_id'])
        IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['sync_state', 'revoked_at', 'revoked_by', 'revoke_command_id']) THEN
      RAISE check_violation USING MESSAGE = 'immutable local suppression fact';
    END IF;
    IF ROW(OLD.revoked_at, OLD.revoked_by, OLD.revoke_command_id)
        IS DISTINCT FROM ROW(NEW.revoked_at, NEW.revoked_by, NEW.revoke_command_id)
        AND (NOT OLD.is_revocable OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL) THEN
      RAISE check_violation USING MESSAGE = 'invalid local suppression revocation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.resolved_at IS NOT NULL OR NEW.resolved_at IS NULL
      OR (to_jsonb(OLD) - ARRAY['resolved_at', 'resolved_by', 'resolution_code', 'resolution_audit_id'])
        IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['resolved_at', 'resolved_by', 'resolution_code', 'resolution_audit_id']) THEN
    RAISE check_violation USING MESSAGE = 'invalid local suppression resolution';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.audit_log a WHERE a.id = NEW.resolution_audit_id AND a.realm = 'ops'
      AND a.workspace_id = NEW.workspace_id AND a.action = 'outreach.local_suppression_hold.resolved'
      AND a.target = NEW.id::text AND a.actor_id = NEW.resolved_by::text
      AND a.detail = jsonb_build_object('resolutionCode', NEW.resolution_code)
      AND a.xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE check_violation USING MESSAGE = 'local suppression resolution requires current transaction audit';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_local_suppression_write() FROM PUBLIC, gain_saas_app;

CREATE TRIGGER local_suppression_fact_guard BEFORE INSERT OR UPDATE ON public.outreach_local_suppression_fact
  FOR EACH ROW EXECUTE FUNCTION public.guard_local_suppression_write();
CREATE TRIGGER local_suppression_hold_guard BEFORE INSERT OR UPDATE ON public.outreach_local_suppression_hold
  FOR EACH ROW EXECUTE FUNCTION public.guard_local_suppression_write();

CREATE FUNCTION public.app_purge_local_suppression()
RETURNS TABLE(table_name text, deleted integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws uuid := public.current_workspace_id();
BEGIN
  -- Waiting for a suppression writer can leave a fixed snapshot older than its committed rows.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE serialization_failure USING MESSAGE = 'local suppression purge requires a new read committed transaction';
  END IF;
  PERFORM 1 FROM public.workspace WHERE id = ws AND status = 'ARCHIVED'
    AND status_note IS NOT DISTINCT FROM 'PURGED' FOR SHARE;
  IF NOT FOUND THEN
    RAISE insufficient_privilege USING MESSAGE = 'archived workspace purge required';
  END IF;
  DELETE FROM public.outreach_local_suppression_hold WHERE workspace_id = ws;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  table_name := 'outreach_local_suppression_hold';
  RETURN NEXT;
  DELETE FROM public.outreach_local_suppression_fact WHERE workspace_id = ws;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  table_name := 'outreach_local_suppression_fact';
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION public.app_purge_local_suppression() FROM PUBLIC, gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_purge_local_suppression() TO gain_saas_app;

COMMIT;
