import { ConflictException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

// Guards run before the transaction. Recheck the actor after waiting for other
// membership writes and hold the rows against platform status changes until commit.
export async function lockMembershipActor(tx: Tx, workspaceId: string, userId: string, requireAdmin: boolean) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('workspace-membership'), hashtext(${workspaceId.toLowerCase()}))`;
  const [actor] = await tx.$queryRaw<Array<{ id: string; role: string; workspaceStatus: string }>>`
    SELECT m.id, m.role, w.status::text AS "workspaceStatus"
    FROM public.membership m
    JOIN public.users u ON u.id = m.user_id
    JOIN public.workspace w ON w.id = m.workspace_id
    WHERE m.workspace_id = ${workspaceId}::uuid AND m.user_id = ${userId}::uuid
      AND m.status = 'active'
    FOR SHARE OF m, u, w`;
  if (!actor) throw new NotFoundException({ error: { code: 'NOT_A_MEMBER', message: '你不属于该工作空间' } });
  if (actor.workspaceStatus !== 'ACTIVE') {
    throw new ForbiddenException({ error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' } });
  }
  const [login] = await tx.$queryRaw<Array<{ allowed: boolean }>>`
    SELECT public.app_can_login_workspace(${userId}::uuid, ${workspaceId}::uuid) AS allowed`;
  if (!login?.allowed) {
    throw new UnauthorizedException({ error: { code: 'NOT_A_MEMBER', message: '工作空间成员资格已失效' } });
  }
  if (requireAdmin && actor.role !== 'admin') {
    throw new ForbiddenException({ error: { code: 'ADMIN_REQUIRED', message: '该操作需要管理员权限' } });
  }
  return actor;
}

// Called under the membership lock. A second usable admin cannot replace
// the designated owner. Platform emergency suspension remains independent.
export async function assertNotEnterpriseOwner(tx: Tx, workspaceId: string, membershipId: string) {
  const owned = await tx.enterprise.findFirst({
    where: { workspaceId, ownerMembershipId: membershipId }, select: { id: true },
  });
  if (owned) {
    throw new ConflictException({ error: { code: 'ENTERPRISE_OWNER_PROTECTED', message: '请先完成企业管理权移交' } });
  }
}

// Exclude the target instead of counting it as available. Removing a disabled
// admin is safe when a different admin can still log in. Explicit row predicates
// also recheck status if a platform update held the row when this statement began.
export async function hasOtherAvailableAdmin(tx: Tx, workspaceId: string, membershipId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id
    FROM public.membership m
    JOIN public.users u ON u.id = m.user_id
    WHERE m.workspace_id = ${workspaceId}::uuid AND m.id <> ${membershipId}::uuid
      AND m.status = 'active' AND m.role = 'admin'
      AND u.status = 'active' AND btrim(u.password_hash) <> ''
      AND public.app_can_login_workspace(m.user_id, m.workspace_id)
    LIMIT 1 FOR SHARE OF m, u`;
  return rows.length > 0;
}
