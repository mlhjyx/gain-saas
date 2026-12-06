BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Extend the durable suppression sync queue so existing in-flight rows and
-- historical used unsubscribe tokens drain to POST /api/v1/outreach/dnc/workspace/suppress-service,
-- non-retryable 400 rejections settle cleanly as terminal failures without jamming sending,
-- and legacy worker claim calls stop stealing rows during rollout or rollback.
ALTER TABLE public.outreach_global_suppression_pending
  ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT 'unsubscribe_link',
  ADD COLUMN IF NOT EXISTS actor_id text,
  ADD COLUMN IF NOT EXISTS terminal_failed_at timestamptz;

ALTER TABLE public.outreach_unsubscribe_token
  ADD COLUMN IF NOT EXISTS workspace_suppression_backfilled_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'outreach_global_suppression_pending_reason_check'
      AND conrelid = 'public.outreach_global_suppression_pending'::regclass
  ) THEN
    ALTER TABLE public.outreach_global_suppression_pending
      ADD CONSTRAINT outreach_global_suppression_pending_reason_check
      CHECK (reason IN ('unsubscribe_link', 'unsubscribe', 'complaint')) NOT VALID;
  END IF;
END
$$;

ALTER TABLE public.outreach_global_suppression_pending
  VALIDATE CONSTRAINT outreach_global_suppression_pending_reason_check;

CREATE INDEX IF NOT EXISTS outreach_global_suppression_pending_active_due_idx
  ON public.outreach_global_suppression_pending (next_attempt_at, id)
  WHERE terminal_failed_at IS NULL;

-- Ensure NOSUPERUSER NOBYPASSRLS migration/table owner can read followup_workspace_class
-- and stamp backfill progress on outreach_unsubscribe_token inside SECURITY DEFINER helpers
-- and this migration. Runtime role gain_saas_app stays strictly bound by tenant_isolation.
DO $$
DECLARE
  owner_role text := current_user;
BEGIN
  IF owner_role = 'gain_saas_app' THEN
    RAISE EXCEPTION 'RLS_DEFINER_POLICY_OWNER_MUST_NOT_BE_APP_ROLE';
  END IF;

  DROP POLICY IF EXISTS followup_workspace_class_definer_helper_select ON public.followup_workspace_class;
  EXECUTE format(
    'CREATE POLICY followup_workspace_class_definer_helper_select ON public.followup_workspace_class FOR SELECT TO %I USING (true)',
    owner_role
  );

  DROP POLICY IF EXISTS outreach_unsubscribe_token_definer_helper_update ON public.outreach_unsubscribe_token;
  EXECUTE format(
    'CREATE POLICY outreach_unsubscribe_token_definer_helper_update ON public.outreach_unsubscribe_token FOR UPDATE TO %I USING (true) WITH CHECK (true)',
    owner_role
  );
END
$$;

-- M1: Retire the legacy claim helper (keep exact signature, always return empty set) so an old
-- worker running during rollout or rollback cannot steal new complaint/unsubscribe/backfill rows
-- and falsely settle them against the deprecated global endpoint.
CREATE OR REPLACE FUNCTION public.app_claim_global_unsubscribe(
  claim uuid,
  requested_limit integer,
  only_id uuid
)
RETURNS TABLE (id uuid, crypto_workspace_id uuid, recipient_secret text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT p.id, p.crypto_workspace_id, p.recipient_secret
  FROM public.outreach_global_suppression_pending p
  WHERE false
$$;

-- M2 + S6: Exclude terminal non-retryable failures from the send gate, and scope pending_count
-- to current_workspace_id() whenever called inside a workspace transaction (falling back to
-- platform-wide active pending_count when called outside a workspace context).
CREATE OR REPLACE FUNCTION public.app_global_unsubscribe_status()
RETURNS TABLE (pending_count bigint, revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT (
    SELECT count(*)
    FROM public.outreach_global_suppression_pending q
    WHERE q.terminal_failed_at IS NULL
      AND (
        public.current_workspace_id() IS NULL
        OR q.crypto_workspace_id = public.current_workspace_id()
      )
  ), p.revision
  FROM public.outreach_global_suppression_principal p
  WHERE p.job_code = 'global_dnc_sync'
$$;

CREATE OR REPLACE FUNCTION public.app_enqueue_global_unsubscribe(used_token_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  queue_id uuid;
  ws uuid := public.current_workspace_id();
BEGIN
  -- Shared by the live send permission transaction. The network call is outside this lock.
  PERFORM pg_advisory_xact_lock(hashtext('outreach-global-dnc'), 0);
  INSERT INTO public.outreach_global_suppression_pending (
    crypto_workspace_id,
    recipient_secret,
    reason,
    actor_id
  )
  SELECT t.workspace_id, t.recipient_email, 'unsubscribe_link', 'gain-saas:unsubscribe'
  FROM public.outreach_unsubscribe_token t
  LEFT JOIN public.followup_workspace_class w ON w.workspace_id = t.workspace_id
  WHERE t.workspace_id = ws AND t.id = used_token_id AND t.used_at IS NOT NULL
    AND t.recipient_email IS NOT NULL AND NOT t.local_only
    AND coalesce(w.class, 'unclassified') NOT IN ('test', 'demo')
  RETURNING id INTO queue_id;
  IF queue_id IS NOT NULL THEN
    UPDATE public.outreach_unsubscribe_token
    SET workspace_suppression_backfilled_at = coalesce(workspace_suppression_backfilled_at, now())
    WHERE workspace_id = ws AND id = used_token_id;
    UPDATE public.outreach_global_suppression_principal
    SET revision = revision + 1 WHERE job_code = 'global_dnc_sync';
  END IF;
  RETURN queue_id;
END
$$;

CREATE OR REPLACE FUNCTION public.app_enqueue_workspace_suppression(
  p_recipient_secret text,
  p_reason text,
  p_actor_id text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  queue_id uuid;
  ws uuid := public.current_workspace_id();
  normalized_actor text := NULLIF(btrim(coalesce(p_actor_id, '')), '');
  ws_class text;
BEGIN
  IF ws IS NULL THEN
    RAISE EXCEPTION 'workspace context is required' USING ERRCODE = '42501';
  END IF;
  IF p_recipient_secret IS NULL OR length(p_recipient_secret) = 0 THEN
    RAISE EXCEPTION 'recipient secret is required' USING ERRCODE = '22023';
  END IF;
  IF p_reason NOT IN ('unsubscribe_link', 'unsubscribe', 'complaint') THEN
    RAISE EXCEPTION 'unsupported workspace suppression reason' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('outreach-global-dnc'), 0);

  SELECT w.class INTO ws_class
  FROM public.followup_workspace_class w
  WHERE w.workspace_id = ws;
  IF coalesce(ws_class, 'unclassified') IN ('test', 'demo') THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.outreach_global_suppression_pending (
    crypto_workspace_id,
    recipient_secret,
    reason,
    actor_id
  )
  VALUES (ws, p_recipient_secret, p_reason, normalized_actor)
  RETURNING id INTO queue_id;

  IF queue_id IS NOT NULL THEN
    UPDATE public.outreach_global_suppression_principal
    SET revision = revision + 1 WHERE job_code = 'global_dnc_sync';
  END IF;
  RETURN queue_id;
END
$$;

CREATE OR REPLACE FUNCTION public.app_claim_workspace_suppression(
  claim uuid,
  requested_limit integer,
  only_id uuid
)
RETURNS TABLE (
  id uuid,
  crypto_workspace_id uuid,
  recipient_secret text,
  reason text,
  actor_id text
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH due AS (
    SELECT p.id FROM public.outreach_global_suppression_pending p
    WHERE claim IS NOT NULL AND (only_id IS NULL OR p.id = only_id)
      AND p.terminal_failed_at IS NULL
      AND p.next_attempt_at <= now() AND (p.lease_until IS NULL OR p.lease_until <= now())
      AND EXISTS (SELECT 1 FROM public.outreach_global_suppression_principal a WHERE a.job_code = 'global_dnc_sync')
    ORDER BY p.next_attempt_at, p.id
    LIMIT least(greatest(coalesce(requested_limit, 1), 1), 20)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.outreach_global_suppression_pending p
  SET lease_token = claim, lease_until = now() + interval '2 minutes',
      attempt_count = least(p.attempt_count + 1, 20)
  FROM due WHERE p.id = due.id
  RETURNING p.id, p.crypto_workspace_id, p.recipient_secret, p.reason, p.actor_id
$$;

-- M2 + S5: Explicit settlement outcomes for workspace suppression queue rows:
--   SYNCED           -> delete row, audit outreach.unsubscribe.global_synced
--   WORKSPACE_GONE   -> delete row, audit outreach.suppression.workspace_gone
--   TERMINAL_FAILED  -> redact ciphertext & stamp terminal_failed_at (unblocks send gate),
--                       audit outreach.suppression.sync_terminal_failed
--   RETRY            -> release lease & exponential backoff (keeps workspace send gate closed)
CREATE OR REPLACE FUNCTION public.app_finish_workspace_suppression(
  queue_id uuid,
  claim uuid,
  outcome text,
  failure_code text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  completed_id uuid;
  row_ws uuid;
  row_reason text;
BEGIN
  IF outcome = 'SYNCED' THEN
    DELETE FROM public.outreach_global_suppression_pending
    WHERE id = queue_id AND lease_token = claim AND terminal_failed_at IS NULL
    RETURNING id, crypto_workspace_id INTO completed_id, row_ws;
    IF completed_id IS NULL THEN RETURN false; END IF;
    INSERT INTO public.audit_log (id, realm, actor_id, action, target, detail)
    SELECT gen_random_uuid(), 'service', p.id::text, 'outreach.unsubscribe.global_synced',
           completed_id::text, jsonb_build_object('jobCode', p.job_code, 'workspaceId', row_ws)
    FROM public.outreach_global_suppression_principal p WHERE p.job_code = 'global_dnc_sync';
    RETURN true;
  END IF;

  IF outcome = 'WORKSPACE_GONE' THEN
    DELETE FROM public.outreach_global_suppression_pending
    WHERE id = queue_id AND lease_token = claim AND terminal_failed_at IS NULL
    RETURNING id, crypto_workspace_id INTO completed_id, row_ws;
    IF completed_id IS NULL THEN RETURN false; END IF;
    INSERT INTO public.audit_log (id, realm, actor_id, action, target, detail)
    SELECT gen_random_uuid(), 'service', p.id::text, 'outreach.suppression.workspace_gone',
           completed_id::text,
           jsonb_build_object('jobCode', p.job_code, 'outcome', 'WORKSPACE_GONE', 'workspaceId', row_ws)
    FROM public.outreach_global_suppression_principal p WHERE p.job_code = 'global_dnc_sync';
    RETURN true;
  END IF;

  IF outcome = 'TERMINAL_FAILED' THEN
    IF failure_code NOT IN ('ENGINE_INVALID_VALUE', 'ENGINE_VALIDATION_ERROR') THEN
      RAISE EXCEPTION 'unsupported terminal suppression failure code' USING ERRCODE = '22023';
    END IF;
    UPDATE public.outreach_global_suppression_pending
    SET lease_token = NULL,
        lease_until = NULL,
        last_error_code = failure_code,
        terminal_failed_at = now(),
        recipient_secret = '[redacted-terminal]'
    WHERE id = queue_id AND lease_token = claim AND terminal_failed_at IS NULL
    RETURNING id, crypto_workspace_id, reason INTO completed_id, row_ws, row_reason;
    IF completed_id IS NULL THEN RETURN false; END IF;
    INSERT INTO public.audit_log (id, realm, actor_id, action, target, detail)
    SELECT gen_random_uuid(), 'service', p.id::text, 'outreach.suppression.sync_terminal_failed',
           completed_id::text,
           jsonb_build_object(
             'jobCode', p.job_code,
             'outcome', 'TERMINAL_FAILED',
             'errorCode', failure_code,
             'reason', row_reason,
             'workspaceId', row_ws
           )
    FROM public.outreach_global_suppression_principal p WHERE p.job_code = 'global_dnc_sync';
    RETURN true;
  END IF;

  IF outcome = 'RETRY' THEN
    IF failure_code NOT IN (
      'TOKEN_UNAVAILABLE',
      'RECIPIENT_UNAVAILABLE',
      'ENGINE_REJECTED',
      'ENGINE_UNREACHABLE',
      'ENGINE_INVALID_ACK'
    ) THEN
      RAISE EXCEPTION 'unsupported suppression failure code' USING ERRCODE = '22023';
    END IF;
    UPDATE public.outreach_global_suppression_pending
    SET lease_token = NULL,
        lease_until = NULL,
        last_error_code = failure_code,
        next_attempt_at = now() + make_interval(secs => least(3600, 30 * (1 << least(attempt_count - 1, 7))))
    WHERE id = queue_id AND lease_token = claim AND terminal_failed_at IS NULL;
    RETURN FOUND;
  END IF;

  RAISE EXCEPTION 'unsupported suppression finish outcome' USING ERRCODE = '22023';
END
$$;

REVOKE ALL ON FUNCTION public.app_claim_global_unsubscribe(uuid, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_global_unsubscribe_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_enqueue_global_unsubscribe(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_enqueue_workspace_suppression(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_claim_workspace_suppression(uuid, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_finish_workspace_suppression(uuid, uuid, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_claim_global_unsubscribe(uuid, integer, uuid) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_global_unsubscribe_status() TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_enqueue_global_unsubscribe(uuid) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_enqueue_workspace_suppression(text, text, text) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_claim_workspace_suppression(uuid, integer, uuid) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_finish_workspace_suppression(uuid, uuid, text, text) TO gain_saas_app;

-- B1: Idempotent one-time backfill of all previously used non-local/non-test/demo unsubscribe tokens
-- (including tokens consumed between engine rollout and SaaS rollout). Already-queued ciphertexts
-- are skipped, and tokens are stamped with workspace_suppression_backfilled_at so re-running this
-- migration never re-enqueues previously backfilled or synced tokens.
DO $$
DECLARE
  backfilled_count integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('outreach-global-dnc'), 0);

  WITH candidates AS (
    SELECT t.id AS token_id, t.workspace_id, t.recipient_email
    FROM public.outreach_unsubscribe_token t
    LEFT JOIN public.followup_workspace_class w ON w.workspace_id = t.workspace_id
    WHERE t.used_at IS NOT NULL
      AND t.recipient_email IS NOT NULL
      AND NOT t.local_only
      AND t.workspace_suppression_backfilled_at IS NULL
      AND coalesce(w.class, 'unclassified') NOT IN ('test', 'demo')
  ),
  to_enqueue AS (
    SELECT DISTINCT c.workspace_id, c.recipient_email
    FROM candidates c
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.outreach_global_suppression_pending p
      WHERE p.crypto_workspace_id = c.workspace_id
        AND p.recipient_secret = c.recipient_email
        AND p.terminal_failed_at IS NULL
    )
  ),
  inserted AS (
    INSERT INTO public.outreach_global_suppression_pending (
      crypto_workspace_id,
      recipient_secret,
      reason,
      actor_id
    )
    SELECT workspace_id, recipient_email, 'unsubscribe_link', 'gain-saas:unsubscribe'
    FROM to_enqueue
    RETURNING id
  ),
  marked AS (
    UPDATE public.outreach_unsubscribe_token t
    SET workspace_suppression_backfilled_at = now()
    FROM candidates c
    WHERE t.id = c.token_id
    RETURNING t.id
  )
  SELECT count(*) INTO backfilled_count FROM inserted;

  IF backfilled_count > 0 THEN
    UPDATE public.outreach_global_suppression_principal
    SET revision = revision + 1
    WHERE job_code = 'global_dnc_sync';
  END IF;
END
$$;

COMMIT;
