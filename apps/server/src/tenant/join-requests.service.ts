import { Prisma } from '@prisma/client';

// Historical notification types and the authorized workspace purge remain.
export const JOIN_NOTIFICATION = 'WorkspaceJoinRequestSubmitted';
export const JOIN_QUEUE_FULL_NOTIFICATION = 'WorkspaceJoinQueueFull';
type Tx = Prisma.TransactionClient;

async function lockQueue(tx: Tx, workspaceId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('workspace-join-requests'), hashtext(${workspaceId.toLowerCase()}))`;
}

// Only new registration accounts can own a pending request. Hold the user row
// through the cross-workspace check so concurrent membership FK inserts serialize.
async function closePending(tx: Tx, workspaceId: string, status: 'REJECTED' | 'EXPIRED', filter: Prisma.WorkspaceJoinRequestWhereInput) {
  const rows = await tx.workspaceJoinRequest.updateManyAndReturn({
    where: { ...filter, workspaceId, status: 'PENDING' }, data: { status },
    select: { id: true, applicantId: true },
  });
  const ids = rows.flatMap(row => row.applicantId ? [row.applicantId] : []);
  if (ids.length) {
    const applicants = Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`));
    await tx.$queryRaw`SELECT id FROM public.users WHERE id IN (${applicants}) ORDER BY id FOR UPDATE`;
    await tx.$executeRaw`DELETE FROM public.users WHERE id IN (${applicants})
      AND public.app_join_applicant_can_delete(id)`;
    // ON DELETE SET NULL covers deleted users. Detach retained accounts after the
    // deletion guard has checked their request, so closed requests leave login.
    await tx.workspaceJoinRequest.updateMany({
      where: { workspaceId, status, applicantId: { in: ids } }, data: { applicantId: null },
    });
  }
  return rows;
}

export async function purgeJoinRequests(tx: Tx, workspaceId: string) {
  await lockQueue(tx, workspaceId);
  await closePending(tx, workspaceId, 'REJECTED', {});
  return tx.workspaceJoinRequest.deleteMany({ where: { workspaceId } });
}
