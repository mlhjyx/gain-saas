import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { employeeSharingSchemaReady } from '../shared/employee-sharing-schema.js';
import { PrismaService } from '../shared/prisma.service.js';
import { shareableFollowups } from './employee-customer-access.js';
import {
  checkOrganizationDeadline,
  organizationActor,
  organizationDeadline,
  OrganizationError,
  organizationId,
} from './employee-organization-access.js';
import { employeeSharingEnabled, rejectSharing, SharingError } from './employee-sharing-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
type Command = { requestId: string; reason: string; version: string } & (
  | { operation: 'approve'; authorityId: string; membershipId: string; memberVersion: string;
      expiresAt: string; historyFrom?: string }
  | { operation: 'revoke'; grantId: string }
);

const version = z.string().regex(/^[0-9a-f]{64}$/u);
const instant = z.iso.datetime({ precision: 3 });
const catalog = z.strictObject({
  authorities: z.array(z.strictObject({
    id: organizationId, version, resourceId: organizationId, ownerMembershipId: organizationId,
    action: z.enum(['project.read', 'task.read', 'run.read', 'customer.read', 'followup.read']),
    scope: z.enum(['object', 'department']), departmentId: organizationId.nullable(),
    validFrom: instant, expiresAt: instant, historyFrom: instant.nullable(),
  }).refine((a) => (a.scope === 'department') === (a.departmentId !== null) &&
    (a.historyFrom === null || a.action === 'run.read'))),
  grants: z.array(z.strictObject({
    id: organizationId, authorityId: organizationId, membershipId: organizationId, version,
    validFrom: instant, expiresAt: instant, historyFrom: instant.nullable(),
  })),
});
const decision = z.union([
  z.strictObject({ id: organizationId, replayed: z.boolean() }),
  z.strictObject({ code: z.enum([
    'VALIDATION_ERROR', 'COMPANY_ACCESS_PENDING', 'EMPLOYEE_SHARING_DENIED',
    'SHARING_CHANGED', 'REQUEST_CONFLICT',
  ]) }),
]);

async function readCatalog(tx: Tx, who: TenantRequestContext) {
  // A source may support more than one recipient. Project it once and keep
  // the revocation handles separate from the authorization to approve.
  const [row] = await tx.$queryRaw<unknown[]>`
    WITH entries AS MATERIALIZED (
      SELECT authority_id,action,resource_id,owner_id,scope,department_id,valid_from,expires_at,
        version,history_from,can_approve,grant_id,membership_id,grant_valid_from,grant_expires_at,
        grant_history_from,grant_version
      FROM public.app_employee_share_catalog(${who.userId}::uuid,${who.jti}::text)
    ), authorities AS (
      SELECT DISTINCT authority_id AS id,action,resource_id AS "resourceId",owner_id AS "ownerMembershipId",
        scope,department_id AS "departmentId",version,
        to_char(valid_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "validFrom",
        to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",
        -- Round the earliest permitted history up to a representable millisecond.
        to_char((history_from + interval '999 microseconds') AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "historyFrom"
      FROM entries e WHERE can_approve AND valid_from<=clock_timestamp() AND expires_at>clock_timestamp()
        -- Match pairs in one set. Never let another engagement for the same
        -- owner satisfy a missing seller proof or rescan the source graph per entry.
        AND (e.action<>'followup.read' OR (e.resource_id,e.owner_id) IN (
          SELECT f.id,f.owner_membership_id FROM (${shareableFollowups(who.workspaceId)}) f))
    ), grants AS (
      SELECT grant_id AS id,authority_id AS "authorityId",membership_id AS "membershipId",grant_version AS version,
        to_char(grant_valid_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "validFrom",
        to_char(grant_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",
        to_char(grant_history_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "historyFrom"
      FROM entries WHERE grant_id IS NOT NULL AND grant_expires_at>clock_timestamp()
    )
    SELECT COALESCE((SELECT jsonb_agg(a ORDER BY a.id) FROM authorities a),'[]') AS authorities,
      COALESCE((SELECT jsonb_agg(g ORDER BY g.id) FROM grants g),'[]') AS grants`;
  const result = catalog.safeParse(row);
  if (!result.success) rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE');
  return result.data;
}

async function decide(tx: Tx, who: TenantRequestContext, cmd: Command) {
  // The database revalidates every request, including replays. Revocation
  // does not depend on the source, target or responsibility still being valid.
  const approval = cmd.operation === 'approve' ? cmd : null;
  const [row] = await tx.$queryRaw<Array<{ result: unknown }>>`
    SELECT public.app_employee_share(
      ${who.userId}::uuid,${who.jti}::text,${cmd.requestId}::uuid,${cmd.operation}::text,
      ${approval?.authorityId ?? null}::uuid,${approval?.membershipId ?? null}::uuid,
      ${cmd.operation === 'revoke' ? cmd.grantId : null}::uuid,
      ${approval?.expiresAt ?? null}::timestamptz,${cmd.reason}::text,${cmd.version}::text,
      ${approval?.memberVersion ?? null}::text,${approval?.historyFrom ?? null}::timestamptz
    ) AS result`;
  const result = decision.safeParse(row?.result);
  if (!result.success) rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE');
  if ('code' in result.data) rejectSharing(result.data.code);
  if (cmd.operation === 'revoke' && result.data.id !== cmd.grantId)
    rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE');
  // The same seller and source proof applies to the catalog, to a newly
  // issued grant under the write lock, and to each later read. A lost proof
  // rolls back the decision and audit. Revocations remain available.
  if (approval && !result.data.replayed) {
    const [backed] = await tx.$queryRaw<Array<{ ok: boolean }>>`
      SELECT EXISTS (
        SELECT FROM public.app_employee_visible_shares(${approval.membershipId}::uuid) g
        WHERE g.grant_id=${result.data.id}::uuid AND (g.action<>'followup.read' OR (g.resource_id,g.owner_id) IN (
          SELECT f.id,f.owner_membership_id FROM (${shareableFollowups(who.workspaceId)}) f))
      ) AS ok`;
    if (!backed?.ok) rejectSharing('SHARING_CHANGED');
  }
  return result.data;
}

@Injectable()
export class EmployeeSharingService {
  constructor(
    private readonly db: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private enabled(who: TenantRequestContext) {
    if (!employeeSharingEnabled(this.config, who.workspaceId) || who.identityOnly !== true ||
        !who.onboardingCompleted || who.canManageEmployees !== true || who.role !== 'admin')
      rejectSharing('COMPANY_ACCESS_PENDING');
    if (who.position !== 'owner') rejectSharing('EMPLOYEE_SHARING_DENIED');
  }

  private async run<T>(who: TenantRequestContext, write: boolean, work: (tx: Tx) => Promise<T>) {
    this.enabled(who);
    try {
      const deadline = organizationDeadline(who);
      const result = await this.db.withWorkspace(who.workspaceId, async (tx) => {
        const actor = await organizationActor(tx, who, deadline, write);
        if (actor.id !== actor.ownerId) rejectSharing('EMPLOYEE_SHARING_DENIED');
        if (!(await employeeSharingSchemaReady(tx))) rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE');
        this.enabled(who);
        checkOrganizationDeadline(actor.deadline);
        const data = await work(tx);
        checkOrganizationDeadline(actor.deadline);
        return { data, deadline: actor.deadline };
      }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
      checkOrganizationDeadline(result.deadline);
      return result.data;
    } catch (error) {
      if (error instanceof SharingError) throw error;
      if (error instanceof OrganizationError &&
          (error.reason === 'AUTH_REQUIRED' || error.reason === 'COMPANY_ACCESS_PENDING'))
        rejectSharing(error.reason);
      rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE');
    }
  }

  async list(who: TenantRequestContext) {
    const { authorities, grants } = await this.run(who, false, (tx) => readCatalog(tx, who));
    const now = Date.now();
    return { data: {
      authorities: authorities.filter((a) => Date.parse(a.expiresAt) > now),
      grants: grants.filter((g) => Date.parse(g.expiresAt) > now),
    } };
  }

  async execute(who: TenantRequestContext, cmd: Command) {
    return { data: await this.run(who, true, (tx) => decide(tx, who, cmd)) };
  }
}
