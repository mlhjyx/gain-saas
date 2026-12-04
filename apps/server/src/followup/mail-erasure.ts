import type { Prisma } from '@prisma/client';
import { PENDING_FOLLOWUP_ERASURE } from './mail-links.service.js';

async function shredMessages(tx: Prisma.TransactionClient, workspaceId: string, ids: string[], now: Date) {
  if (!ids.length) return 0;
  await tx.followupMessageSubject.deleteMany({ where: { workspaceId, messageId: { in: ids } } });
  const erased = await tx.followupMessage.updateMany({
    where: { workspaceId, id: { in: ids }, erasedAt: null },
    data: {
      threadId: null, sendId: null, replyId: null, inReplyToKey: null, referenceKeys: [],
      encryptedPendingContent: null, erasedAt: now, erasureHoldAt: null,
    },
  });
  // Keep an opaque delivery receipt so a late replay cannot rehydrate erased content.
  await tx.followupThread.deleteMany({
    where: { workspaceId, claimState: { in: ['pending', 'legacy_matched'] }, messages: { none: {} } },
  });
  return erased.count;
}

export async function eraseFollowupMail(
  tx: Prisma.TransactionClient, workspaceId: string,
  input: { buyerCompanyId: string | null; contactIds: string[]; draftIds: string[]; contactPointIds: string[] },
) {
  const { buyerCompanyId, contactIds, draftIds, contactPointIds } = input;
  const now = new Date();
  const touches = await tx.followupTouch.findMany({
    where: {
      workspaceId, OR: [
        { contactId: { in: contactIds } }, { contactPointId: { in: contactPointIds } },
        { draftId: { in: draftIds } },
        ...(buyerCompanyId ? [{ delivery: { engagement: { buyerCompanyId } } }] : []),
      ],
    },
    select: { id: true, draftId: true, contactId: true, threads: { select: { id: true } } },
  });
  const touchIds = touches.map(touch => touch.id);
  const threadIds = touches.flatMap(touch => touch.threads.map(thread => thread.id));
  const subject: Prisma.FollowupMessageSubjectWhereInput[] = [
    { subjectKind: 'contact', subjectId: { in: contactIds } },
    { subjectKind: 'contact_point', subjectId: { in: contactPointIds } },
    ...(buyerCompanyId ? [{ subjectKind: 'buyer_company', subjectId: buyerCompanyId }] : []),
  ];

  // Outbound recipient aliases are attributable to the erased touch. Sender-box, CC and
  // referral addresses from inbound messages are not evidence that those people were erased.
  const outbound = await tx.followupMessage.findMany({
    where: { workspaceId, direction: 'outbound', threadId: { in: threadIds }, erasedAt: null },
    select: {
      thread: { select: { touch: { select: { contactId: true } } } },
      subjects: { where: { subjectKind: 'address', role: 'recipient' }, select: { subjectId: true } },
    },
  });
  const aliasKeys = [...new Set(outbound.flatMap(row => row.subjects.map(item => item.subjectId)))];
  const knownContacts = new Set(outbound.filter(row => row.subjects.length > 0).map(row => row.thread?.touch?.contactId));
  if (aliasKeys.length) subject.push({ subjectKind: 'address', subjectId: { in: aliasKeys } });
  const targets = await tx.followupMessage.findMany({
    where: { workspaceId, erasedAt: null, OR: [
      { threadId: { in: threadIds } }, { subjects: { some: { workspaceId, OR: subject } } },
    ] },
    select: { id: true, replyId: true },
  });
  const erased = await shredMessages(tx, workspaceId, targets.map(row => row.id), now);
  const removedTouches = await tx.followupTouch.deleteMany({ where: { workspaceId, id: { in: touchIds } } });
  const uncertain = Boolean(buyerCompanyId) || contactIds.some(contact => !knownContacts.has(contact));
  const held = uncertain ? await tx.followupMessage.updateMany({
    where: { workspaceId, erasedAt: null, encryptedPendingContent: { not: null } },
    data: { erasureHoldAt: now },
  }) : null;
  return {
    draftIds: [...new Set(touches.map(touch => touch.draftId))],
    replyIds: targets.flatMap(row => row.replyId ? [row.replyId] : []),
    deleted: erased + removedTouches.count,
    pendingReview: Boolean(held?.count),
  };
}

export async function expireFollowupInbox(tx: Prisma.TransactionClient, workspaceId: string, now: Date) {
  const expired = await tx.followupMessage.findMany({
    where: { workspaceId, retentionUntil: { lte: now }, encryptedPendingContent: { not: null } },
    take: 250, orderBy: [{ retentionUntil: 'asc' }, { id: 'asc' }], select: { id: true },
  });
  await shredMessages(tx, workspaceId, expired.map(row => row.id), now);
  const unresolved = await tx.followupMessage.findFirst({
    where: { workspaceId, erasureHoldAt: { not: null }, encryptedPendingContent: { not: null } },
    select: { id: true },
  });
  if (!unresolved) await tx.deletionMirror.updateMany({
    where: { workspaceId, status: PENDING_FOLLOWUP_ERASURE }, data: { status: 'COMPLETED' },
  });
}
