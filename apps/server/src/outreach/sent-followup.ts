import type { Prisma } from '@prisma/client';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { lockOutreachContact } from './outreach-dispatch-lock.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';

type Tx = Prisma.TransactionClient;
type Answer = {
  workspaceId: string;
  mailboxId: string;
  threadId: string;
  sourceSendId: string | null;
  replyId: string | null;
  sentAt: Date;
};

/**
 * Caller has inserted a verified external reply while holding lockOutreachReplyStop.
 * Never infer a refusal, a marketing consent or a new inbound event from a seller's mail.
 * No reverse waits for batch locks. The sender checks again before SMTP body handoff.
 */
export async function applySentFollowup(tx: Tx, answer: Answer, crypto: PiiCryptoService) {
  const { workspaceId, mailboxId, threadId, replyId, sourceSendId, sentAt } = answer;
  if (!replyId) return;
  const reply = await tx.outreachReply.findFirst({
    where: {
      workspaceId, id: replyId, kind: 'REPLY',
      followupMessage: { mailboxId, threadId },
    },
    select: { contactRef: true, recipientEmail: true },
  });
  if (!reply) return;
  const { contactRef } = reply;
  await lockOutreachContact(tx, workspaceId, contactRef);

  // Preserve submitted text and attempt evidence. On read/replay the existing
  // cancelled-job path reconciles the draft, approval and encrypted receipt.
  const pending = await tx.outreachBatch.findMany({
    where: {
      workspaceId, purpose: 'MANUAL_REPLY', manualReplyId: replyId,
      status: 'QUEUED', sends: { none: {} },
    },
    select: { id: true, authorizationId: true },
  });
  if (pending.length) {
    const cancelled = await tx.outreachSendJob.updateManyAndReturn({
      where: { workspaceId, purpose: 'MANUAL_REPLY', batchId: { in: pending.map(b => b.id) }, state: 'PENDING' },
      data: { state: 'CANCELLED', claimToken: null, lastError: 'EXTERNAL_REPLY_SENT' },
      select: { batchId: true },
    });
    const ids = new Set(cancelled.map(job => job.batchId));
    const authIds = pending.flatMap(b => b.authorizationId && ids.has(b.id) ? [b.authorizationId] : []);
    if (authIds.length) await tx.campaignExecutionAuthorization.updateMany({
      where: { workspaceId, id: { in: authIds }, purpose: 'MANUAL_REPLY', state: 'ISSUED', uses: 0 },
      data: { state: 'REVOKED', revokedAt: new Date(), revokeReason: 'EXTERNAL_REPLY_SENT' },
    });
  }

  if (!sourceSendId || !reply.recipientEmail) return;
  const send = await tx.outreachSend.findFirst({
    where: { workspaceId, id: sourceSendId },
    select: { draftId: true },
  });
  if (!send) return;
  const origin = await tx.outreachDraft.findFirst({
    where: { workspaceId, id: send.draftId, contactRef, purpose: 'ORDINARY' },
    select: {
      batchId: true, recipientEmail: true, contactPointId: true,
      batch: { select: { campaignId: true } }, followupTouch: { select: { engagementId: true } },
    },
  });
  if (!origin) return;
  const address = (value: string, purpose: string) => crypto.decryptField(workspaceId, value, purpose).trim().toLowerCase();
  const target = address(reply.recipientEmail, OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL);
  const draftAddress = (value: string) => address(value, OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL);
  if (!target || draftAddress(origin.recipientEmail) !== target) return;

  // Backfill must not stop new work, another buyer project, or another address.
  const engagementId = origin.followupTouch?.engagementId;
  const campaignId = origin.batch.campaignId;
  const scope: Prisma.OutreachDraftWhereInput = {
    workspaceId, contactRef, purpose: 'ORDINARY', contactReplyStopId: null,
    contactPointId: origin.contactPointId,
    createdAt: { lte: sentAt }, OR: [{ approvedAt: null }, { approvedAt: { lte: sentAt } }],
    status: { in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'FAILED'] },
    batch: {
      purpose: 'ORDINARY', status: { in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'QUEUED'] },
      ...(!engagementId && campaignId ? { campaignId } : {}),
    },
    ...(engagementId ? { followupTouch: { engagementId } } :
      campaignId ? { followupTouch: null } : { batchId: origin.batchId }),
  };
  // Bound both the decryption pass and the guarded update's parameter count.
  let after: string | undefined;
  for (;;) {
    const candidates: Array<{ id: string; recipientEmail: string }> = await tx.outreachDraft.findMany({
      where: { ...scope, ...(after && { id: { gt: after } }) },
      select: { id: true, recipientEmail: true }, orderBy: { id: 'asc' }, take: 250,
    });
    const exact = candidates.filter(d => draftAddress(d.recipientEmail) === target);
    if (exact.length) {
      const stopped = await tx.outreachDraft.updateManyAndReturn({
        where: { AND: [scope, { OR: exact }] },
        data: { contactReplyStopId: replyId }, select: { id: true },
      });
      if (stopped.length) await tx.outreachSendJob.updateMany({
        where: { workspaceId, purpose: 'ORDINARY', state: 'PENDING', draftId: { in: stopped.map(d => d.id) } },
        data: { state: 'CANCELLED', claimToken: null, lastError: 'AUTO_STOPPED_CONTACT_REPLIED' },
      });
    }
    if (candidates.length < 250) break;
    after = candidates.at(-1)!.id;
  }
}

/** Saved T1 plans are audit rows; no worker writes or new inbound events. */
export async function answeredSequenceIds(tx: Tx, workspaceId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const matches = await tx.$queryRaw<{ id: string }[]>`
    SELECT plan.id FROM public.audit_log plan
    WHERE plan.workspace_id=${workspaceId}::uuid AND plan.realm='tenant'
      AND plan.id=ANY(${ids}::uuid[]) AND plan.action='outreach.t1.sequence'
      AND EXISTS (
        SELECT 1 FROM public.outreach_sent_record ext
        JOIN public.outreach_reply r ON r.workspace_id=ext.workspace_id AND r.id=ext.reply_id
        JOIN public.followup_message m ON m.workspace_id=ext.workspace_id AND m.id=ext.anchor_id
        WHERE ext.workspace_id=plan.workspace_id AND ext.kind='reply' AND r.kind='REPLY'
          AND m.erased_at IS NULL AND m.erasure_hold_at IS NULL
          AND (m.retention_until IS NULL OR m.retention_until > clock_timestamp())
          AND r.contact_ref::text=lower(plan.target)
          AND ext.recipient_key=plan.detail->>'reviewKey'
          AND ext.sent_at >= (plan.at AT TIME ZONE 'UTC')
      )`;
  return new Set(matches.map(match => match.id));
}
