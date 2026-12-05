BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.followup_outcome_event (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  origin_kind text NOT NULL CHECK (origin_kind IN ('qgo', 'outcome', 'reply', 'inbound_message', 'send', 'consent')),
  origin_id uuid,
  -- One-way digest of the local opaque source UUID and its namespace. It
  -- survives erasure solely to prevent the same source from being requeued.
  origin_fingerprint char(64) NOT NULL CHECK (origin_fingerprint ~ '^[0-9a-f]{64}$'),
  origin_revision integer NOT NULL CHECK (origin_revision > 0),
  event_type text NOT NULL CHECK (event_type IN (
    'legacy_opportunity_created', 'seller_reported_reply', 'won', 'smtp_accepted',
    'human_reply', 'out_of_office', 'unsubscribed', 'complaint',
    'bounce_invalid_address', 'bounce_temporary', 'bounce_policy'
  )),
  occurred_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'service')),
  actor_ref uuid,
  observed_or_confirmed text NOT NULL CHECK (observed_or_confirmed IN ('system_observed', 'seller_confirmed')),
  producer_code text NOT NULL CHECK (producer_code IN ('legacy_opportunity', 'seller_record', 'outreach_sender', 'imap_ingest', 'outreach_compliance')),
  source_category text CHECK (source_category IN ('system_observed', 'seller_confirmed', 'test_or_demo')),
  workspace_class_version integer CHECK (workspace_class_version > 0),
  engagement_id uuid,
  delivery_id uuid,
  buyer_company_id uuid,
  subject_ref uuid,
  contact_point_id uuid,
  context jsonb,
  evidence_refs jsonb,
  details jsonb,
  change_kind text NOT NULL DEFAULT 'original' CHECK (change_kind IN ('original', 'replace', 'retract')),
  corrects_event_id uuid,
  causal_event_id uuid,
  correction_reason text,
  payload_digest char(64),
  erased_at timestamptz,
  PRIMARY KEY (workspace_id, event_id),
  UNIQUE (workspace_id, origin_kind, origin_id, origin_revision, event_type),
  UNIQUE (workspace_id, origin_fingerprint),
  FOREIGN KEY (workspace_id, engagement_id, delivery_id)
    REFERENCES public.followup_delivery(workspace_id, engagement_id, id)
    ON DELETE SET NULL (engagement_id, delivery_id),
  FOREIGN KEY (workspace_id, corrects_event_id) REFERENCES public.followup_outcome_event(workspace_id, event_id),
  FOREIGN KEY (workspace_id, causal_event_id) REFERENCES public.followup_outcome_event(workspace_id, event_id),
  CHECK (corrects_event_id IS DISTINCT FROM event_id AND causal_event_id IS DISTINCT FROM event_id),
  CHECK ((change_kind = 'original' AND corrects_event_id IS NULL AND correction_reason IS NULL)
      OR (change_kind <> 'original' AND corrects_event_id IS NOT NULL AND correction_reason IS NOT NULL)),
  CHECK ((engagement_id IS NULL) = (delivery_id IS NULL)),
  CHECK (context IS NULL OR jsonb_typeof(context) = 'object'),
  CHECK (evidence_refs IS NULL OR jsonb_typeof(evidence_refs) = 'array'),
  CHECK (details IS NULL OR jsonb_typeof(details) = 'object'),
  CHECK (payload_digest IS NULL OR (payload_digest ~ '^[0-9a-f]{64}$' AND source_category IS NOT NULL
      AND workspace_class_version IS NOT NULL AND context IS NOT NULL AND evidence_refs IS NOT NULL
      AND details IS NOT NULL)),
  CHECK ((erased_at IS NULL AND origin_id IS NOT NULL AND occurred_at IS NOT NULL)
      OR (erased_at IS NOT NULL AND origin_id IS NULL AND actor_ref IS NULL AND occurred_at IS NULL
        AND engagement_id IS NULL AND delivery_id IS NULL AND buyer_company_id IS NULL
        AND subject_ref IS NULL AND contact_point_id IS NULL AND context IS NULL
        AND evidence_refs IS NULL AND details IS NULL AND payload_digest IS NULL
        AND corrects_event_id IS NULL AND causal_event_id IS NULL))
);
CREATE INDEX followup_outcome_event_company_idx ON public.followup_outcome_event(workspace_id, buyer_company_id)
  WHERE erased_at IS NULL AND buyer_company_id IS NOT NULL;
CREATE INDEX followup_outcome_event_subject_idx ON public.followup_outcome_event(workspace_id, subject_ref)
  WHERE erased_at IS NULL AND subject_ref IS NOT NULL;
CREATE INDEX followup_outcome_event_contact_point_idx ON public.followup_outcome_event(workspace_id, contact_point_id)
  WHERE erased_at IS NULL AND contact_point_id IS NOT NULL;

CREATE TABLE public.followup_outbox (
  workspace_id uuid NOT NULL,
  event_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('waiting_context', 'pending', 'leased', 'acked', 'dead', 'erased')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  first_attempt_at timestamptz,
  last_attempt_at timestamptz,
  receipt_id uuid,
  engine_received_at timestamptz,
  acked_at timestamptz,
  last_error_code text,
  dead_at timestamptz,
  replay_count integer NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
  PRIMARY KEY (workspace_id, event_id),
  FOREIGN KEY (workspace_id, event_id) REFERENCES public.followup_outcome_event (workspace_id, event_id) ON DELETE CASCADE,
  CHECK ((state = 'leased' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
      OR (state <> 'leased' AND lease_token IS NULL AND lease_until IS NULL)),
  CHECK ((state = 'acked' AND receipt_id IS NOT NULL AND engine_received_at IS NOT NULL AND acked_at IS NOT NULL)
      OR (state <> 'acked' AND receipt_id IS NULL AND engine_received_at IS NULL AND acked_at IS NULL)),
  CHECK ((state = 'dead') = (dead_at IS NOT NULL))
);
CREATE UNIQUE INDEX followup_outbox_receipt_idx ON public.followup_outbox(workspace_id, receipt_id)
  WHERE receipt_id IS NOT NULL;
CREATE INDEX followup_outbox_pending_idx ON public.followup_outbox(workspace_id, next_attempt_at, event_id)
  WHERE state = 'pending';
CREATE INDEX followup_outbox_leased_idx ON public.followup_outbox(workspace_id, lease_until, event_id)
  WHERE state = 'leased';

ALTER TABLE public.followup_outcome_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.followup_outcome_event FORCE ROW LEVEL SECURITY;
CREATE POLICY followup_outcome_event_tenant_isolation ON public.followup_outcome_event
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
ALTER TABLE public.followup_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.followup_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY followup_outbox_tenant_isolation ON public.followup_outbox
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.followup_outcome_event, public.followup_outbox FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, DELETE ON public.followup_outcome_event, public.followup_outbox TO gain_saas_app;
GRANT UPDATE (origin_id, occurred_at, actor_ref, engagement_id, delivery_id, buyer_company_id,
  subject_ref, contact_point_id, context, evidence_refs, details, change_kind, corrects_event_id,
  causal_event_id, correction_reason, payload_digest, erased_at) ON public.followup_outcome_event TO gain_saas_app;
GRANT UPDATE (state, attempt_count, next_attempt_at, lease_token, lease_until, first_attempt_at,
  last_attempt_at, receipt_id, engine_received_at, acked_at, last_error_code, dead_at, replay_count)
  ON public.followup_outbox TO gain_saas_app;

-- Refuse in-place edits of a sealed payload, including edits by a stale producer.
CREATE FUNCTION public.followup_outcome_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.erased_at IS NOT NULL OR (OLD.payload_digest IS NOT NULL AND NEW.erased_at IS NULL) THEN
    -- Deleting a delivery can detach its indexed FK, leaving the sealed payload intact.
    IF NEW IS DISTINCT FROM OLD AND (to_jsonb(NEW) - 'engagement_id' - 'delivery_id') IS DISTINCT FROM
        (to_jsonb(OLD) - 'engagement_id' - 'delivery_id') THEN
      RAISE check_violation USING MESSAGE = 'follow-up outcome payload is immutable';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.followup_outcome_immutable() FROM PUBLIC;
CREATE TRIGGER followup_outcome_immutable BEFORE UPDATE ON public.followup_outcome_event
  FOR EACH ROW EXECUTE FUNCTION public.followup_outcome_immutable();

ALTER TABLE public.opportunity_outcome ADD COLUMN command_id uuid, ADD COLUMN command_digest char(64);
CREATE UNIQUE INDEX opportunity_outcome_command_idx ON public.opportunity_outcome(workspace_id, command_id);
ALTER TABLE public.outreach_reply ADD COLUMN command_id uuid, ADD COLUMN command_digest char(64);
CREATE UNIQUE INDEX outreach_reply_command_idx ON public.outreach_reply(workspace_id, command_id);
ALTER TABLE public.outreach_send ADD COLUMN unsubscribe_token_id uuid;
CREATE UNIQUE INDEX outreach_send_unsubscribe_token_idx ON public.outreach_send(workspace_id, unsubscribe_token_id);

COMMIT;
