BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Extend the durable suppression sync queue so existing in-flight unsubscribe rows
-- drain smoothly to POST /api/v1/outreach/dnc/workspace/suppress-service and new
-- complaint / reply-unsubscribe events use the same non-blocking durable queue.
ALTER TABLE public.outreach_global_suppression_pending
  ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT 'unsubscribe_link',
  ADD COLUMN IF NOT EXISTS actor_id text;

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

REVOKE ALL ON FUNCTION public.app_enqueue_global_unsubscribe(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_enqueue_workspace_suppression(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_claim_workspace_suppression(uuid, integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_enqueue_global_unsubscribe(uuid) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_enqueue_workspace_suppression(text, text, text) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_claim_workspace_suppression(uuid, integer, uuid) TO gain_saas_app;

COMMIT;
