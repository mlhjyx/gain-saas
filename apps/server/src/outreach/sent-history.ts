import type { Prisma } from '@prisma/client';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { reviewAddressKeys } from './outreach-recipient-review.store.js';
import { mailbox } from './manual-reply-headers.js';
import { headerValues, type ParsedEmail } from './outreach-email-ingest.js';
import type { FollowupImapSource } from '../followup/mail-links.service.js';

export const liveSent = {
  anchor: { erasedAt: null, erasureHoldAt: null },
} satisfies Prisma.OutreachSentRecordWhereInput;

export function visibleSent() {
  return {
    ...liveSent,
    AND: [{ anchor: { OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] } }],
  } satisfies Prisma.OutreachSentRecordWhereInput;
}

export function threadHistory() {
  return {
    where: visibleSent(),
    orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
    take: 20,
    select: { id: true, kind: true, sentAt: true, anchorId: true },
  } satisfies Prisma.FollowupThread$sentRecordsArgs;
}

// An external message can be the only parent in the customer's next reply.
// Reuse the original, still-live local anchor. Never synthesize a campaign send.
export async function externalParent(
  tx: Prisma.TransactionClient, workspaceId: string, source: FollowupImapSource, email: ParsedEmail,
  crypto: PiiCryptoService,
) {
  const from = headerValues(email.headers, 'from');
  const sender = from.length === 1 ? mailbox(from[0]!) : null;
  if (!source.mailboxId || !sender || !email.inReplyTo || headerValues(email.headers, 'in-reply-to').length !== 1) return;
  const ids = computeAllPiiBlindIndexes(crypto.requireKeyring(), workspaceId, 'outbound:' + email.inReplyTo, 'followup.message_id');
  const records = await tx.outreachSentRecord.findMany({
    where: { ...visibleSent(), workspaceId, mailboxId: source.mailboxId, messageKey: { in: ids },
      recipientKey: { in: reviewAddressKeys(crypto, workspaceId, sender) } },
    select: {
      threadId: true, sourceSendId: true,
      anchor: { select: { id: true, threadId: true, mailboxId: true, direction: true, messageKey: true, arrivedAt: true,
        subjects: { where: { workspaceId, subjectKind: 'address', role: 'sender' }, select: { subjectId: true } },
        thread: { select: { id: true, claimState: true, engagementId: true, touchId: true, mailboxId: true, mailboxScope: true,
          attribution: { select: { senderAddressKey: true, originKind: true, isSharedSender: true } } } },
      } },
    }, take: 2,
  });
  const row = records[0];
  if (records.length !== 1 || !row || row.anchor.mailboxId !== source.mailboxId || row.threadId !== row.anchor.threadId) return;
  if (row.sourceSendId && (row.anchor.thread?.claimState === 'linked' || row.anchor.thread?.claimState === 'legacy_matched')) {
    const send = await tx.outreachSend.findFirst({
      where: { workspaceId, id: row.sourceSendId, mailboxAddress: { equals: source.accountAddress, mode: 'insensitive' },
        followupMessage: { threadId: row.threadId, mailboxId: source.mailboxId, erasedAt: null, erasureHoldAt: null },
        OR: [{ deliveryState: 'ACCEPTED' }, { status: 'SENT', deliveryState: null }] },
      select: { id: true, batchId: true, draftId: true, messageId: true, mailboxAddress: true, recipientEmail: true },
    });
    if (send) return { send };
  }
  if (row.anchor.direction === 'inbound' && row.anchor.thread?.claimState === 'pending') return { inbound: row.anchor };
}
