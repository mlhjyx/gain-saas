import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { employeeResourceSchemaReady } from '../shared/employee-resource-schema.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  checkOrganizationDeadline,
  organizationActor,
  organizationDeadline,
  OrganizationError,
  organizationId,
} from './employee-organization-access.js';
import {
  employeeResourceEnabled, rejectResource, resourceAction, ResourceError, resourceMaterialMatches,
} from './employee-resource-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
type Command = { requestId: string; reason: string; version: string } & (
  | { operation: 'approve'; authorityId: string; membershipId: string; memberVersion: string; expiresAt: string }
  | { operation: 'revoke'; grantId: string }
);

const version = z.string().regex(/^[0-9a-f]{64}$/u);
const instant = z.iso.datetime({ precision: 3 });
const lifetime = { validFrom: instant, expiresAt: instant };
const catalog = z.strictObject({
  authorities: z.array(z.strictObject({
    id: organizationId, version, action: resourceAction, resourceId: organizationId, ownerMembershipId: organizationId,
    scope: z.enum(['object', 'department']), purpose: z.enum(['project', 'run', 'email', 'whatsapp', 'social', 'site']),
    fieldScope: z.enum(['quote.summary', 'attachment.file', 'document.summary', 'document.file',
      'document.ai', 'project.summary', 'run.summary']),
    quoteVersionId: organizationId.nullable(), attachmentId: organizationId.nullable(),
    documentId: organizationId.nullable(), parseRevision: z.int().positive().nullable(),
    taskRunId: organizationId.nullable(), ...lifetime,
  })),
  grants: z.array(z.strictObject({
    id: organizationId, authorityId: organizationId, membershipId: organizationId, version, ...lifetime,
  })),
});
const decision = z.union([
  z.strictObject({ id: organizationId, replayed: z.boolean() }),
  z.strictObject({ code: z.enum([
    'VALIDATION_ERROR', 'COMPANY_ACCESS_PENDING', 'EMPLOYEE_RESOURCE_DENIED',
    'RESOURCE_CHANGED', 'REQUEST_CONFLICT',
  ]) }),
]);

async function readCatalog(tx: Tx, who: TenantRequestContext) {
  // The approval version already binds the content digest. Keep the digest,
  // seller, internal decision evidence and the material itself out of the UI.
  const [row] = await tx.$queryRaw<unknown[]>`
    WITH entries AS MATERIALIZED (
      SELECT authority_id,action,resource_id,owner_id,scope,purpose,quote_version_id,attachment_id,
        document_id,parse_revision,task_run_id,content_hash,field_scope,valid_from,expires_at,version,
        grant_id,membership_id,grant_valid_from,grant_expires_at,grant_version
      FROM public.app_employee_resource_catalog(${who.userId}::uuid,${who.jti}::text)
    ), authorities AS (
      SELECT DISTINCT authority_id AS id,action,resource_id AS "resourceId",owner_id AS "ownerMembershipId",
        scope,purpose,quote_version_id AS "quoteVersionId",attachment_id AS "attachmentId",
        document_id AS "documentId",parse_revision AS "parseRevision",task_run_id AS "taskRunId",
        field_scope AS "fieldScope",version,
        to_char(valid_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "validFrom",
        to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt"
      FROM entries r WHERE valid_from<=clock_timestamp() AND expires_at>clock_timestamp()
        AND ${resourceMaterialMatches}
    ), grants AS (
      SELECT grant_id AS id,authority_id AS "authorityId",membership_id AS "membershipId",grant_version AS version,
        to_char(grant_valid_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "validFrom",
        to_char(grant_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt"
      FROM entries WHERE grant_id IS NOT NULL AND grant_expires_at>clock_timestamp()
    )
    SELECT COALESCE((SELECT jsonb_agg(a ORDER BY a.id) FROM authorities a),'[]') AS authorities,
      COALESCE((SELECT jsonb_agg(g ORDER BY g.id) FROM grants g),'[]') AS grants`;
  const result = catalog.safeParse(row);
  if (!result.success) rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
  return result.data;
}

async function decide(tx: Tx, who: TenantRequestContext, cmd: Command) {
  // The controlled function rechecks the bound parent, material and recipient
  // on approval. Withdrawal needs only the original grant and its version.
  const approval = cmd.operation === 'approve' ? cmd : null;
  const [row] = await tx.$queryRaw<Array<{ result: unknown }>>`
    SELECT public.app_employee_resource_decide(
      ${who.userId}::uuid,${who.jti}::text,${cmd.requestId}::uuid,${cmd.operation}::text,
      ${approval?.authorityId ?? null}::uuid,${approval?.membershipId ?? null}::uuid,
      ${cmd.operation === 'revoke' ? cmd.grantId : null}::uuid,
      ${approval?.expiresAt ?? null}::timestamptz,${cmd.reason}::text,${cmd.version}::text,
      ${approval?.memberVersion ?? null}::text
    ) AS result`;
  const result = decision.safeParse(row?.result);
  if (!result.success) rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
  if ('code' in result.data) rejectResource(result.data.code);
  if (cmd.operation === 'revoke' && result.data.id !== cmd.grantId) rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
  // The database routine locks and binds the decision and the parent duty.
  // Reject an inconsistent material in that same transaction, including on
  // replay. No grant, decision or audit may commit on a failed check. Always
  // keep withdrawal independent of the continued availability of the file.
  if (approval) {
    const [bound] = await tx.$queryRaw<Array<{ ok: boolean }>>`
      SELECT EXISTS (
        SELECT FROM public.app_employee_resources(${approval.membershipId}::uuid) r
        WHERE r.grant_id=${result.data.id}::uuid AND ${resourceMaterialMatches}
      ) AS ok`;
    if (!bound?.ok) rejectResource('RESOURCE_CHANGED');
  }
  return result.data;
}

@Injectable()
export class EmployeeResourceApprovalService {
  constructor(
    private readonly db: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private enabled(who: TenantRequestContext) {
    if (!employeeResourceEnabled(this.config, who.workspaceId) || who.identityOnly !== true ||
        !who.onboardingCompleted || who.canManageEmployees !== true || who.role !== 'admin')
      rejectResource('COMPANY_ACCESS_PENDING');
    if (who.position !== 'owner') rejectResource('EMPLOYEE_RESOURCE_DENIED');
  }

  private async run<T>(who: TenantRequestContext, write: boolean, work: (tx: Tx) => Promise<T>) {
    this.enabled(who);
    try {
      const deadline = organizationDeadline(who);
      const result = await this.db.withWorkspace(who.workspaceId, async (tx) => {
        const actor = await organizationActor(tx, who, deadline, write);
        if (actor.id !== actor.ownerId) rejectResource('EMPLOYEE_RESOURCE_DENIED');
        if (!(await employeeResourceSchemaReady(tx))) rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
        this.enabled(who);
        checkOrganizationDeadline(actor.deadline);
        const data = await work(tx);
        checkOrganizationDeadline(actor.deadline);
        return { data, deadline: actor.deadline };
      }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
      checkOrganizationDeadline(result.deadline);
      return result.data;
    } catch (error) {
      if (error instanceof ResourceError) throw error;
      if (error instanceof OrganizationError &&
          (error.reason === 'AUTH_REQUIRED' || error.reason === 'COMPANY_ACCESS_PENDING'))
        rejectResource(error.reason);
      rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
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
