import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { employeeResourceSchemaReady } from '../shared/employee-resource-schema.js';
import {
  CustomerReadError, customerRequestExpiry, employeeReadPrincipal, employeeResourcePrincipal,
} from './employee-customer-access.js';
import { organizationId } from './employee-organization-access.js';
import { employeeSharingEnabled } from './employee-sharing-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
const status = {
  VALIDATION_ERROR: 400,
  AUTH_REQUIRED: 401,
  COMPANY_ACCESS_PENDING: 403,
  EMPLOYEE_RESOURCE_DENIED: 403,
  NOT_FOUND: 404,
  REQUEST_CONFLICT: 409,
  RESOURCE_CHANGED: 409,
  EMPLOYEE_RESOURCE_UNAVAILABLE: 503,
} as const;

export class ResourceError extends HttpException {
  constructor(readonly reason: keyof typeof status) {
    super({ error: { code: reason } }, status[reason]);
  }
}

export function rejectResource(reason: keyof typeof status): never {
  throw new ResourceError(reason);
}

export function employeeResourceEnabled(config: AppConfig | undefined, workspaceId: string): boolean {
  return employeeSharingEnabled(config, workspaceId) &&
    config?.EMPLOYEE_RESOURCE_ENABLED === true &&
    Array.isArray(config.EMPLOYEE_RESOURCE_WORKSPACES) &&
    config.EMPLOYEE_RESOURCE_WORKSPACES.includes(workspaceId);
}

export const resourceAction = z.enum([
  'quote.read', 'attachment.read', 'document.read', 'document.download', 'document.ai',
  'project.export', 'run.result',
]);
export type ResourceAction = z.infer<typeof resourceAction>;

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const base = z.strictObject({
  grantId: organizationId, resourceId: organizationId, ownerMembershipId: organizationId,
  scope: z.enum(['object', 'department']), purpose: z.literal('project'),
  validFrom: z.date(), expiresAt: z.date(), revision: digest,
  quoteVersionId: z.null(), attachmentId: z.null(), companyId: z.null(),
  documentId: z.null(), contentHash: z.null(), parseRevision: z.null(), taskRunId: z.null(),
});
const quote = base.extend({ quoteVersionId: organizationId });
const document = base.extend({
  purpose: z.enum(['email', 'whatsapp', 'social', 'site']),
  companyId: organizationId, documentId: organizationId, contentHash: digest, parseRevision: z.int().positive(),
});

// This is internal verification evidence. Each consumer must project only
// the fields allowed by its action. No controller returns these rows as-is.
const grant = z.discriminatedUnion('action', [
  quote.extend({ action: z.literal('quote.read'), fieldScope: z.literal('quote.summary') }),
  quote.extend({
    action: z.literal('attachment.read'), fieldScope: z.literal('attachment.file'),
    attachmentId: organizationId, contentHash: digest,
  }),
  document.extend({ action: z.literal('document.read'), fieldScope: z.literal('document.summary') }),
  document.extend({ action: z.literal('document.download'), fieldScope: z.literal('document.file') }),
  document.extend({ action: z.literal('document.ai'), fieldScope: z.literal('document.ai') }),
  base.extend({ action: z.literal('project.export'), fieldScope: z.literal('project.summary') }),
  base.extend({
    action: z.literal('run.result'), fieldScope: z.literal('run.summary'),
    taskRunId: organizationId, purpose: z.literal('run'),
  }),
]);
export type ResourceGrant = z.infer<typeof grant>;
export type ResourceAccess = {
  membershipId: string;
  enterpriseId: string;
  sessionRef: string;
  position: string | null;
  continuity: string;
  sessionDeadline: number;
  deadline: number;
  grants: ResourceGrant[];
};

const callback = z.strictObject({
  workspaceId: organizationId, userId: organizationId, sessionRef: organizationId, exp: z.int().positive(),
});
export type ResourceCheckActor = z.infer<typeof callback>;
type Actor = TenantRequestContext | ResourceCheckActor;

async function principal(tx: Tx, who: Actor) {
  // The internal caller has already verified the signed request. Resolve
  // exactly the same session row, never a new login for the same user.
  if ('sessionRef' in who) {
    const actor = callback.safeParse(who);
    if (!actor.success) rejectResource('AUTH_REQUIRED');
    const identity = await employeeResourcePrincipal(tx, actor.data);
    if (identity.sessionRef !== actor.data.sessionRef) rejectResource('AUTH_REQUIRED');
    return { identity, exp: actor.data.exp };
  }
  if (who.identityOnly !== true || !who.onboardingCompleted) rejectResource('COMPANY_ACCESS_PENDING');
  return { identity: await employeeReadPrincipal(tx, who), exp: customerRequestExpiry(who) };
}

// Apply this to alias r on the application connection. The offline decision
// ledger is not proof of a commercial relationship. In particular its owner
// must not acquire SELECT on the quote or attachment tables. Read only keys
// and the attachment digest here. The consumer separately verifies current
// terms, status, origin, manifest and bytes before returning any content.
export const resourceMaterialMatches = Prisma.sql`(
  r.action NOT IN ('quote.read','attachment.read') OR EXISTS (
    SELECT FROM public.purchase_quote_version q
    JOIN public.purchase_project p ON p.workspace_id=q.workspace_id AND p.id=q.project_id
      AND p.buyer_id=q.buyer_id AND p.seller_company_id=q.seller_company_id
    JOIN public.purchase_buyer b ON b.workspace_id=q.workspace_id AND b.id=q.buyer_id
      AND b.seller_company_id=q.seller_company_id
    WHERE q.workspace_id=public.current_workspace_id() AND q.id=r.quote_version_id
      AND p.id=r.resource_id AND p.owner_membership_id=r.owner_id
      AND (r.action='quote.read' OR EXISTS (
        SELECT FROM public.purchase_quote_attachment a
        WHERE a.workspace_id=q.workspace_id AND a.quote_version_id=q.id
          AND a.id=r.attachment_id AND a.sha256=r.content_hash
      ))
  )
)`;

// Call after employeeResourceEnabled in each fresh workspace transaction.
// An exact grant lookup never falls back to a sibling grant on the resource.
export async function resourceAccess(
  tx: Tx, who: Actor, action?: ResourceAction, grantId?: string,
): Promise<ResourceAccess> {
  if ((action !== undefined && !resourceAction.safeParse(action).success) ||
      (grantId !== undefined && !organizationId.safeParse(grantId).success))
    rejectResource('VALIDATION_ERROR');
  try {
    const { identity, exp } = await principal(tx, who);
    const { membershipId, enterpriseId, sessionRef, position, continuity } = identity;
    if (!enterpriseId) rejectResource('COMPANY_ACCESS_PENDING');
    const sessionDeadline = Math.min(identity.deadline.getTime(), exp * 1000);
    if (!Number.isSafeInteger(sessionDeadline) || sessionDeadline <= Date.now()) rejectResource('AUTH_REQUIRED');
    if (!(await employeeResourceSchemaReady(tx))) rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
    const rows = await tx.$queryRaw<unknown[]>`
      SELECT r.grant_id AS "grantId",r.action,r.resource_id AS "resourceId",r.owner_id AS "ownerMembershipId",
        r.scope,r.purpose,r.quote_version_id AS "quoteVersionId",r.attachment_id AS "attachmentId",
        r.company_id AS "companyId",r.document_id AS "documentId",r.content_hash AS "contentHash",
        r.parse_revision AS "parseRevision",r.task_run_id AS "taskRunId",r.field_scope AS "fieldScope",
        r.valid_from AS "validFrom",r.expires_at AS "expiresAt",r.revision
      FROM public.app_employee_resources(${membershipId}::uuid) r
      WHERE public.current_workspace_id()=${who.workspaceId}::uuid
        AND ${resourceMaterialMatches}
        AND r.valid_from<=clock_timestamp() AND r.expires_at>clock_timestamp()
        ${action === undefined ? Prisma.empty : Prisma.sql`AND r.action=${action}`}
        ${grantId === undefined ? Prisma.empty : Prisma.sql`AND r.grant_id=${grantId}::uuid`}
      ORDER BY r.grant_id`;
    const parsed = grant.array().safeParse(rows);
    if (!parsed.success) rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
    const grants = parsed.data;
    if (sessionDeadline <= Date.now()) rejectResource('AUTH_REQUIRED');
    if (grantId && !grants.length) rejectResource('NOT_FOUND');
    let deadline = sessionDeadline;
    for (const row of grants) {
      if ((grantId && (row.grantId !== grantId || grants.length !== 1)) ||
          (action && row.action !== action) || row.validFrom >= row.expiresAt)
        rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
      deadline = Math.min(deadline, row.expiresAt.getTime());
    }
    if (deadline <= Date.now()) rejectResource('EMPLOYEE_RESOURCE_DENIED');
    return { membershipId, enterpriseId, sessionRef, position, continuity, sessionDeadline, deadline, grants };
  } catch (error) {
    if (error instanceof ResourceError) throw error;
    if (error instanceof CustomerReadError) {
      if (error.reason === 'AUTH_REQUIRED' || error.reason === 'COMPANY_ACCESS_PENDING') rejectResource(error.reason);
      if (error.reason === 'CUSTOMER_ACTION_DENIED') rejectResource('EMPLOYEE_RESOURCE_DENIED');
    }
    rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
  }
}
