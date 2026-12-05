import { lockFollowupClass } from '../shared/followup-classification.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { followupUuid, lockFollowupProjection } from './delivery-projection.js';
import { appendFollowupOutcome, linkOutcomeTouch, outcomeTouch, type OutcomeWire } from './followup-outcome.service.js';
import { requireServiceActor, recordServiceAudit, type FollowupServiceActor } from './service-principals.service.js';

type Dispatcher = FollowupServiceActor<'outcome_dispatch'>;

const retryableOutcomeErrors = ['FOLLOWUP_ENGINE_UNAVAILABLE', 'PARENT_PENDING', 'FOLLOWUP_ATTEMPTS_EXHAUSTED'];
const retryableHttpError = /^FOLLOWUP_ENGINE_HTTP_(429|5[0-9]{2})$/;

export function isRetryableOutcomeError(code: string | null): boolean {
  return code !== null && (retryableOutcomeErrors.includes(code) || retryableHttpError.test(code));
}

const oldIntentKind = new Map<string, OutcomeWire['eventType']>([
  ['out_of_office', 'out_of_office'], ['human_reply', 'human_reply'], ['positive_reply', 'human_reply'],
  ['bounce_invalid_address', 'bounce_invalid_address'], ['bounce_temporary', 'bounce_temporary'],
  ['unsubscribed', 'unsubscribed'], ['complaint', 'complaint'],
]);

/** Only A2 service intents are eligible. The A2 service never called v1. */
export async function adoptOutcomeIntents(prisma: PrismaService, actor: Dispatcher, from: Date, to: Date) {
  const { workspaceId } = actor;
  let lastId: string | undefined;
  const result = { adopted: 0, held: 0, skipped: 0 };
  for (;;) {
    const page = await prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await lockFollowupClass(tx, workspaceId, 'shared');
      await requireServiceActor(tx, actor, 'outcome_dispatch');
      const rows = await tx.auditLog.findMany({
        where: { workspaceId, realm: 'service', action: 'outcome_pending', at: { gte: from, lt: to },
          ...(lastId ? { id: { gt: lastId } } : {}) },
        orderBy: { id: 'asc' }, take: 25,
      });
      for (const audit of rows) {
        const detail = audit.detail as Record<string, unknown> | null;
        const replyId = followupUuid(detail?.originId);
        const originActor = followupUuid(audit.actorId);
        const eventType = typeof detail?.factKind === 'string' ? oldIntentKind.get(detail.factKind) : undefined;
        if (!replyId || audit.target !== replyId || !originActor || !eventType || detail?.jobCode !== 'imap_ingest' ||
            detail.originKind !== 'reply' || detail.reason !== 'awaiting_outbox') {
          result.skipped++;
          continue;
        }
        const principal = await tx.followupServicePrincipal.findFirst({
          where: { workspaceId, id: originActor, jobCode: 'imap_ingest' }, select: { id: true },
        });
        const reply = await tx.outreachReply.findFirst({ where: { workspaceId, id: replyId } });
        if (!principal || !reply || reply.receivedAt.toISOString() !== detail.occurredAt) {
          result.skipped++;
          continue;
        }
        const message = await tx.followupMessage.findUnique({
          where: { workspaceId_replyId: { workspaceId, replyId } },
          include: { thread: { include: { touch: outcomeTouch } } },
        });
        if (message?.erasedAt) {
          result.skipped++;
          continue;
        }
        const link = linkOutcomeTouch(message?.thread?.touch, message?.threadId ?? undefined);
        const compliance = (eventType === 'unsubscribed' && reply.kind === 'UNSUBSCRIBE') ||
          (eventType === 'complaint' && reply.kind === 'COMPLAINT');
        const consents = compliance ? await tx.outreachConsent.findMany({
          where: { workspaceId, contactRef: reply.contactRef, status: 'OPT_OUT',
            evidence: { path: ['replyId'], equals: replyId } }, take: 2,
        }) : [];
        const consent = consents.length === 1 ? consents[0] : undefined;
        const evidence = consent ? { kind: 'consent_record' as const, id: consent.id }
          : message ? { kind: 'inbound_message' as const, id: message.id } : undefined;
        const origin = consent ? { kind: 'consent' as const, id: consent.id }
          : message ? { kind: 'inbound_message' as const, id: message.id } : { kind: 'reply' as const, id: reply.id };
        // Historical intents only retain address blind indexes. Require every
        // stored sender key to match the original recipient before using consent.
        const verifiedSender = message?.threadId && message.inReplyToKey && link.context &&
          (reply.kind === 'REPLY' || compliance) &&
          (await tx.$queryRaw<Array<{ verified: boolean }>>`
            SELECT CASE WHEN ${compliance} THEN bool_and(recipient.subject_id IS NOT NULL)
                         ELSE bool_or(recipient.subject_id IS NOT NULL) END AS verified
              FROM public.followup_message_subject sender
              JOIN public.followup_message outbound ON outbound.workspace_id = sender.workspace_id
                AND outbound.thread_id = ${message.threadId}::uuid AND outbound.direction = 'outbound'
                AND outbound.erased_at IS NULL AND outbound.message_key = ${message.inReplyToKey}
              LEFT JOIN public.followup_message_subject recipient ON recipient.workspace_id = sender.workspace_id
                AND recipient.message_id = outbound.id AND recipient.subject_kind = 'address'
                AND recipient.role = 'recipient' AND recipient.subject_id = sender.subject_id
              WHERE sender.workspace_id = ${workspaceId}::uuid AND sender.message_id = ${message.id}::uuid
                AND sender.subject_kind = 'address' AND sender.role = 'sender'
              GROUP BY outbound.id
          `)[0]?.verified;
        const verifiedReply = verifiedSender && reply.kind === 'REPLY' &&
          (eventType === 'human_reply' || eventType === 'out_of_office') &&
          (reply.classification === 'OUT_OF_OFFICE') === (eventType === 'out_of_office');
        const previous = consent && await tx.outreachConsent.findFirst({
          where: { workspaceId, contactRef: consent.contactRef, channel: consent.channel,
            id: { not: consent.id }, createdAt: { lte: consent.createdAt } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true, createdAt: true },
        });
        const verifiedConsent = consent && verifiedSender &&
          (!previous || (previous.status !== 'OPT_OUT' && previous.createdAt < consent.createdAt));
        // The old heuristic positive label can only become the original human
        // reply. DSN subtypes cannot be reconstructed from the stored intent.
        const eventId = await appendFollowupOutcome(tx, {
          workspaceId, origin, stamp: { kind: 'reply', id: replyId }, eventType,
          actorKind: 'service', actorRef: originActor, producerCode: compliance ? 'outreach_compliance' : 'imap_ingest',
          observed: 'system_observed', occurredAt: consent?.createdAt ?? reply.receivedAt, evidence,
          ...(consent && message ? { supportingEvidence: { kind: 'inbound_message', id: message.id } } : {}),
          link: compliance && !verifiedSender ? { context: null } : { ...link, subjectRef: link.subjectRef ?? reply.contactRef },
          ...(!verifiedReply && !verifiedConsent ? { held: 'FOLLOWUP_HISTORICAL_EVIDENCE_REVIEW' } : {}),
        });
        await tx.auditLog.update({ where: { id: audit.id }, data: { action: 'outcome_pending_imported' } });
        await recordServiceAudit(tx, actor, 'followup.outcome.intent_adopted', eventId, 'legacy_service_intent');
        result.adopted++;
        if (!verifiedReply && !verifiedConsent) result.held++;
      }
      return rows;
    });
    if (page.length < 25) return result;
    lastId = page.at(-1)!.id;
  }
}

export async function summarizeFollowupOutbox(prisma: PrismaService, workspaceId: string) {
  return prisma.withWorkspace(workspaceId, tx => tx.$queryRaw<Array<{
    state: string; source: string | null; count: number; oldestSeconds: number; meanReceiptMillis: number | null;
  }>>`
    SELECT q.state, e.source_category AS source, count(*)::int AS count,
      GREATEST(0, EXTRACT(EPOCH FROM clock_timestamp() - min(e.recorded_at)))::int AS "oldestSeconds",
      avg(EXTRACT(EPOCH FROM (q.acked_at - e.recorded_at)) * 1000)::int AS "meanReceiptMillis"
    FROM public.followup_outbox q JOIN public.followup_outcome_event e USING (workspace_id,event_id)
    WHERE q.workspace_id = ${workspaceId}::uuid GROUP BY q.state, e.source_category ORDER BY q.state, e.source_category
  `);
}

export async function redriveOutcome(prisma: PrismaService, actor: Dispatcher, eventId: string): Promise<boolean> {
  const { workspaceId } = actor;
  return prisma.withWorkspace(workspaceId, async tx => {
    await lockFollowupProjection(tx, workspaceId);
    await requireServiceActor(tx, actor, 'outcome_dispatch');
    const changed = await tx.$executeRaw`
      UPDATE public.followup_outbox q SET state = 'pending', next_attempt_at = clock_timestamp(),
        attempt_count = 0, replay_count = q.replay_count + 1, dead_at = NULL
      FROM public.followup_outcome_event e
      WHERE q.workspace_id = ${workspaceId}::uuid AND q.event_id = ${eventId}::uuid AND q.state = 'dead'
        AND e.workspace_id = q.workspace_id AND e.event_id = q.event_id AND e.erased_at IS NULL
        AND (q.last_error_code = ANY(${retryableOutcomeErrors}::text[])
          OR q.last_error_code ~ ${retryableHttpError.source}
          OR (q.last_error_code = 'FOLLOWUP_PARENT_TERMINAL'
            AND (e.corrects_event_id IS NOT NULL OR e.causal_event_id IS NOT NULL)
            AND NOT EXISTS (
              SELECT 1 FROM unnest(ARRAY[e.corrects_event_id, e.causal_event_id]) AS dependency(id)
              LEFT JOIN public.followup_outbox parent
                ON parent.workspace_id = e.workspace_id AND parent.event_id = dependency.id
              WHERE dependency.id IS NOT NULL AND parent.state IS DISTINCT FROM 'acked'
            )))
    `;
    if (changed) await recordServiceAudit(tx, actor, 'followup.outcome.redrive', eventId, 'retry_after_transient_failure');
    return Boolean(changed);
  });
}
