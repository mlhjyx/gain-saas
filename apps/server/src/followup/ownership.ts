import type { Prisma } from '@prisma/client';

// Existing follow-up summaries also include colleagues' active assignments.
// Never turn a suspended assignment into an unassigned record.
export function availableEngagementWhere(workspaceId: string, admin: boolean): Prisma.FollowupEngagementWhereInput {
  if (admin) return { workspaceId };
  return {
    workspaceId,
    OR: [
      { ownerMembershipId: null },
      { ownerMembership: { is: { status: 'active', user: { status: 'active' } } } },
    ],
  };
}

// Caller holds the workspace membership lock. Hold the account as well so a
// platform suspension cannot commit between the ownership check and the write.
export async function lockActiveOwner(tx: Prisma.TransactionClient, workspaceId: string, id: string, purpose: 'current' | 'recipient') {
  const [owner] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM public.membership m JOIN public.users u ON u.id = m.user_id
    WHERE m.workspace_id = ${workspaceId}::uuid AND m.id = ${id}::uuid
      AND m.status = 'active' AND u.status = 'active'
      AND (${purpose === 'current'} OR public.app_can_login_workspace(m.user_id, m.workspace_id))
    FOR SHARE OF m, u`;
  return !!owner;
}
