import type { Prisma } from '@prisma/client';

export const FOLLOWUP_WORKSPACE_CLASSES = ['live', 'test', 'demo', 'unclassified'] as const;

export async function lockFollowupClass(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  mode: 'shared' | 'exclusive',
): Promise<void> {
  const key = `followup-class:${workspaceId.toLowerCase()}`;
  if (mode === 'shared') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
}

export async function isCurrentLiveFollowupSource(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  origin: { kind: 'qgo' | 'outcome' | 'reply' | 'send'; id: string },
): Promise<boolean> {
  const workspace = await tx.workspace.findUnique({
    where: { id: workspaceId },
    select: { status: true, followupClass: { select: { dataClass: true, version: true } } },
  });
  const current = workspace?.followupClass;
  if (workspace?.status !== 'ACTIVE' || current?.dataClass !== 'live') return false;
  const stamp = await tx.followupSourceStamp.findUnique({
    where: {
      workspaceId_originKind_originId_originRevision: {
        workspaceId,
        originKind: origin.kind,
        originId: origin.id,
        originRevision: origin.kind === 'send' ? 2 : 1,
      },
    },
  });
  return stamp?.workspaceClass === 'live' && stamp.classVersion === current.version &&
    (stamp.sourceCategory === 'seller_confirmed' || stamp.sourceCategory === 'system_observed');
}
