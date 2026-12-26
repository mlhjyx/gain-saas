import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { IdempotencyService } from '../shared/idempotency.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { reviewEmployeeOperation } from './employee-operation-review.js';
import {
  checkOrganizationDeadline,
  managementScopes,
  organizationActor,
  organizationDeadline,
  OrganizationError,
  organizationId,
  rejectOrganization,
  type OrganizationActor,
} from './employee-organization-access.js';
import { RealtimeEventsService } from './realtime-events.service.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
type Command = { requestId: string; reason: string } & (
  | { action: 'createDepartment'; name: string }
  | { action: 'disableDepartment'; departmentId: string; version: string }
  | { action: 'transfer'; membershipId: string; position: 'sales' | 'supervisor' | 'admin';
      departmentId: string | null; version: string }
  | { action: 'grantScope' | 'revokeScope'; managerMembershipId: string; membershipId: string;
      version: string; managerVersion: string }
);

const version = z.string().regex(/^[0-9a-f]{64}$/u);
const directory = z.strictObject({
  departments: z.array(z.strictObject({ id: organizationId, name: z.string(), version })),
  members: z.array(z.strictObject({
    id: organizationId, name: z.string().nullable(), version,
    position: z.enum(['sales', 'supervisor', 'admin']),
    status: z.enum(['active', 'paused']), departmentId: organizationId.nullable(),
  })),
  scopes: z.array(z.strictObject({ managerMembershipId: organizationId, membershipId: organizationId })),
});
const decision = z.union([
  z.strictObject({ code: z.enum([
    'COMPANY_ACCESS_PENDING', 'EMPLOYEE_MANAGEMENT_DENIED', 'EMPLOYEE_CHANGED', 'LAST_ADMIN',
    'REQUEST_CONFLICT', 'DEPARTMENT_NOT_EMPTY', 'DEPARTMENT_EXISTS', 'VALIDATION_ERROR',
  ]) }),
  z.strictObject({
    id: organizationId, replayed: z.boolean(), userId: organizationId.optional(),
    sessions: z.array(z.strictObject({ jti: z.string().min(1) })).optional(),
  }),
]);

async function readDirectory(tx: Tx, workspaceId: string, actor: OrganizationActor) {
  const owner = actor.id === actor.ownerId;
  // Select names, versions and grants in the same snapshot. No employee email,
  // user ID, original appointment, business entitlement or audit detail leaves it.
  const [row] = await tx.$queryRaw<unknown[]>`
    WITH scopes AS MATERIALIZED (${managementScopes(workspaceId, owner ? null : actor.id)}),
    members AS MATERIALIZED (
      SELECT m.id,m.employee_name AS name,m.position,m.status,o.department_id AS "departmentId",
        public.app_employee_organization_version(m.id) AS version
      FROM public.membership m
      CROSS JOIN LATERAL public.app_employee_handover(m.id) h
      LEFT JOIN public.employee_organization_member o ON o.workspace_id=m.workspace_id AND o.membership_id=m.id
        AND o.handover_ref IS NOT DISTINCT FROM h.reference
      WHERE m.workspace_id=${workspaceId}::uuid AND m.id<>${actor.ownerId}::uuid
        AND m.status IN ('active','paused')
        AND ((m.role='admin' AND m.position='admin') OR (m.role='member' AND m.position IN ('sales','supervisor')))
        AND (${owner} OR EXISTS (SELECT FROM scopes s WHERE s."membershipId"=m.id))
    ), departments AS (
      SELECT d.id,d.name,public.app_employee_department_version(d.id) AS version
      FROM public.employee_department d
      WHERE d.workspace_id=${workspaceId}::uuid AND d.disabled_at IS NULL
        AND (${owner} OR EXISTS (SELECT FROM scopes))
    )
    SELECT
      COALESCE((SELECT jsonb_agg(d ORDER BY d.name,d.id) FROM departments d),'[]') AS departments,
      COALESCE((SELECT jsonb_agg(m ORDER BY m.name,m.id) FROM members m WHERE m.version IS NOT NULL),'[]') AS members,
      COALESCE((SELECT jsonb_agg(s ORDER BY s."managerMembershipId",s."membershipId") FROM scopes s),'[]') AS scopes
    WHERE public.app_employee_organization_version(${actor.ownerId}::uuid) IS NOT NULL
      AND public.app_employee_organization_version(${actor.id}::uuid) IS NOT NULL`;
  if (!row) rejectOrganization('COMPANY_ACCESS_PENDING');
  const result = directory.safeParse(row);
  if (!result.success) rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE');
  if (!owner && !result.data.members.length) rejectOrganization('EMPLOYEE_MANAGEMENT_DENIED');
  return result.data;
}

async function writeDecision(tx: Tx, who: TenantRequestContext, actor: OrganizationActor, cmd: Command) {
  if (actor.id !== actor.ownerId && (cmd.action !== 'transfer' || cmd.position === 'admin'))
    rejectOrganization('EMPLOYEE_MANAGEMENT_DENIED');
  // The controlled function checks both current appointments, the specific
  // manager grant, versions and prior receipt under the same locks on replay.
  const [row] = await tx.$queryRaw<Array<{ result: unknown }>>`
    SELECT public.app_employee_organization(
      ${who.userId}::uuid,${who.jti}::text,${cmd.requestId}::uuid,${cmd.action}::text,
      ${'membershipId' in cmd ? cmd.membershipId : null}::uuid,
      ${'managerMembershipId' in cmd ? cmd.managerMembershipId : null}::uuid,
      ${'departmentId' in cmd ? cmd.departmentId : null}::uuid,
      ${'name' in cmd ? cmd.name : null}::text,
      ${'position' in cmd ? cmd.position : null}::text,${cmd.reason}::text,
      ${'version' in cmd ? cmd.version : null}::text,
      ${'managerVersion' in cmd ? cmd.managerVersion : null}::text
    ) AS result`;
  const parsed = decision.safeParse(row?.result);
  if (!parsed.success) rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE');
  const result = parsed.data;
  if ('code' in result) rejectOrganization(result.code === 'EMPLOYEE_CHANGED' ? 'ORGANIZATION_CHANGED' : result.code);
  const target = 'membershipId' in cmd ? cmd.membershipId : cmd.action === 'disableDepartment' ? cmd.departmentId : null;
  if (target && target !== result.id) rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE');
  if (cmd.action === 'transfer' && !result.replayed && (!result.userId || !result.sessions))
    rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE');
  return result;
}

@Injectable()
export class EmployeeOrganizationService {
  constructor(
    private readonly db: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly realtime: RealtimeEventsService,
    private readonly hashes: IdempotencyService = new IdempotencyService(db),
  ) {}

  private enabled(who: TenantRequestContext) {
    if (
      this.config.EMPLOYEE_ORGANIZATION_ENABLED !== true ||
      !this.config.EMPLOYEE_ORGANIZATION_WORKSPACES?.includes(who.workspaceId) ||
      who.identityOnly !== true || who.canManageEmployees !== true || who.role !== 'admin' ||
      !who.onboardingCompleted || (who.position !== 'owner' && who.position !== 'admin')
    ) rejectOrganization('COMPANY_ACCESS_PENDING');
  }

  private async run<T>(
    who: TenantRequestContext, write: boolean, work: (tx: Tx, actor: OrganizationActor) => Promise<T>,
  ) {
    this.enabled(who);
    const deadline = organizationDeadline(who);
    try {
      return await this.db.withWorkspace(who.workspaceId, async (tx) => {
        const actor = await organizationActor(tx, who, deadline, write);
        this.enabled(who);
        const result = await work(tx, actor);
        // A wait for another employee, audit or grant can outlive the JWT
        // that entered the guard, even when sliding renewal is successful.
        checkOrganizationDeadline(actor.deadline);
        return { result, deadline: actor.deadline };
      }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    } catch (error) {
      if (error instanceof OrganizationError) throw error;
      rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE');
    }
  }

  async list(who: TenantRequestContext) {
    const { result, deadline } = await this.run(who, false, (tx, actor) =>
      readDirectory(tx, who.workspaceId, actor));
    checkOrganizationDeadline(deadline);
    return { data: result };
  }

  // Internal reconciliation only. A review never calls a write handler,
  // renews a session or publishes a second notification.
  async reviewOperation(who: TenantRequestContext, input: unknown) {
    const context = { ...who };
    this.enabled(context);
    return reviewEmployeeOperation(this.db, context, this.hashes, input, work => this.run(context, false, work));
  }

  async execute(who: TenantRequestContext, cmd: Command) {
    const { result, deadline } = await this.run(who, true, (tx, actor) =>
      writeDecision(tx, who, actor, cmd));
    // Only close connections after a committed transfer. Never disconnect
    // a newly authenticated employee when replaying a historical receipt.
    if (cmd.action === 'transfer' && !result.replayed && result.userId && result.sessions) {
      this.realtime.disconnectWorkspaceAccess(who.workspaceId, result.userId);
      this.realtime.disconnectSessions(result.sessions);
    }
    checkOrganizationDeadline(deadline);
    return { data: { id: result.id, replayed: result.replayed } };
  }
}
