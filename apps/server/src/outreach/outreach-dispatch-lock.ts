import { Prisma } from '@prisma/client';

export async function lockOutreachBatch(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  batchId: string,
): Promise<void> {
  // The in-memory unit fixtures have no SQL connection.
  await tx.$executeRaw?.(Prisma.sql`
    SELECT id FROM public.outreach_batch
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${batchId}::uuid
    FOR UPDATE
  `);
}

export async function lockOutreachContact(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  contactRef: string,
): Promise<void> {
  const key = `outreach-contact:${workspaceId.toLowerCase()}:${contactRef.toLowerCase()}`;
  await tx.$executeRaw?.(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export async function lockOutreachReplyStop(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<void> {
  // 同公司回信可停止同工作空间内另一联系人的待发任务。
  const key = `outreach-reply-stop:${workspaceId.toLowerCase()}`;
  await tx.$executeRaw?.(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}
