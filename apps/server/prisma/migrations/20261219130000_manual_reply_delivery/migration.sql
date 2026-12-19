BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF current_user = 'gain_saas_app' THEN
    RAISE insufficient_privilege USING MESSAGE = 'manual reply delivery migration requires migration owner';
  END IF;
END $$;

-- 1. Expand purpose on the five queue/approval/authorization tables (existing rows default to ORDINARY).
ALTER TABLE public.outreach_batch
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'ORDINARY',
  ADD COLUMN IF NOT EXISTS manual_reply_id uuid,
  ADD COLUMN IF NOT EXISTS manual_version integer,
  ADD COLUMN IF NOT EXISTS manual_request_id uuid,
  ADD COLUMN IF NOT EXISTS manual_send_id uuid,
  ADD COLUMN IF NOT EXISTS manual_approval_id uuid,
  ADD COLUMN IF NOT EXISTS manual_draft_id uuid;

ALTER TABLE public.outreach_draft
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'ORDINARY';

ALTER TABLE public.outreach_batch_approval
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'ORDINARY';

ALTER TABLE public.campaign_execution_authorization
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'ORDINARY';

ALTER TABLE public.outreach_send_job
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'ORDINARY',
  ADD COLUMN IF NOT EXISTS manual_batch_id uuid;

-- 2. Purpose value and shape CHECK constraints (NOT VALID; validated in 20261219130100).
ALTER TABLE public.outreach_batch
  ADD CONSTRAINT outreach_batch_purpose_check
    CHECK (purpose IN ('ORDINARY', 'MANUAL_REPLY')) NOT VALID,
  ADD CONSTRAINT outreach_batch_manual_reply_shape
    CHECK (
      CASE WHEN purpose = 'MANUAL_REPLY' THEN
        num_nonnulls(manual_reply_id, manual_version, manual_approval_id, manual_draft_id) = 4
        AND manual_version > 0
        AND mailbox_id IS NOT NULL
        AND content_hash IS NOT NULL
        AND campaign_id IS NULL
        AND experiment_id IS NULL
        AND num_nonnulls(manual_request_id, manual_send_id, authorization_id) IN (0, 3)
        AND (
          status NOT IN ('QUEUED'::"OutreachBatchStatus", 'SENT'::"OutreachBatchStatus", 'COMPLETED'::"OutreachBatchStatus")
          OR num_nonnulls(manual_request_id, manual_send_id, authorization_id) = 3
        )
        AND (
          status NOT IN ('DRAFT'::"OutreachBatchStatus", 'PENDING_APPROVAL'::"OutreachBatchStatus", 'DECLINED'::"OutreachBatchStatus")
          OR num_nonnulls(manual_request_id, manual_send_id, authorization_id) = 0
        )
      ELSE
        num_nonnulls(manual_reply_id, manual_version, manual_request_id, manual_send_id, manual_approval_id, manual_draft_id) = 0
      END
    ) NOT VALID;

ALTER TABLE public.outreach_draft
  ADD CONSTRAINT outreach_draft_purpose_check
    CHECK (purpose IN ('ORDINARY', 'MANUAL_REPLY')) NOT VALID,
  ADD CONSTRAINT outreach_draft_manual_reply_shape
    CHECK (
      purpose = 'ORDINARY' OR (
        visibility = 'private'
        AND recipient_email LIKE 'enc:v2:%'
        AND content_hash IS NOT NULL
        AND subject = 'manual-reply/v1/' || content_hash
        AND body = subject
        AND contact_reply_stop_id IS NULL
      )
    ) NOT VALID;

ALTER TABLE public.outreach_batch_approval
  ADD CONSTRAINT outreach_batch_approval_purpose_check
    CHECK (purpose IN ('ORDINARY', 'MANUAL_REPLY')) NOT VALID,
  ADD CONSTRAINT outreach_batch_approval_manual_reply_shape
    CHECK (purpose = 'ORDINARY' OR retry_of_send_id IS NULL) NOT VALID;

ALTER TABLE public.campaign_execution_authorization
  ADD CONSTRAINT campaign_execution_authorization_purpose_check
    CHECK (purpose IN ('ORDINARY', 'MANUAL_REPLY')) NOT VALID,
  ADD CONSTRAINT campaign_execution_authorization_manual_reply_shape
    CHECK (purpose = 'ORDINARY' OR max_uses = 1) NOT VALID;

ALTER TABLE public.outreach_send_job
  ADD CONSTRAINT outreach_send_job_purpose_check
    CHECK (purpose IN ('ORDINARY', 'MANUAL_REPLY')) NOT VALID,
  ADD CONSTRAINT outreach_send_job_manual_reply_shape
    CHECK (
      CASE WHEN purpose = 'MANUAL_REPLY' THEN
        manual_batch_id IS NOT NULL AND manual_batch_id = batch_id AND approval_id IS NOT NULL
      ELSE
        manual_batch_id IS NULL
      END
    ) NOT VALID;

-- 3. Uniqueness and same-workspace purpose FKs (prevent cross-purpose binding).
ALTER TABLE public.outreach_batch
  ADD CONSTRAINT outreach_batch_workspace_id_purpose_key UNIQUE (workspace_id, id, purpose),
  ADD CONSTRAINT outreach_batch_manual_request_key UNIQUE (workspace_id, manual_request_id),
  ADD CONSTRAINT outreach_batch_manual_send_key UNIQUE (workspace_id, manual_send_id),
  ADD CONSTRAINT outreach_batch_manual_approval_key UNIQUE (workspace_id, manual_approval_id),
  ADD CONSTRAINT outreach_batch_manual_draft_key UNIQUE (workspace_id, manual_draft_id);

CREATE UNIQUE INDEX IF NOT EXISTS outreach_batch_manual_authorization_once
  ON public.outreach_batch (workspace_id, authorization_id)
  WHERE purpose = 'MANUAL_REPLY' AND authorization_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS outreach_draft_manual_one_per_batch
  ON public.outreach_draft (workspace_id, batch_id)
  WHERE purpose = 'MANUAL_REPLY';

CREATE UNIQUE INDEX IF NOT EXISTS outreach_batch_approval_manual_one_per_batch
  ON public.outreach_batch_approval (workspace_id, batch_id)
  WHERE purpose = 'MANUAL_REPLY';

CREATE UNIQUE INDEX IF NOT EXISTS outreach_send_job_manual_one_per_batch
  ON public.outreach_send_job (workspace_id, batch_id)
  WHERE purpose = 'MANUAL_REPLY';

CREATE INDEX IF NOT EXISTS outreach_batch_manual_reply_idx
  ON public.outreach_batch (workspace_id, manual_reply_id, manual_version)
  WHERE purpose = 'MANUAL_REPLY';

CREATE INDEX IF NOT EXISTS outreach_send_job_purpose_due_idx
  ON public.outreach_send_job (purpose, state, next_attempt_at);

ALTER TABLE public.outreach_draft
  ADD CONSTRAINT outreach_draft_batch_purpose_fkey
    FOREIGN KEY (workspace_id, batch_id, purpose)
    REFERENCES public.outreach_batch (workspace_id, id, purpose)
    ON DELETE CASCADE NOT VALID;

ALTER TABLE public.outreach_batch_approval
  ADD CONSTRAINT outreach_batch_approval_batch_purpose_fkey
    FOREIGN KEY (workspace_id, batch_id, purpose)
    REFERENCES public.outreach_batch (workspace_id, id, purpose)
    ON DELETE CASCADE NOT VALID;

-- Historical orphan ORDINARY jobs keep manual_batch_id IS NULL so MATCH SIMPLE passes validation,
-- while MANUAL_REPLY jobs enforce manual_batch_id = batch_id and strict FK integrity.
ALTER TABLE public.outreach_send_job
  ADD CONSTRAINT outreach_send_job_manual_batch_purpose_fkey
    FOREIGN KEY (workspace_id, manual_batch_id, purpose)
    REFERENCES public.outreach_batch (workspace_id, id, purpose)
    ON DELETE CASCADE NOT VALID;

CREATE OR REPLACE FUNCTION public.outreach_send_job_guard_purpose()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_batch_purpose text;
  v_draft_id uuid;
  v_approval_id uuid;
BEGIN
  IF NEW.purpose = 'MANUAL_REPLY' THEN
    SELECT b.purpose, b.manual_draft_id, b.manual_approval_id
    INTO v_batch_purpose, v_draft_id, v_approval_id
    FROM public.outreach_batch b
    WHERE b.workspace_id = NEW.workspace_id AND b.id = NEW.batch_id;
    IF v_batch_purpose IS DISTINCT FROM 'MANUAL_REPLY'
       OR v_draft_id IS DISTINCT FROM NEW.draft_id
       OR v_approval_id IS DISTINCT FROM NEW.approval_id THEN
      RAISE EXCEPTION 'MANUAL_REPLY send job must match its MANUAL_REPLY batch draft and approval'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT b.purpose
    INTO v_batch_purpose
    FROM public.outreach_batch b
    WHERE b.workspace_id = NEW.workspace_id AND b.id = NEW.batch_id;
    IF v_batch_purpose IS NOT NULL AND v_batch_purpose <> 'ORDINARY' THEN
      RAISE EXCEPTION 'ORDINARY send job cannot bind to a non-ORDINARY batch'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- 2b. Protect MANUAL_REPLY drafts from legacy inbound workers that stamp contact_reply_stop_id
--     without filtering purpose = 'ORDINARY' (prevents SQLSTATE 23514 rollback of unsubscribe/bounce/complaint).
CREATE OR REPLACE FUNCTION public.outreach_draft_protect_manual_reply_stop()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.purpose = 'MANUAL_REPLY'
     AND NEW.purpose = 'MANUAL_REPLY'
     AND OLD.contact_reply_stop_id IS NULL
     AND NEW.contact_reply_stop_id IS NOT NULL THEN
    NEW.contact_reply_stop_id := NULL;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS outreach_draft_protect_manual_reply_stop_trg ON public.outreach_draft;
CREATE TRIGGER outreach_draft_protect_manual_reply_stop_trg
  BEFORE UPDATE OF contact_reply_stop_id ON public.outreach_draft
  FOR EACH ROW
  EXECUTE FUNCTION public.outreach_draft_protect_manual_reply_stop();

-- 2c. Monotonic terminal guard for MANUAL_REPLY execution authorization: once DATA-354 pre-body check
--     atomically commits state = 'CONSUMED', concurrent revoke cannot overwrite CONSUMED -> REVOKED.
CREATE OR REPLACE FUNCTION public.campaign_authz_guard_manual_reply_consumed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.purpose = 'MANUAL_REPLY'
     AND OLD.state = 'CONSUMED'::"CampaignAuthorizationState"
     AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.revoked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'MANUAL_REPLY_AUTHORIZATION_ALREADY_CONSUMED'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS campaign_authz_guard_manual_reply_consumed_trg ON public.campaign_execution_authorization;
CREATE TRIGGER campaign_authz_guard_manual_reply_consumed_trg
  BEFORE UPDATE ON public.campaign_execution_authorization
  FOR EACH ROW
  EXECUTE FUNCTION public.campaign_authz_guard_manual_reply_consumed();

DROP TRIGGER IF EXISTS outreach_send_job_guard_purpose_trg ON public.outreach_send_job;
CREATE TRIGGER outreach_send_job_guard_purpose_trg
  BEFORE INSERT OR UPDATE OF workspace_id, batch_id, manual_batch_id, draft_id, approval_id, purpose
  ON public.outreach_send_job
  FOR EACH ROW
  EXECUTE FUNCTION public.outreach_send_job_guard_purpose();

-- 4. Protect legacy consumers: keep exact 3-arg claim signature/columns/ordering/grants, filter ORDINARY only.
CREATE OR REPLACE FUNCTION public.app_claim_outreach_send_jobs(
  p_limit integer,
  p_now timestamptz,
  p_claim_token uuid
)
RETURNS TABLE(
  id uuid,
  workspace_id uuid,
  batch_id uuid,
  draft_id uuid,
  attempts integer
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH due AS (
    SELECT j.id
    FROM public.outreach_send_job j
    WHERE j.purpose = 'ORDINARY'
      AND j.state = 'PENDING'::"OutreachSendJobState"
      AND j.next_attempt_at <= (p_now AT TIME ZONE 'UTC')
    ORDER BY j.next_attempt_at ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.outreach_send_job j
  SET state = 'CLAIMED'::"OutreachSendJobState",
      claim_token = p_claim_token,
      claimed_at = (p_now AT TIME ZONE 'UTC'),
      attempts = j.attempts + 1,
      updated_at = (now() AT TIME ZONE 'UTC')
  FROM due
  WHERE j.purpose = 'ORDINARY' AND j.id = due.id
  RETURNING j.id, j.workspace_id, j.batch_id, j.draft_id, j.attempts
$$;
REVOKE ALL ON FUNCTION public.app_claim_outreach_send_jobs(integer, timestamptz, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_outreach_send_jobs(integer, timestamptz, uuid) TO gain_saas_app;

-- 5. New purpose-aware worker claim function returning purpose from the shared queue table.
CREATE OR REPLACE FUNCTION public.app_claim_outreach_send_jobs_v2(
  p_limit integer,
  p_now timestamptz,
  p_claim_token uuid,
  p_purposes text[] DEFAULT ARRAY['ORDINARY', 'MANUAL_REPLY']::text[]
)
RETURNS TABLE(
  id uuid,
  workspace_id uuid,
  batch_id uuid,
  draft_id uuid,
  attempts integer,
  purpose text
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH due AS (
    SELECT j.id
    FROM public.outreach_send_job j
    WHERE j.purpose = ANY(p_purposes)
      AND j.state = 'PENDING'::"OutreachSendJobState"
      AND j.next_attempt_at <= (p_now AT TIME ZONE 'UTC')
    ORDER BY j.next_attempt_at ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.outreach_send_job j
  SET state = 'CLAIMED'::"OutreachSendJobState",
      claim_token = p_claim_token,
      claimed_at = (p_now AT TIME ZONE 'UTC'),
      attempts = j.attempts + 1,
      updated_at = (now() AT TIME ZONE 'UTC')
  FROM due
  WHERE j.id = due.id
  RETURNING j.id, j.workspace_id, j.batch_id, j.draft_id, j.attempts, j.purpose
$$;
REVOKE ALL ON FUNCTION public.app_claim_outreach_send_jobs_v2(integer, timestamptz, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_outreach_send_jobs_v2(integer, timestamptz, uuid, text[]) TO gain_saas_app;

-- 6. Safe stale-claim recovery: ONLY requeue CLAIMED jobs proven to have ZERO outreach_send reservation
--    after claim TTL and batch leases have expired. Any job with an outreach_send row is finalized as FAILED, never requeued.
CREATE OR REPLACE FUNCTION public.app_recover_stale_outreach_send_jobs(
  p_now timestamptz,
  p_claim_ttl_seconds integer,
  p_limit integer DEFAULT 50
)
RETURNS TABLE(
  recovered integer,
  fenced_failed integer
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_cutoff timestamp(3) := (p_now AT TIME ZONE 'UTC') - make_interval(secs => GREATEST(p_claim_ttl_seconds, 1));
  v_old_scope text := current_setting('app.current_workspace_id', true);
  v_recovered integer := 0;
  v_fenced integer := 0;
  v_row record;
  v_batch_locked boolean;
  v_has_send boolean;
BEGIN
  FOR v_row IN
    SELECT j.id, j.workspace_id, j.batch_id, j.draft_id, j.approval_id, j.purpose
    FROM public.outreach_send_job j
    WHERE j.state = 'CLAIMED'::"OutreachSendJobState"
      AND j.claimed_at IS NOT NULL
      AND j.claimed_at <= v_cutoff
    ORDER BY j.claimed_at ASC
    LIMIT GREATEST(p_limit, 1)
    FOR UPDATE OF j SKIP LOCKED
  LOOP
    -- Scope tenant GUC to the candidate job's workspace so FORCE RLS on outreach_send is strictly respected.
    PERFORM set_config('app.current_workspace_id', v_row.workspace_id::text, true);

    SELECT EXISTS (
      SELECT 1
      FROM public.outreach_batch b
      WHERE b.workspace_id = v_row.workspace_id
        AND b.id = v_row.batch_id
        AND (
          (b.worker_lease_token IS NOT NULL AND b.worker_lease_until IS NOT NULL AND b.worker_lease_until > p_now)
          OR (b.send_lock_token IS NOT NULL AND b.send_locked_until IS NOT NULL AND b.send_locked_until > p_now)
        )
    ) INTO v_batch_locked;

    IF v_batch_locked THEN
      PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
      CONTINUE;
    END IF;

    -- Lock the batch row non-blockingly if it exists so recovery cannot race an active reserve transaction.
    IF EXISTS (SELECT 1 FROM public.outreach_batch b WHERE b.workspace_id = v_row.workspace_id AND b.id = v_row.batch_id) THEN
      PERFORM 1
      FROM public.outreach_batch b
      WHERE b.workspace_id = v_row.workspace_id AND b.id = v_row.batch_id
      FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
        CONTINUE;
      END IF;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM public.outreach_send s
      WHERE s.workspace_id = v_row.workspace_id
        AND s.batch_id = v_row.batch_id
        AND s.draft_id = v_row.draft_id
        AND (
          v_row.purpose = 'MANUAL_REPLY'
          OR s.approval_id IS NOT DISTINCT FROM v_row.approval_id
          OR s.delivery_state = 'UNCONFIRMED'::"OutreachDeliveryState"
          OR (s.status = 'FAILED'::"OutreachSendStatus" AND s.delivery_state IS NULL)
        )
    ) INTO v_has_send;

    IF v_has_send THEN
      UPDATE public.outreach_send_job
      SET state = 'FAILED'::"OutreachSendJobState",
          claim_token = NULL,
          claimed_at = NULL,
          last_error = 'OUTREACH_HANDOFF_UNCONFIRMED',
          updated_at = (now() AT TIME ZONE 'UTC')
      WHERE id = v_row.id AND state = 'CLAIMED'::"OutreachSendJobState";
      v_fenced := v_fenced + 1;
    ELSE
      UPDATE public.outreach_send_job
      SET state = 'PENDING'::"OutreachSendJobState",
          claim_token = NULL,
          claimed_at = NULL,
          next_attempt_at = (p_now AT TIME ZONE 'UTC'),
          last_error = 'STALE_CLAIM_RECOVERED',
          updated_at = (now() AT TIME ZONE 'UTC')
      WHERE id = v_row.id AND state = 'CLAIMED'::"OutreachSendJobState";
      v_recovered := v_recovered + 1;
    END IF;

    PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
  END LOOP;

  PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
  RETURN QUERY SELECT v_recovered, v_fenced;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
  RAISE;
END
$$;
REVOKE ALL ON FUNCTION public.app_recover_stale_outreach_send_jobs(timestamptz, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_recover_stale_outreach_send_jobs(timestamptz, integer, integer) TO gain_saas_app;

-- 7. Protect legacy batch lease functions (ORDINARY only) and add purpose-aware v2 lease helpers.
CREATE OR REPLACE FUNCTION public.app_claim_outreach_batch_lease(
  p_batch_id uuid,
  p_lease_token uuid,
  p_now timestamptz,
  p_lease_until timestamptz
)
RETURNS TABLE(outcome text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_locked_id uuid;
  v_lease_token uuid;
  v_lease_until timestamptz;
BEGIN
  SELECT b.id, b.worker_lease_token, b.worker_lease_until
  INTO v_locked_id, v_lease_token, v_lease_until
  FROM public.outreach_batch b
  WHERE b.purpose = 'ORDINARY' AND b.id = p_batch_id
  FOR UPDATE SKIP LOCKED;

  IF v_locked_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.outreach_batch b WHERE b.purpose = 'ORDINARY' AND b.id = p_batch_id) THEN
      RETURN QUERY SELECT 'LOCKED'::text;
    ELSE
      RETURN QUERY SELECT 'NOT_FOUND'::text;
    END IF;
    RETURN;
  END IF;

  IF v_lease_token IS NOT NULL AND v_lease_until IS NOT NULL AND v_lease_until > p_now THEN
    RETURN QUERY SELECT 'LOCKED'::text;
    RETURN;
  END IF;

  UPDATE public.outreach_batch
  SET worker_lease_token = p_lease_token,
      worker_lease_until = p_lease_until
  WHERE purpose = 'ORDINARY' AND id = p_batch_id;

  RETURN QUERY SELECT 'ACQUIRED'::text;
END
$$;
REVOKE ALL ON FUNCTION public.app_claim_outreach_batch_lease(uuid, uuid, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_outreach_batch_lease(uuid, uuid, timestamptz, timestamptz) TO gain_saas_app;

CREATE OR REPLACE FUNCTION public.app_release_outreach_batch_lease(
  p_batch_id uuid,
  p_lease_token uuid
)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH updated AS (
    UPDATE public.outreach_batch
    SET worker_lease_token = NULL,
        worker_lease_until = NULL
    WHERE purpose = 'ORDINARY' AND id = p_batch_id
      AND worker_lease_token = p_lease_token
    RETURNING 1
  )
  SELECT COUNT(*)::integer FROM updated
$$;
REVOKE ALL ON FUNCTION public.app_release_outreach_batch_lease(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_release_outreach_batch_lease(uuid, uuid) TO gain_saas_app;

CREATE OR REPLACE FUNCTION public.app_claim_outreach_batch_lease_v2(
  p_batch_id uuid,
  p_lease_token uuid,
  p_now timestamptz,
  p_lease_until timestamptz,
  p_purpose text
)
RETURNS TABLE(outcome text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_locked_id uuid;
  v_lease_token uuid;
  v_lease_until timestamptz;
BEGIN
  IF p_purpose NOT IN ('ORDINARY', 'MANUAL_REPLY') THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text;
    RETURN;
  END IF;

  SELECT b.id, b.worker_lease_token, b.worker_lease_until
  INTO v_locked_id, v_lease_token, v_lease_until
  FROM public.outreach_batch b
  WHERE b.purpose = p_purpose AND b.id = p_batch_id
  FOR UPDATE SKIP LOCKED;

  IF v_locked_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.outreach_batch b WHERE b.purpose = p_purpose AND b.id = p_batch_id) THEN
      RETURN QUERY SELECT 'LOCKED'::text;
    ELSE
      RETURN QUERY SELECT 'NOT_FOUND'::text;
    END IF;
    RETURN;
  END IF;

  IF v_lease_token IS NOT NULL AND v_lease_until IS NOT NULL AND v_lease_until > p_now THEN
    RETURN QUERY SELECT 'LOCKED'::text;
    RETURN;
  END IF;

  UPDATE public.outreach_batch
  SET worker_lease_token = p_lease_token,
      worker_lease_until = p_lease_until
  WHERE purpose = p_purpose AND id = p_batch_id;

  RETURN QUERY SELECT 'ACQUIRED'::text;
END
$$;
REVOKE ALL ON FUNCTION public.app_claim_outreach_batch_lease_v2(uuid, uuid, timestamptz, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_outreach_batch_lease_v2(uuid, uuid, timestamptz, timestamptz, text) TO gain_saas_app;

CREATE OR REPLACE FUNCTION public.app_release_outreach_batch_lease_v2(
  p_batch_id uuid,
  p_lease_token uuid,
  p_purpose text
)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH updated AS (
    UPDATE public.outreach_batch
    SET worker_lease_token = NULL,
        worker_lease_until = NULL
    WHERE purpose = p_purpose AND id = p_batch_id
      AND worker_lease_token = p_lease_token
    RETURNING 1
  )
  SELECT COUNT(*)::integer FROM updated
$$;
REVOKE ALL ON FUNCTION public.app_release_outreach_batch_lease_v2(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_release_outreach_batch_lease_v2(uuid, uuid, text) TO gain_saas_app;

-- 8. Discover MANUAL_REPLY batches with committed SMTP_HANDOFF_RECEIPT still stuck UNCONFIRMED
--    (e.g. crash between journalReceipt and finishManualReplyDispatch) so OutreachSenderWorker converges them.
--    Scans per workspace with JOIN outreach_send + EXISTS SMTP_HANDOFF_RECEIPT under FORCE RLS so
--    earlier un-receipted UNCONFIRMED backlog can NEVER starve later committed 250 receipts.
CREATE OR REPLACE FUNCTION public.app_list_unreconciled_manual_reply_batches(
  p_limit integer DEFAULT 20
)
RETURNS TABLE(
  workspace_id uuid,
  batch_id uuid
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old_scope text := current_setting('app.current_workspace_id', true);
  v_ws record;
  v_row record;
  v_emitted integer := 0;
  v_cap integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
BEGIN
  FOR v_ws IN
    SELECT DISTINCT b.workspace_id
    FROM public.outreach_batch b
    WHERE b.purpose = 'MANUAL_REPLY'
      AND b.status = 'QUEUED'::"OutreachBatchStatus"
      AND b.manual_send_id IS NOT NULL
      AND (b.worker_lease_token IS NULL OR b.worker_lease_until IS NULL OR b.worker_lease_until <= now())
      AND (b.send_lock_token IS NULL OR b.send_locked_until IS NULL OR b.send_locked_until <= now())
    ORDER BY b.workspace_id ASC
  LOOP
    PERFORM set_config('app.current_workspace_id', v_ws.workspace_id::text, true);
    FOR v_row IN
      SELECT b.id
      FROM public.outreach_batch b
      JOIN public.outreach_send s
        ON s.workspace_id = b.workspace_id
       AND s.id = b.manual_send_id
       AND s.batch_id = b.id
       AND s.delivery_state = 'UNCONFIRMED'::"OutreachDeliveryState"
      WHERE b.workspace_id = v_ws.workspace_id
        AND b.purpose = 'MANUAL_REPLY'
        AND b.status = 'QUEUED'::"OutreachBatchStatus"
        AND b.manual_send_id IS NOT NULL
        AND (b.worker_lease_token IS NULL OR b.worker_lease_until IS NULL OR b.worker_lease_until <= now())
        AND (b.send_lock_token IS NULL OR b.send_locked_until IS NULL OR b.send_locked_until <= now())
        AND EXISTS (
          SELECT 1
          FROM public.outreach_batch_event e
          WHERE e.workspace_id = b.workspace_id
            AND e.batch_id = b.id
            AND e.type = 'SMTP_HANDOFF_RECEIPT'
        )
      ORDER BY b.updated_at ASC, b.id ASC
      LIMIT (v_cap - v_emitted)
    LOOP
      workspace_id := v_ws.workspace_id;
      batch_id := v_row.id;
      RETURN NEXT;
      v_emitted := v_emitted + 1;
      IF v_emitted >= v_cap THEN
        PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
        RETURN;
      END IF;
    END LOOP;
    PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
  END LOOP;

  PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
  RETURN;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.current_workspace_id', coalesce(v_old_scope, ''), true);
  RAISE;
END
$$;
REVOKE ALL ON FUNCTION public.app_list_unreconciled_manual_reply_batches(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_list_unreconciled_manual_reply_batches(integer) TO gain_saas_app;

COMMIT;
