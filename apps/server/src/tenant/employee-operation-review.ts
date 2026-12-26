import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import {
  checkOrganizationDeadline, managementScopes, organizationId, rejectOrganization, type OrganizationActor,
} from './employee-organization-access.js';
import { employeeStatusBinding, employeeStatusFingerprint } from './employee-status.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
const job = z.enum(['admin', 'supervisor', 'sales']);
const status = z.enum(['active', 'paused']);
const text = z.string().trim().min(1).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const uuid = z.uuid().toLowerCase();
const form = z.strictObject({
  id: uuid, requestId: uuid, statusVersion: z.string().regex(/^[0-9a-f]{64}$/u),
  reason: text.max(200),
});
const command = z.discriminatedUnion('action', [
  form.extend({ action: z.literal('pause') }),
  form.extend({ action: z.literal('resume') }),
  form.extend({ action: z.literal('assign'), position: job, name: text.max(80) }),
]);
const operations = {
  pause: 'enterprise.employee.paused',
  resume: 'enterprise.employee.resumed',
  assign: 'enterprise.employee.assigned',
};
// Both writers reserve the same workspace request ID. Count all decision
// records before matching one action. Conflicts and delivery notices are
// not decisions and can legitimately share that ID.
const decisionAudit = Prisma.sql`a.action IN (
  'enterprise.employee.created','enterprise.employee.cancelled','enterprise.employee.resent',
  'enterprise.employee.paused','enterprise.employee.resumed','enterprise.employee.assigned',
  'enterprise.organization.createDepartment','enterprise.organization.disableDepartment',
  'enterprise.organization.transfer','enterprise.organization.grantScope','enterprise.organization.revokeScope'
)`;
const transition = z.strictObject({
  from: status, to: status, revokedSessions: z.number().int().nonnegative(),
});
type Input = z.infer<typeof command>;
type Target = {
  id: string; userId: string; name: string | null; email: string; role: string; position: z.infer<typeof job>;
  status: z.infer<typeof status>; handover: string | null; pauseId: string | null;
  transferId: string | null; departmentId: string | null; changedAt: Date | null;
  recordedAt: Date | null; revision: string | null; checkedAt: Date;
  pauseBinding: string | null;
};

// One audit record can corroborate this operation. A count of sessions that
// happen to be closed today cannot reconstruct how many this request revoked.
async function readTransition(
  tx: Tx, who: TenantRequestContext, actorId: string, cmd: Input,
) {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT a.detail->>'from' AS "from",a.detail->>'to' AS "to",
      a.detail->'revokedSessions' AS "revokedSessions",
      a.action=${operations[cmd.action]} AND a.actor_id=${who.userId} AND a.target=${cmd.id}
        AND a.detail->>'actorMembershipId'=${actorId} AND a.detail->'reason'=to_jsonb(${cmd.reason}::text)
        AND ${cmd.action === 'assign'
          ? Prisma.sql`a.detail->>'position'=${cmd.position}`
          : Prisma.sql`a.detail->>'position' IN ('admin','supervisor','sales')
            AND a.detail->'position'=a.detail->'previousPosition'`} AS matches
    FROM public.audit_log a
    WHERE a.realm='tenant' AND a.workspace_id=${who.workspaceId}::uuid
      AND a.detail->>'requestId'=${cmd.requestId}
      AND ${decisionAudit}
    LIMIT 2`;
  if (rows.length !== 1) return null;
  const parsed = transition.extend({ matches: z.literal(true) }).safeParse(rows[0]);
  if (!parsed.success) return null;
  const { from, to, revokedSessions } = parsed.data;
  const valid = cmd.action === 'assign' ? from === to :
    cmd.action === 'pause' ? from === 'active' && to === 'paused' : from === 'paused' && to === 'active';
  return valid ? { from, to, revokedSessions } : null;
}

// Only the currently bound transfer is visible to the application. Its
// protected decision fingerprint is not readable. Do not replay a mutation
// or infer the order of two decisions from their transaction timestamps.
async function latestTransfer(tx: Tx, workspaceId: string, row: Pick<Target, 'id' | 'transferId' | 'departmentId' | 'position'>) {
  if (!row.transferId) return null;
  const audit = await tx.$queryRaw<unknown[]>`
    SELECT a.detail->>'previousPosition' AS "previousPosition",
      a.detail->>'previousDepartmentId' AS "previousDepartmentId",
      a.action='enterprise.organization.transfer' AND a.target=${row.id}
        AND a.detail->>'position'=${row.position} AND a.detail->>'membershipId'=${row.id}
        AND (a.detail->>'departmentId') IS NOT DISTINCT FROM ${row.departmentId}::text
        AND EXISTS (
          SELECT FROM public.membership m WHERE m.workspace_id=a.workspace_id
            AND m.user_id::text=a.actor_id AND m.id::text=a.detail->>'actorMembershipId'
        ) AS matches
    FROM public.audit_log a
    WHERE a.realm='tenant' AND a.workspace_id=${workspaceId}::uuid
      AND a.detail->>'requestId'=${row.transferId} AND ${decisionAudit}
    LIMIT 2`;
  const result = z.strictObject({
    previousPosition: job, previousDepartmentId: organizationId.nullable(), matches: z.literal(true),
  }).safeParse(audit[0]);
  if (audit.length !== 1 || !result.success) return 'unverified' as const;
  const moved = result.data.previousDepartmentId !== row.departmentId;
  const changed = result.data.previousPosition !== row.position;
  if (changed) return moved ? 'both' as const : 'position' as const;
  return moved ? 'department' as const : 'unverified' as const;
}

function pauseEvidence(row: Target, cmd: Input, hashes: IdempotencyService, workspaceId: string) {
  if (row.status === 'active') return row.pauseId ? 'unverified' as const : 'none' as const;
  if (!row.pauseId || !row.pauseBinding ||
      row.pauseBinding !== employeeStatusBinding(hashes, workspaceId, row)) return 'unverified' as const;
  return row.pauseId === cmd.requestId ? 'original' as const : 'other' as const;
}

// Run under the current organization and session locks. Only a matching
// employee operation can authorize further checks of its audit evidence.
async function readTarget(
  tx: Tx, who: TenantRequestContext, actor: OrganizationActor, hashes: IdempotencyService, cmd: Input,
) {
  const { workspaceId, userId } = who;
  const owner = actor.id === actor.ownerId;
  if (cmd.id === actor.id || cmd.id === actor.ownerId || (!owner && cmd.action === 'assign'))
    rejectOrganization('EMPLOYEE_MANAGEMENT_DENIED');
  const fingerprint = employeeStatusFingerprint(hashes, workspaceId, userId, cmd);
  const [row] = await tx.$queryRaw<Target[]>`
    SELECT m.id,m.user_id AS "userId",m.employee_name AS name,u.email,m.role,m.position,m.status,
      m.pause_request_id AS "pauseId",h.reference AS handover,m.personal_authority_after AS "changedAt",
      om.request_id AS "transferId",om.department_id AS "departmentId",
      op.created_at AS "recordedAt",op.xmin::text AS revision,clock_timestamp() AS "checkedAt",
      p.subject_binding AS "pauseBinding"
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    CROSS JOIN LATERAL public.app_employee_handover(m.id) h
    LEFT JOIN public.employee_organization_member om ON om.workspace_id=m.workspace_id
      AND om.membership_id=m.id AND om.handover_ref IS NOT DISTINCT FROM h.reference
    LEFT JOIN public.employee_operation op ON op.workspace_id=m.workspace_id AND op.membership_id=m.id
      AND op.request_id=${cmd.requestId}::uuid AND op.actor_id=${actor.id}::uuid
      AND op.action=${cmd.action} AND op.fingerprint=${fingerprint} AND isfinite(op.created_at)
      AND NOT EXISTS (SELECT FROM public.employee_organization_decision d
        WHERE d.workspace_id=op.workspace_id AND d.request_id=op.request_id)
    LEFT JOIN public.employee_operation p ON p.workspace_id=m.workspace_id AND p.membership_id=m.id
      AND p.request_id=m.pause_request_id AND p.action='pause' AND p.handover_ref IS NOT DISTINCT FROM h.reference
      AND NOT EXISTS (SELECT FROM public.employee_organization_decision d
        WHERE d.workspace_id=p.workspace_id AND d.request_id=p.request_id)
    WHERE m.workspace_id=public.current_workspace_id() AND m.workspace_id=${workspaceId}::uuid
      AND m.id=${cmd.id}::uuid AND m.status IN ('active','paused')
      AND public.app_employee_organization_version(m.id) IS NOT NULL
      AND public.app_employee_organization_version(${actor.ownerId}::uuid) IS NOT NULL
      AND (${owner} OR EXISTS (
        SELECT FROM (${managementScopes(workspaceId, actor.id)}) s WHERE s."membershipId"=m.id
      ))
    FOR SHARE OF m,u`;
  if (!row) rejectOrganization('EMPLOYEE_MANAGEMENT_DENIED');

  return {
    checkedAt: row.checkedAt.toISOString(),
    receipt: row.recordedAt && {
      actorId: actor.id, ownerId: actor.ownerId, revision: row.revision, recordedAt: row.recordedAt.toISOString(),
      status: row.status, pause: pauseEvidence(row, cmd, hashes, workspaceId),
      authorityChangedAt: row.changedAt?.toISOString() ?? null,
      id: row.id, transferId: row.transferId, position: row.position, departmentId: row.departmentId,
    },
  };
}

type Observation = Awaited<ReturnType<typeof readTarget>>;
type AuthorizedRead = (work: (tx: Tx, actor: OrganizationActor) => Promise<Observation>) =>
  Promise<{ result: Observation; deadline: number }>;

function unresolved(checkedAt: string) {
  return { decision: 'unverified', checkedAt, inFlight: 'unverified', handover: 'unverified' } as const;
}

// Never hold the organization locks over a historical audit scan. Re-check
// the original request and today's authority in a new transaction afterwards.
export async function reviewEmployeeOperation(
  db: PrismaService, who: TenantRequestContext, hashes: IdempotencyService, input: unknown, authorized: AuthorizedRead,
) {
  const parsed = command.safeParse(input);
  if (!parsed.success) rejectOrganization('VALIDATION_ERROR');
  const cmd = parsed.data;
  const read = () => authorized((tx, actor) => readTarget(tx, who, actor, hashes, cmd));
  const first = await read();
  checkOrganizationDeadline(first.deadline);
  const prior = first.result.receipt;
  if (!prior) return unresolved(first.result.checkedAt);

  const { workspaceId } = who;
  const audit = await db.withWorkspace(workspaceId, async tx => ({
    transition: await readTransition(tx, who, prior.actorId, cmd),
    transfer: await latestTransfer(tx, workspaceId, prior),
  }), { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    .catch(() => rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE'));
  const last = await read();
  checkOrganizationDeadline(Math.min(first.deadline, last.deadline));
  const { receipt: current, checkedAt } = last.result;
  if (!current || current.actorId !== prior.actorId || current.ownerId !== prior.ownerId ||
      current.revision !== prior.revision) return unresolved(checkedAt);
  const sameTransfer = current.transferId === prior.transferId && current.departmentId === prior.departmentId &&
    current.position === prior.position;
  return {
    decision: 'recorded', checkedAt, workspaceId, membershipId: current.id, actorMembershipId: current.actorId,
    action: cmd.action, requestId: cmd.requestId, recordedAt: current.recordedAt, transition: audit.transition,
    current: {
      status: current.status, pause: current.pause, authorityChangedAt: current.authorityChangedAt,
      latestTransfer: sameTransfer ? audit.transfer : current.transferId ? 'unverified' : null,
    },
    inFlight: 'unverified', handover: 'unverified',
  } as const;
}
