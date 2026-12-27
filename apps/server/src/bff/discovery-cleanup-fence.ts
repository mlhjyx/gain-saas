import type { Prisma } from '@prisma/client';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { lockFollowupClass } from '../shared/followup-classification.js';

export async function lockCleanupFence(tx: Prisma.TransactionClient, workspaceId: string) {
  await lockFollowupProjection(tx, workspaceId);
  await lockFollowupClass(tx, workspaceId, 'shared');
}

export async function cleanupBlocksDispatch(tx: Prisma.TransactionClient, workspaceId: string, since: Date) {
  return !!(await tx.workspacePurgeReceipt.count({ where: { workspaceId } })
    || await tx.deletionMirror.count({ where: { workspaceId, at: { gte: since } } })
    || await tx.workspacePurgeApproval.count({ where: { workspaceId, consumedAt: null, expiresAt: { gt: new Date() } } }));
}
