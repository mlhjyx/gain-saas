BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- A platform job cannot depend on a tenant that may be disabled or physically cleared.
CREATE TABLE public.outreach_global_suppression_principal (
  job_code text PRIMARY KEY CHECK (job_code = 'global_dnc_sync'),
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
INSERT INTO public.outreach_global_suppression_principal (job_code) VALUES ('global_dnc_sync');

CREATE TABLE public.outreach_global_suppression_pending (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No tenant FK or token pointer: this UUID is the existing ciphertext's AAD context.
  crypto_workspace_id uuid NOT NULL,
  recipient_secret text NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  last_error_code text,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX outreach_global_suppression_pending_due_idx
  ON public.outreach_global_suppression_pending (next_attempt_at, id);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['outreach_global_suppression_principal', 'outreach_global_suppression_pending'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY owner_only ON public.%I TO %I USING (true) WITH CHECK (true)', relation, current_user);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, gain_saas_app', relation);
  END LOOP;
END
$$;

CREATE FUNCTION public.app_enqueue_global_unsubscribe(used_token_id uuid)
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
  INSERT INTO public.outreach_global_suppression_pending (crypto_workspace_id, recipient_secret)
  SELECT t.workspace_id, t.recipient_email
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

CREATE FUNCTION public.app_global_unsubscribe_status()
RETURNS TABLE (pending_count bigint, revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT (SELECT count(*) FROM public.outreach_global_suppression_pending), p.revision
  FROM public.outreach_global_suppression_principal p WHERE p.job_code = 'global_dnc_sync'
$$;

CREATE FUNCTION public.app_claim_global_unsubscribe(claim uuid, requested_limit integer, only_id uuid)
RETURNS TABLE (id uuid, crypto_workspace_id uuid, recipient_secret text)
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
  RETURNING p.id, p.crypto_workspace_id, p.recipient_secret
$$;

CREATE FUNCTION public.app_finish_global_unsubscribe(queue_id uuid, claim uuid, failure_code text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE completed_id uuid;
BEGIN
  IF failure_code IS NULL THEN
    DELETE FROM public.outreach_global_suppression_pending
    WHERE id = queue_id AND lease_token = claim
    RETURNING id INTO completed_id;
    IF completed_id IS NULL THEN RETURN false; END IF;
    INSERT INTO public.audit_log (id, realm, actor_id, action, target, detail)
    SELECT gen_random_uuid(), 'service', p.id::text, 'outreach.unsubscribe.global_synced',
           completed_id::text, jsonb_build_object('jobCode', p.job_code)
    FROM public.outreach_global_suppression_principal p WHERE p.job_code = 'global_dnc_sync';
    RETURN true;
  END IF;
  IF failure_code NOT IN ('TOKEN_UNAVAILABLE', 'RECIPIENT_UNAVAILABLE', 'ENGINE_REJECTED', 'ENGINE_UNREACHABLE', 'ENGINE_INVALID_ACK') THEN
    RAISE EXCEPTION 'unsupported suppression failure code' USING ERRCODE = '22023';
  END IF;
  UPDATE public.outreach_global_suppression_pending
  SET lease_token = NULL, lease_until = NULL, last_error_code = failure_code,
      next_attempt_at = now() + make_interval(secs => least(3600, 30 * (1 << least(attempt_count - 1, 7))))
  WHERE id = queue_id AND lease_token = claim;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION public.app_enqueue_global_unsubscribe(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_global_unsubscribe_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_claim_global_unsubscribe(uuid, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_finish_global_unsubscribe(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_enqueue_global_unsubscribe(uuid) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_global_unsubscribe_status() TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_claim_global_unsubscribe(uuid, integer, uuid) TO gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_finish_global_unsubscribe(uuid, uuid, text) TO gain_saas_app;

COMMIT;
