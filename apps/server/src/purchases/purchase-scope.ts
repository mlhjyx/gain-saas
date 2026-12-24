import type { Prisma } from '@prisma/client';
import { lockActiveOwner } from '../followup/ownership.js';
import { canAccessPurchaseProject, isDepartedOwnerProject, PROJECT_OWNER_SELECT, type PurchaseActor } from './purchase-sources.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { conflict, forbidden, missing } from './purchase-command.js';

export type Tx = Prisma.TransactionClient;

export async function requireLegacyWriter(tx: Tx, workspaceId: string) {
  if (await tx.purchaseMode.findUnique({ where: { workspaceId } })) {
    conflict('PURCHASE_LEGACY_READ_ONLY', '原商机已切换为只读，请在采购项目中继续');
  }
}

export async function lockScope(tx: Tx, workspaceId: string) {
  // Same order as qualification, inbox ingestion and workspace purge.
  await lockFollowupProjection(tx, workspaceId);
  await lockFollowupClass(tx, workspaceId, 'shared');
  const space = await tx.workspace.findUnique({
    where: { id: workspaceId },
    select: { status: true, onboardingCompanyId: true, purchaseMode: true },
  });
  if (space?.status !== 'ACTIVE') forbidden();
  if (space.purchaseMode && space.purchaseMode.sellerCompanyId !== space.onboardingCompanyId) {
    conflict('PURCHASE_SELLER_CHANGED', '卖家已变更，请先核对原有采购项目');
  }
  return space;
}

export async function actorForWrite(tx: Tx, ctx: TenantRequestContext) {
  const { userId, workspaceId } = ctx;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'), hashtext(${workspaceId}))`;
  const member = await tx.membership.findFirst({
    where: { userId, workspaceId, status: 'active', user: { status: 'active' } },
    select: { id: true, role: true },
  });
  if (!member) forbidden();
  const session = await tx.$queryRaw<{ jti: string }[]>`
    SELECT jti FROM public.session WHERE jti=${ctx.jti} AND realm='tenant' AND subject_type='user'
      AND subject_id=${userId} AND (workspace_id=${workspaceId}::uuid OR workspace_id IS NULL)
      AND revoked_at IS NULL AND (expires_at AT TIME ZONE 'UTC') > clock_timestamp() AND ${ctx.exp} > extract(epoch FROM clock_timestamp())
      FOR SHARE`;
  if (session.length !== 1) forbidden();
  return { id: member.id, admin: member.role === 'admin' };
}

// Resolve only from a persisted project under the caller's workspace lock.
export async function intakeSeller(tx: Tx, workspaceId: string, defaultSeller: string, actor: PurchaseActor, projectId?: string) {
  if (!projectId) return defaultSeller;
  const project = await tx.purchaseProject.findFirst({
    where: { workspaceId, id: projectId }, select: { sellerCompanyId: true, ...PROJECT_OWNER_SELECT },
  });
  if (!project) missing();
  // Shared by manual intake, single chat registration and bulk chat assignment.
  if (isDepartedOwnerProject(project) || !canAccessPurchaseProject(actor, project)) forbidden();
  if (project.ownerMembershipId && !await lockActiveOwner(tx, workspaceId, project.ownerMembershipId, 'current')) forbidden();
  return project.sellerCompanyId;
}

export function requireActive(mode: string | undefined) {
  if (mode !== 'active') conflict('PURCHASE_INACTIVE', '此工作空间尚未启用采购项目或已暂停');
}
