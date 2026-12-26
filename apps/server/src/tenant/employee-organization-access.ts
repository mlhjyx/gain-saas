import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { UUID } from '../bff/discovery-dispatch-state.js';
import { employeeOrganizationSchemaReady } from '../shared/prisma.service.js';
import { operatingAuthority } from './employee-task-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
export const organizationId = z.string().regex(UUID).lowercase();
const status = {
  VALIDATION_ERROR: 400,
  AUTH_REQUIRED: 401,
  COMPANY_ACCESS_PENDING: 403,
  EMPLOYEE_MANAGEMENT_DENIED: 403,
  ORGANIZATION_CHANGED: 409,
  REQUEST_CONFLICT: 409,
  LAST_ADMIN: 409,
  DEPARTMENT_NOT_EMPTY: 409,
  DEPARTMENT_EXISTS: 409,
  EMPLOYEE_ORGANIZATION_UNAVAILABLE: 503,
} as const;

export class OrganizationError extends HttpException {
  constructor(readonly reason: keyof typeof status) {
    super({ error: { code: reason } }, status[reason]);
  }
}
export function rejectOrganization(reason: keyof typeof status): never {
  throw new OrganizationError(reason);
}

export function checkOrganizationDeadline(deadline: number) {
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) rejectOrganization('AUTH_REQUIRED');
}

export function organizationDeadline(who: TenantRequestContext) {
  const { exp, initialExp = exp } = who;
  if (
    !organizationId.safeParse(who.workspaceId).success ||
    !organizationId.safeParse(who.userId).success ||
    !who.jti || !Number.isSafeInteger(exp) || !Number.isSafeInteger(initialExp)
  ) rejectOrganization('AUTH_REQUIRED');
  const deadline = Math.min(exp, initialExp) * 1000;
  checkOrganizationDeadline(deadline);
  return deadline;
}

export type OrganizationActor = { id: string; ownerId: string; deadline: number };

// Use the existing approval -> workspace -> member -> session order. Writes
// take the exclusive workspace lock before the first read. The controlled
// write function locks the parties and session again before applying a change.
export async function organizationActor(
  tx: Tx, who: TenantRequestContext, deadline: number, write: boolean,
): Promise<OrganizationActor> {
  const { workspaceId, userId } = who;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
  if (write) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(${workspaceId}))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'),hashtext(${workspaceId}))`;
  }
  checkOrganizationDeadline(deadline);
  if (!(await employeeOrganizationSchemaReady(tx))) rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE');
  const [actor] = await tx.$queryRaw<Array<{ id: string; ownerId: string }>>`
    SELECT m.id,a.owner_id AS "ownerId"
    FROM (${operatingAuthority(workspaceId)}) a
    JOIN public.workspace w ON w.id=a.workspace_id
    JOIN public.membership m ON m.workspace_id=w.id AND m.user_id=${userId}::uuid
    JOIN public.users u ON u.id=m.user_id
    JOIN public.membership o ON o.workspace_id=w.id AND o.id=a.owner_id
    JOIN public.users ou ON ou.id=o.user_id
    WHERE w.status='ACTIVE' AND w.onboarding_completed_at IS NOT NULL AND w.onboarding_company_id IS NOT NULL
      AND m.status='active' AND m.role='admin' AND u.status='active' AND btrim(u.password_hash)<>''
      AND o.status='active' AND o.role='admin' AND ou.status='active' AND btrim(ou.password_hash)<>''
      AND public.app_can_login_workspace(m.user_id,w.id) AND (m.id=a.owner_id OR m.position='admin')
      AND public.app_employee_organization_version(m.id) IS NOT NULL
      ${write ? Prisma.empty : Prisma.sql`FOR SHARE OF m,u,w,o,ou`}`;
  if (!actor || who.position !== (actor.id === actor.ownerId ? 'owner' : 'admin'))
    rejectOrganization('COMPANY_ACCESS_PENDING');
  const [session] = await tx.$queryRaw<Array<{ expiresAt: Date }>>`
    SELECT s.expires_at AT TIME ZONE 'UTC' AS "expiresAt"
    FROM public.session s
    JOIN public.membership m ON m.workspace_id=s.workspace_id AND m.id=${actor.id}::uuid
    JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE s.workspace_id=${workspaceId}::uuid AND s.jti=${who.jti}
      AND s.realm='tenant' AND s.subject_type='user' AND s.subject_id=${userId}
      AND s.revoked_at IS NULL AND isfinite(s.expires_at) AND s.expires_at AT TIME ZONE 'UTC'>clock_timestamp()
      AND ${deadline}::bigint>extract(epoch FROM clock_timestamp())*1000
      AND (m.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>m.personal_authority_after)
      AND (u.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>u.personal_authority_after)
      AND (w.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>w.personal_authority_after)
      ${write ? Prisma.empty : Prisma.sql`FOR SHARE OF s`}`;
  if (!session) rejectOrganization('AUTH_REQUIRED');
  const expires = Math.min(deadline, session.expiresAt.getTime());
  checkOrganizationDeadline(expires);
  return { ...actor, deadline: expires };
}

// A grant belongs to a specific owner, administrator and employee. Pausing
// the employee preserves this relation so the same administrator can resume
// them. A paused administrator cannot use any of their former grants.
export function managementScopes(workspaceId: string, managerMembershipId: string | null) {
  return Prisma.sql`
    SELECT g.manager_id AS "managerMembershipId",g.membership_id AS "membershipId"
    FROM (${operatingAuthority(workspaceId)}) a
    JOIN public.employee_management_scope g ON g.workspace_id=a.workspace_id AND g.owner_id=a.owner_id
    JOIN public.membership manager ON manager.workspace_id=g.workspace_id AND manager.id=g.manager_id
    JOIN public.membership m ON m.workspace_id=g.workspace_id AND m.id=g.membership_id
    JOIN public.users u ON u.id=m.user_id
    WHERE g.workspace_id=${workspaceId}::uuid AND g.revoked_at IS NULL AND g.granted_at<=clock_timestamp()
      ${managerMembershipId === null ? Prisma.empty : Prisma.sql`AND g.manager_id=${managerMembershipId}::uuid`}
      AND manager.status='active' AND manager.role='admin' AND manager.position='admin'
      AND manager.id<>a.owner_id AND m.id<>a.owner_id AND m.id<>manager.id
      AND public.app_can_login_workspace(manager.user_id,g.workspace_id)
      AND public.app_employee_organization_version(manager.id) IS NOT NULL
      AND m.role='member' AND m.position IN ('sales','supervisor')
      AND public.app_employee_organization_version(m.id) IS NOT NULL
      AND ((m.status='active' AND public.app_can_login_workspace(m.user_id,g.workspace_id))
        OR (m.status='paused' AND u.status='active' AND btrim(u.password_hash)<>''
          AND EXISTS (SELECT FROM public.app_employee_handover(m.id) h WHERE h.sole)))`;
}

// Call under the approval and membership locks held by the employee directory
// or mutation. Its caller has already verified the current actor's session.
export async function managedMembershipIds(
  tx: Tx, workspaceId: string, managerMembershipId: string,
): Promise<string[]> {
  if (!organizationId.safeParse(managerMembershipId).success) return [];
  const rows = await tx.$queryRaw<Array<{ membershipId: string }>>`
    SELECT s."membershipId" FROM (${managementScopes(workspaceId, managerMembershipId)}) s`;
  return rows.map((row) => row.membershipId);
}
