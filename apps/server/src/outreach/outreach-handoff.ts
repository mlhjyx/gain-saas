import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { OutreachBatchEvent, OutreachSend, Prisma } from '@prisma/client';
import { z } from 'zod';
import { requireOutreachUser } from './outreach-actor.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { hashJson } from './outreach-content.js';

export const handoffInput = z.strictObject({
  sendId: z.uuid(), mailboxAddress: z.string().trim().min(1).max(320),
  messageId: z.string().trim().min(1).max(256), action: z.enum(['request', 'confirm']),
});
export type HandoffInput = z.infer<typeof handoffInput>;

export const receiptEvent = 'SMTP_HANDOFF_RECEIPT';
export const requestedEvent = 'HANDOFF_REVIEW_REQUESTED';
export const confirmedEvent = 'HANDOFF_REVIEW_CONFIRMED';
const proofSchema = z.object({
  sendId: z.uuid(), draftId: z.uuid(), fingerprint: z.string().length(64),
  observedAt: z.iso.datetime(), statusCode: z.int(),
});
const permitSchema = z.object({
  sendId: z.uuid(), draftId: z.uuid(), approvalId: z.uuid(), authorizationId: z.uuid(),
  authorizationUse: z.int().positive(), attempt: z.int().positive(), jobId: z.uuid().optional(),
});

export function mismatch(): never {
  throw new ConflictException({ error: {
    code: 'OUTREACH_HANDOFF_MISMATCH', message: '原发送记录、审批或回执无法核实。请核对信箱和完整 Message-ID，暂不重发。',
  } });
}

export async function requireReviewer(tx: Prisma.TransactionClient, tenant: OutreachTenant) {
  const { workspaceId, userId, role } = requireOutreachUser(tenant);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'), hashtext(${workspaceId}))`;
  if (role !== 'admin' || !await tx.membership.findFirst({
    where: { workspaceId, userId, role: 'admin', status: 'active',
      workspace: { status: 'ACTIVE' }, user: { status: 'active' } }, select: { id: true },
  })) throw new ForbiddenException({ error: { code: 'ADMIN_REQUIRED', message: '当前工作空间管理员才能核对交接。' } });
}

export function receiptFingerprint(row: OutreachSend, statusCode: number, observedAt: string) {
  return hashJson([row.workspaceId, row.batchId, row.draftId, row.id, row.attempt, row.approvalId,
    row.authorizationId, row.authorizationUse, row.unsubscribeTokenId, row.createdAt.toISOString(),
    row.mailboxAddress, row.messageId, row.recipientEmail, row.subjectHash, row.bodyHash, statusCode, observedAt]);
}

// No client-supplied result or evidence. Match the sender's original permit
// and its single transport receipt, with no inference from time or inbox mail.
export function handoffEvidence(row: OutreachSend, events: OutreachBatchEvent[]) {
  const matching = events.filter(event => (event.detail as { sendId?: unknown } | null)?.sendId === row.id);
  const permits = matching.filter(event => event.type === 'SEND_PERMITTED');
  const receipts = matching.filter(event => event.type === receiptEvent);
  const permit = permitSchema.safeParse(permits[0]?.detail);
  const known = permits.length === 1 && permit.success && row.messageId && row.unsubscribeTokenId &&
    permit.data.draftId === row.draftId && permit.data.approvalId === row.approvalId &&
    permit.data.authorizationId === row.authorizationId && permit.data.authorizationUse === row.authorizationUse &&
    permit.data.attempt === row.attempt && row.deliveryState !== null;
  const proof = proofSchema.safeParse(receipts[0]?.detail);
  const verified = known && receipts.length === 1 && receipts[0]!.actor === permits[0]!.actor &&
    proof.success && proof.data.draftId === row.draftId &&
    proof.data.fingerprint === receiptFingerprint(row, proof.data.statusCode, proof.data.observedAt)
    ? proof.data : null;
  const outcome = verified?.statusCode === 250 ? 'ACCEPTED' as const
    : verified && verified.statusCode >= 400 && verified.statusCode < 500 ? 'NOT_SENT' as const : null;
  return {
    known: !!known, jobId: permit.success ? permit.data.jobId : undefined,
    requested: matching.some(event => event.type === requestedEvent),
    confirmed: matching.some(event => event.type === confirmedEvent),
    proof: outcome, receipt: verified,
  };
}

// Callers hold the affected batch locks. Settle from stored drafts after
// writeback, never from the draft snapshot that preceded a receipt or reply.
export async function settleStoppedBatches(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  batchIds: string[],
  actor: string,
  detail: { reason: 'receipt_review'; sendId: string } | { reason: 'company_reply'; replyId: string },
) {
  if (!batchIds.length) return;
  // Only a receipt can turn a previously stopped draft into a sent draft.
  const outcomes = detail.reason === 'receipt_review' ? ['SENT', 'COMPLETED'] as const : ['COMPLETED'] as const;
  for (const status of outcomes) {
    const closed = await tx.outreachBatch.updateManyAndReturn({
      where: {
        workspaceId, id: { in: batchIds }, status: 'QUEUED', legacyHandoffUnconfirmed: false,
        // Even a skipped draft can still have an outstanding SMTP attempt.
        sends: { none: { OR: [{ deliveryState: 'UNCONFIRMED' }, { status: 'FAILED', deliveryState: null }] } },
        drafts: {
          some: { status: status === 'SENT' ? 'SENT' : 'SKIPPED' },
          every: { status: { in: status === 'SENT' ? ['SENT', 'REJECTED'] : ['SENT', 'SKIPPED', 'REJECTED'] } },
        },
      },
      data: { status },
      select: { id: true },
    });
    if (closed.length) {
      await tx.outreachBatchEvent.createMany({
        data: closed.map(({ id }) => ({ workspaceId, batchId: id, actor, type: 'BATCH_' + status, detail })),
      });
    }
  }
}
