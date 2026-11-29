-- Pause and drain both send entry points before applying. The old sender can
-- consume an authorization and lose the receipt without identifying the draft.
-- Keep old enum values readable and leave historical send/approval rows intact.
BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TYPE "OutreachDeliveryState" AS ENUM ('UNCONFIRMED', 'NOT_SENT', 'ACCEPTED');
ALTER TABLE public.outreach_send
    ADD COLUMN approval_id UUID,
    ADD COLUMN delivery_state "OutreachDeliveryState";
ALTER TABLE public.outreach_send_job ADD COLUMN approval_id UUID;
ALTER TABLE public.outreach_batch_approval ADD COLUMN retry_of_send_id UUID;
ALTER TABLE public.outreach_batch
    ADD COLUMN legacy_handoff_unconfirmed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.outreach_draft ADD COLUMN contact_reply_stop_id UUID;
CREATE INDEX outreach_draft_workspace_id_contact_ref_idx ON public.outreach_draft (workspace_id, contact_ref);

-- The migration owner also runs under FORCE RLS. Read and backfill each tenant
-- using the existing workspace context, including historical grants since rebound.
DO $$
DECLARE
    wid uuid;
BEGIN
    FOR wid IN SELECT id FROM public.workspace LOOP
        PERFORM pg_catalog.set_config('app.current_workspace_id', wid::text, true);
        WITH unmatched_authorizations AS (
            SELECT a.id, a.scope
            FROM public.campaign_execution_authorization a
            LEFT JOIN public.outreach_send s
              ON s.workspace_id = wid AND s.authorization_id = a.id
            WHERE a.workspace_id = wid
              AND a.uses > 0
              AND a.scope->>'schemaVersion' = 'campaign-authz/v2'
            GROUP BY a.id
            HAVING a.uses > count(DISTINCT s.authorization_use)
        ), unmatched_batches AS (
            SELECT action.value->>'batchId' AS batch_id
            FROM unmatched_authorizations a
            CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(a.scope->'actions') = 'array'
                  THEN a.scope->'actions'
                  ELSE '[]'::jsonb
                END
            ) AS action(value)
            WHERE action.value->>'type' = 'outreach.email.send'
        )
        UPDATE public.outreach_batch b
        SET legacy_handoff_unconfirmed = true
        FROM unmatched_batches u
        WHERE b.workspace_id = wid AND b.id::text = u.batch_id;

        -- Legacy drafts and replies both used database-default timestamps.
        -- New replies mark existing in-flight drafts in their own transaction.
        WITH stopped_drafts AS (
            SELECT DISTINCT ON (d.id) d.id, r.id AS reply_id
            FROM public.outreach_draft d
            JOIN public.outreach_batch b ON b.id = d.batch_id AND b.workspace_id = wid
            JOIN public.outreach_reply r ON r.workspace_id = wid AND r.contact_ref = d.contact_ref
              AND r.created_at >= d.created_at
              AND (r.kind IN ('UNSUBSCRIBE', 'COMPLAINT')
                OR (r.kind = 'REPLY' AND r.classification <> 'OUT_OF_OFFICE'))
            WHERE d.workspace_id = wid
              AND b.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'QUEUED')
              AND d.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'FAILED')
            ORDER BY d.id, r.created_at, r.id
        )
        UPDATE public.outreach_draft d
        SET contact_reply_stop_id = s.reply_id
        FROM stopped_drafts s
        WHERE d.workspace_id = wid AND d.id = s.id;
    END LOOP;
END $$;

COMMIT;
