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
