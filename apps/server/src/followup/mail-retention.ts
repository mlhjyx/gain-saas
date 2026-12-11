import type { Prisma } from '@prisma/client';

async function shredMessages(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  ids: string[],
  now: Date,
) {
  if (!ids.length) return 0;
  await tx.followupMessageSubject.deleteMany({
    where: { workspaceId, messageId: { in: ids } },
  });
  const erased = await tx.followupMessage.updateMany({
    where: { workspaceId, id: { in: ids }, erasedAt: null },
    data: {
      threadId: null,
      sendId: null,
      replyId: null,
      inReplyToKey: null,
      referenceKeys: [],
      encryptedPendingContent: null,
      erasedAt: now,
      erasureHoldAt: null,
    },
  });
  // Keep an opaque delivery receipt so a late replay cannot rehydrate expired content.
  await tx.followupThread.deleteMany({
    where: {
      workspaceId,
      claimState: { in: ['pending', 'legacy_matched'] },
      messages: { none: {} },
    },
  });
  return erased.count;
}

/** 清理已超过 7 天保留期的未归属收件箱摘录（TTL 到期后粉碎待认领内容）。 */
export async function expireFollowupInbox(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  now: Date,
): Promise<number> {
  const expired = await tx.followupMessage.findMany({
    where: { workspaceId, retentionUntil: { lte: now }, encryptedPendingContent: { not: null } },
    take: 250,
    orderBy: [{ retentionUntil: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  return shredMessages(
    tx,
    workspaceId,
    expired.map((row) => row.id),
    now,
  );
}
