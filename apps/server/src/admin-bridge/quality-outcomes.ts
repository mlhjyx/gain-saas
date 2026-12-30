import { OUTREACH_SANDBOX_MAILBOX } from '../outreach/outreach-smtp.transport.js';
import type { PrismaService } from '../shared/prisma.service.js';

export interface OutcomeRun {
  taskId: string;
  taskRunId: string;
  engineRunId: string;
  planId: string;
}

interface OutcomeCounts {
  deliveryRecords: number;
  deliveredBuyers: number | null;
  smtpAccepted: number | null;
  smtpHardRejected: number | null;
  attributedHardBounces: number | null;
  observedHumanReplies: number | null;
}

// These are observed counts for the selected run through the time of read.
export async function qualityOutcomes(db: PrismaService, workspaceId: string, run: OutcomeRun) {
  const [counts] = await db.withWorkspace(workspaceId, (tx) => tx.$queryRaw<OutcomeCounts[]>`
    WITH deliveries AS MATERIALIZED (
      SELECT d.workspace_id, d.id, g.id AS engagement_id, g.buyer_company_id
      FROM public.task_run r
      JOIN public.acquisition_task t ON t.workspace_id=r.workspace_id AND t.id=r.task_id
      JOIN public.followup_delivery d ON d.workspace_id=r.workspace_id
        AND split_part(lower(d.candidate_batch_ref), ':', 2)=r.engine_run_id::text
        AND lower(d.candidate_batch_ref) ~ '^qualify:[0-9a-f-]{36}:[0-9]+$'
      JOIN public.followup_engagement g ON g.workspace_id=d.workspace_id AND g.id=d.engagement_id
        AND g.product_line_id=d.icp_id
      JOIN public.qualified_lead l ON l.workspace_id=d.workspace_id AND l.id=d.qualified_lead_id
        AND l.event_id=d.qualification_event_id AND lower(l.lead_id)=d.lead_id::text
        AND lower(l.snapshot#>>'{company_ref,canonical_company_id}')=g.buyer_company_id::text
        AND l.snapshot->>'snapshot_version'=d.snapshot_version::text
        AND lower(l.snapshot->>'workspace_id')=d.workspace_id::text
        AND lower(l.snapshot->>'lead_id')=d.lead_id::text
        AND lower(l.snapshot->>'icp_id')=d.icp_id::text AND l.snapshot->>'candidate_batch_ref'=d.candidate_batch_ref
        AND l.snapshot->>'redacted' IS DISTINCT FROM 'true'
        AND l.snapshot->>'suppression_state' IS DISTINCT FROM 'suppressed'
        AND l.snapshot->>'snapshot_version' IN ('1','2')
        AND (l.icp_id IS NULL OR lower(l.icp_id)=d.icp_id::text)
        AND (NOT l.snapshot ? 'discovery_source_ref' OR (
          l.snapshot#>>'{discovery_source_ref,run_id}'=r.engine_run_id::text
          AND d.discovery_source_refs=jsonb_build_array(l.snapshot->'discovery_source_ref')))
      LEFT JOIN public.followup_workspace_class c ON c.workspace_id=r.workspace_id
      WHERE r.workspace_id=${workspaceId}::uuid AND r.id=${run.taskRunId}::uuid
        AND r.task_id=${run.taskId}::uuid AND r.plan_id=${run.planId}::uuid
        AND r.engine_run_id=${run.engineRunId}::uuid AND r.dispatch_state IN ('CONFIRMED','LATE_ACCEPTED')
        AND r.dispatch_error IS DISTINCT FROM 'BINDING_CONFLICT'
        AND NOT EXISTS (
          SELECT 1 FROM public.task_run other WHERE other.workspace_id=r.workspace_id
            AND other.engine_run_id=r.engine_run_id AND other.id<>r.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.audit_log a WHERE a.workspace_id=r.workspace_id AND a.realm='service'
            AND a.actor_id='saas-discovery-reconciler' AND a.action='discovery.dispatch.late_rejected'
            AND a.target=r.id::text
        )
        AND c.class IS DISTINCT FROM 'test' AND c.class IS DISTINCT FROM 'demo'
    ), sends AS MATERIALIZED (
      SELECT s.workspace_id, s.id, d.id AS delivery_id, d.engagement_id, d.buyer_company_id,
             h.id AS thread_id, m.id AS message_id, m.mailbox_scope, m.message_key, draft.contact_ref,
             s.sent_at, s.created_at, s.status, s.delivery_state, s.smtp_status_code, s.bounce_type
      FROM deliveries d
      JOIN public.followup_touch touch ON touch.workspace_id=d.workspace_id AND touch.delivery_id=d.id
        AND touch.engagement_id=d.engagement_id AND touch.channel='email'
      JOIN public.followup_thread h ON h.workspace_id=touch.workspace_id AND h.touch_id=touch.id
        AND h.engagement_id=touch.engagement_id
      JOIN public.followup_message m ON m.workspace_id=h.workspace_id AND m.thread_id=h.id
        AND m.mailbox_scope=h.mailbox_scope AND m.direction='outbound' AND m.erased_at IS NULL
      JOIN public.outreach_send s ON s.workspace_id=m.workspace_id AND s.id=m.send_id AND s.draft_id=touch.draft_id
      JOIN public.outreach_draft draft ON draft.workspace_id=s.workspace_id AND draft.id=s.draft_id
        AND draft.batch_id=s.batch_id
      JOIN public.outreach_batch b ON b.workspace_id=s.workspace_id AND b.id=s.batch_id
        AND b.purpose='ORDINARY' AND NOT b.legacy_handoff_unconfirmed
      JOIN public.followup_workspace_class c ON c.workspace_id=s.workspace_id AND c.class='live'
      WHERE s.mailbox_address<>${OUTREACH_SANDBOX_MAILBOX}
        AND EXISTS (
          SELECT 1 FROM public.followup_source_stamp stamp
          WHERE stamp.workspace_id=s.workspace_id AND stamp.origin_kind='send' AND stamp.origin_id=s.id
            AND stamp.origin_revision=2 AND stamp.workspace_class='live'
            AND stamp.source_category='system_observed'
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.followup_source_stamp stamp
          WHERE stamp.workspace_id=s.workspace_id AND stamp.origin_kind='send' AND stamp.origin_id=s.id
            AND (stamp.workspace_class IN ('test','demo') OR stamp.source_category='test_or_demo')
        )
    ), accepted AS MATERIALIZED (
      SELECT * FROM sends WHERE status='SENT' AND delivery_state='ACCEPTED' AND smtp_status_code=250
        AND sent_at IS NOT NULL AND sent_at >= created_at
        AND sent_at <= statement_timestamp() AT TIME ZONE 'UTC'
    ), feedback AS (
      SELECT s.id AS send_id, e.event_type
      FROM accepted s
      JOIN public.followup_message inbound ON inbound.workspace_id=s.workspace_id
        AND inbound.thread_id=s.thread_id AND inbound.mailbox_scope=s.mailbox_scope
        AND inbound.direction='inbound' AND inbound.erased_at IS NULL
      JOIN public.outreach_reply r ON r.workspace_id=inbound.workspace_id AND r.id=inbound.reply_id
        AND r.contact_ref=s.contact_ref AND r.received_at >= s.sent_at
      JOIN public.followup_outcome_event e ON e.workspace_id=s.workspace_id AND e.delivery_id=s.delivery_id
        AND e.engagement_id=s.engagement_id AND e.buyer_company_id=s.buyer_company_id
        AND e.origin_kind='inbound_message' AND e.origin_id=inbound.id AND e.origin_revision=1
        AND e.occurred_at=r.received_at AT TIME ZONE 'UTC'
        AND e.occurred_at <= statement_timestamp() AND e.recorded_at <= statement_timestamp()
        AND e.source_category IN ('system_observed','seller_confirmed')
        AND e.erased_at IS NULL AND e.change_kind='original' AND e.payload_digest IS NOT NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM public.followup_outcome_event correction
        WHERE correction.workspace_id=e.workspace_id AND correction.corrects_event_id=e.event_id
      )
      AND (
        -- Same original outbound reference used in the existing hard-bounce report.
        (r.kind='BOUNCE' AND r.bounce_type='HARD' AND e.event_type IN ('bounce_invalid_address','bounce_policy')
          AND inbound.reference_keys[1]=s.message_key)
        OR
        (r.kind='REPLY' AND r.classification NOT IN ('OUT_OF_OFFICE','DELETION_REQUEST')
          AND e.event_type='human_reply' AND inbound.in_reply_to_key=s.message_key
          AND EXISTS (
            SELECT 1 FROM public.followup_message_subject sender
            JOIN public.followup_message_subject recipient ON recipient.workspace_id=sender.workspace_id
              AND recipient.message_id=s.message_id AND recipient.subject_kind='address'
              AND recipient.role='recipient' AND recipient.subject_id=sender.subject_id
            WHERE sender.workspace_id=inbound.workspace_id AND sender.message_id=inbound.id
              AND sender.subject_kind='address' AND sender.role='sender'
          ))
      )
    )
    SELECT
      (SELECT count(*)::int FROM deliveries) AS "deliveryRecords",
      (SELECT NULLIF(count(DISTINCT buyer_company_id),0)::int FROM deliveries) AS "deliveredBuyers",
      (SELECT NULLIF(count(DISTINCT id),0)::int FROM accepted) AS "smtpAccepted",
      (SELECT NULLIF(count(DISTINCT id),0)::int FROM sends WHERE status='FAILED' AND delivery_state='NOT_SENT'
        AND bounce_type='HARD' AND smtp_status_code BETWEEN 500 AND 599 AND sent_at IS NULL
        AND created_at <= statement_timestamp() AT TIME ZONE 'UTC') AS "smtpHardRejected",
      NULLIF(count(DISTINCT send_id) FILTER (WHERE event_type IN ('bounce_invalid_address','bounce_policy')),0)::int
        AS "attributedHardBounces",
      NULLIF(count(DISTINCT send_id) FILTER (WHERE event_type='human_reply'),0)::int AS "observedHumanReplies"
    FROM feedback
  `);
  return { ...counts!, verifiedDelivered: null, effectiveReplies: null };
}
