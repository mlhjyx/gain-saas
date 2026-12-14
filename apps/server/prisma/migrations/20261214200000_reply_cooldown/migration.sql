BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.outreach_reply ADD COLUMN cooldown_until timestamptz(3), ADD COLUMN cooldown_key text;
CREATE INDEX outreach_reply_cooling_idx ON public.outreach_reply(workspace_id, cooldown_key, cooldown_until);
ALTER TABLE public.outreach_global_suppression_pending
  ADD COLUMN cooldown_until timestamptz(3),
  DROP CONSTRAINT outreach_global_suppression_pending_reason_check,
  ADD CONSTRAINT outreach_global_suppression_pending_reason_check CHECK (
    (reason IN ('unsubscribe_link','unsubscribe','complaint') AND cooldown_until IS NULL)
    OR (reason = 'reply_cooldown' AND cooldown_until IS NOT NULL)
  ) NOT VALID;
ALTER TABLE public.outreach_global_suppression_pending VALIDATE CONSTRAINT outreach_global_suppression_pending_reason_check;

-- Never let a pre-upgrade worker interpret a temporary decline as unsubscribe_link.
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
    WHERE p.reason <> 'reply_cooldown' AND claim IS NOT NULL AND (only_id IS NULL OR p.id = only_id)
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

CREATE OR REPLACE FUNCTION public.app_claim_workspace_suppression_v2(
  claim uuid,
  requested_limit integer,
  only_id uuid
)
RETURNS TABLE (
  id uuid,
  crypto_workspace_id uuid,
  recipient_secret text,
  reason text,
  actor_id text,
  cooldown_until timestamptz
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
  RETURNING p.id, p.crypto_workspace_id, p.recipient_secret, p.reason, p.actor_id, p.cooldown_until
$$;

CREATE OR REPLACE FUNCTION public.app_enqueue_workspace_suppression_v2(
  p_recipient_secret text,
  p_reason text,
  p_actor_id text,
  p_until timestamptz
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
  IF p_reason NOT IN ('unsubscribe_link', 'unsubscribe', 'complaint', 'reply_cooldown') THEN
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
    actor_id,
    cooldown_until
  )
  VALUES (ws, p_recipient_secret, p_reason, normalized_actor, p_until)
  RETURNING id INTO queue_id;

  IF queue_id IS NOT NULL AND p_reason <> 'reply_cooldown' THEN
    UPDATE public.outreach_global_suppression_principal
    SET revision = revision + 1 WHERE job_code = 'global_dnc_sync';
  END IF;
  RETURN queue_id;
END
$$;


REVOKE ALL ON FUNCTION public.app_enqueue_workspace_suppression_v2(text,text,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_claim_workspace_suppression_v2(uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_enqueue_workspace_suppression_v2(text,text,text,timestamptz) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_claim_workspace_suppression_v2(uuid,integer,uuid) TO gain_saas_app;
-- Cooldowns already participate in the local reply-stop lock. A delayed mirror
-- must not stop unrelated addresses or change another workspace's send revision.
CREATE OR REPLACE FUNCTION public.app_global_unsubscribe_status()
RETURNS TABLE (pending_count bigint, revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT (
    SELECT count(*)
    FROM public.outreach_global_suppression_pending q
    WHERE q.terminal_failed_at IS NULL AND q.reason <> 'reply_cooldown'
      AND (
        public.current_workspace_id() IS NULL
        OR q.crypto_workspace_id = public.current_workspace_id()
      )
  ), p.revision
  FROM public.outreach_global_suppression_principal p
  WHERE p.job_code = 'global_dnc_sync'
$$;

COMMIT;
