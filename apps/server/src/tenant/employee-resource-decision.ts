import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import {
  CustomerReadError, customerHex, customerId, digestCustomer, runDeliveries,
} from './employee-customer-access.js';
import {
  employeeResourceEnabled, rejectResource, resourceAccess,
  type ResourceAction, type ResourceCheckActor, type ResourceGrant,
} from './employee-resource-access.js';
import { taskAccess, taskRunProjection, TaskReadError, visibleTasks } from './employee-task-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
type Actor = TenantRequestContext | ResourceCheckActor;
export const resourceCheck = z.strictObject({
  userId: customerId, workspaceId: customerId, exp: z.int().positive(),
  claim: z.strictObject({
    v: z.literal(1), actorKind: z.literal('employee'), enterpriseId: customerId, membershipId: customerId,
    sessionRef: customerId, grantId: customerId, authorityRef: customerHex, scopeVersion: customerHex,
    action: z.enum(['run.result','document.read','document.download','document.ai']),
    purpose: z.enum(['run','email','whatsapp','social','site']),
    requestId: customerId, requestDigest: customerHex, issuedAt: z.int().positive(),
  }),
}).refine(({ claim, exp }) => (claim.action === 'run.result') === (claim.purpose === 'run') &&
  exp > claim.issuedAt && exp - claim.issuedAt <= 15);
export type ResourceCheck = z.infer<typeof resourceCheck>;

const runTarget = z.strictObject({
  engineRunId: customerId, taskId: customerId, taskRunId: customerId, planId: customerId,
  attemptId: customerId, confirmationId: customerId, requestedBy: customerId, icpId: customerId,
  sellerCompanyId: customerId, requestHash: customerHex,
});
const runKeys = ['engineRunId','taskId','taskRunId','planId','attemptId','confirmationId',
  'requestedBy','icpId','sellerCompanyId','requestHash'];
const documentKeys = ['projectId','companyId','documentId','contentHash','parseRevision'];
const rowKeys = ['deliveryId','qualifiedLeadId','qualificationEventId','leadId','buyerCompanyId','icpId',
  'snapshotVersion','icpVersion','contactRevision','evidenceDigest','validUntil','deliveredAt'];

type RunRow = NonNullable<Awaited<ReturnType<typeof runDeliveries>>>['rows'][number];
type DocumentTarget = { projectId: string; companyId: string; documentId: string; contentHash: string; parseRevision: number };
type Target = z.infer<typeof runTarget> | DocumentTarget;

export function checkResourceTime(deadline: number, sessionDeadline: number) {
  if (!(sessionDeadline > Date.now())) rejectResource('AUTH_REQUIRED');
  if (!(deadline > Date.now())) rejectResource('EMPLOYEE_RESOURCE_DENIED');
}

async function attempt(
  tx: Tx, config: AppConfig, who: Actor, deadline: number, position: string | null,
  grant: Extract<ResourceGrant, { action: 'run.result' }>,
) {
  const { workspaceId } = who;
  if (!config.EMPLOYEE_TASK_READ_ENABLED || !config.EMPLOYEE_TASK_WORKSPACES?.includes(workspaceId))
    rejectResource('COMPANY_ACCESS_PENDING');
  const intent = { action: 'run.detail', taskId: grant.resourceId, taskRunId: grant.taskRunId } as const;
  const actor = 'sessionRef' in who ? {
    ...who, role: position === 'admin' || position === 'owner' ? 'admin' as const : 'member' as const,
  } : who;
  const current = await taskAccess(tx, actor, intent, deadline, config);
  const [row] = await tx.$queryRaw<unknown[]>`
    WITH parents AS MATERIALIZED (${visibleTasks(current, intent)}),
    attempts AS MATERIALIZED (
      SELECT r.* FROM parents p JOIN public.task_run r ON r.workspace_id=p.workspace_id AND r.task_id=p.id
      WHERE r.workspace_id=${workspaceId}::uuid AND r.id=${grant.taskRunId}::uuid
        AND (p.lookback_from IS NULL OR r.created_at AT TIME ZONE 'UTC'>=p.lookback_from)
    )
    SELECT r.engine_run_id AS "engineRunId",r.task_id AS "taskId",r.id AS "taskRunId",r.plan_id AS "planId",
      r.attempt_key AS "attemptId",lower(r.dispatch_snapshot#>>'{body,confirmationId}') AS "confirmationId",
      r.requested_by AS "requestedBy",lower(r.dispatch_snapshot->>'planIcpId') AS "icpId",
      w.onboarding_company_id AS "sellerCompanyId",r.engine_request_sha256 AS "requestHash"
    FROM attempts r JOIN (${taskRunProjection}) fact ON fact.id=r.id AND fact.task_id=r.task_id
    JOIN public.workspace w ON w.id=r.workspace_id
    WHERE fact.admission='accepted' AND r.dispatch_state='CONFIRMED'
      AND lower(r.dispatch_snapshot#>>'{body,attemptId}')=r.attempt_key::text`;
  const target = runTarget.safeParse(row);
  if (!target.success) rejectResource('NOT_FOUND');
  const delivery = await runDeliveries(tx, config, who, target.data.icpId, target.data.sellerCompanyId);
  return {
    target: target.data, rows: delivery?.rows ?? [],
    revision: [current.authorityRef, delivery?.revision ?? null],
    deadline: Math.min(current.grantDeadline, current.sessionDeadline, delivery?.deadline ?? Infinity),
  };
}

// These checks apply equally to downloads, quote reads, AI evidence and
// exports. A workspace match alone never resolves the seller or project.
export async function currentProject(tx: Tx, workspaceId: string, grant: ResourceGrant) {
  const [project] = await tx.$queryRaw<Array<{ companyId: string; id: string; state: string; version: number }>>`
    SELECT p.seller_company_id AS "companyId",p.id,p.state,p.version
    FROM public.purchase_project p JOIN public.workspace w ON w.id=p.workspace_id
      AND w.onboarding_company_id=p.seller_company_id
    JOIN public.purchase_mode mode ON mode.workspace_id=p.workspace_id
      AND mode.seller_company_id=p.seller_company_id AND mode.mode='active'
    JOIN public.membership m ON m.workspace_id=p.workspace_id AND m.id=p.owner_membership_id
    WHERE w.id=${workspaceId}::uuid AND p.id=${grant.resourceId}::uuid
      AND m.id=${grant.ownerMembershipId}::uuid AND m.status='active'
      AND public.app_can_login_workspace(m.user_id,m.workspace_id)`;
  if (!project || (grant.companyId !== null && grant.companyId !== project.companyId)) rejectResource('NOT_FOUND');
  return project;
}

export async function resourceDecision(
  tx: Tx, config: AppConfig, who: Actor, action: ResourceAction, grantId: string,
) {
  if (!employeeResourceEnabled(config, who.workspaceId)) rejectResource('COMPANY_ACCESS_PENDING');
  const access = await resourceAccess(tx, who, action, grantId);
  const grant = access.grants[0];
  if (!grant) rejectResource('NOT_FOUND');
  let target: Target | null = null;
  let rows: RunRow[] = [];
  let project: Awaited<ReturnType<typeof currentProject>> | undefined;
  let revision: unknown;
  let deadline = access.deadline;
  if (grant.action === 'run.result') {
    try {
      const run = await attempt(tx, config, who, deadline, access.position, grant);
      ({ target, rows, revision } = run);
      deadline = Math.min(deadline, run.deadline);
    } catch (error) {
      if (error instanceof TaskReadError || error instanceof CustomerReadError) {
        if (error.reason === 'AUTH_REQUIRED') rejectResource('AUTH_REQUIRED');
        if (error.getStatus() === 403) rejectResource('EMPLOYEE_RESOURCE_DENIED');
        if (error.getStatus() === 409) rejectResource('RESOURCE_CHANGED');
        rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
      }
      throw error;
    }
  } else {
    project = await currentProject(tx, who.workspaceId, grant);
    revision = [project.id, project.version, project.companyId];
    if (grant.documentId !== null) {
      target = { projectId: project.id, companyId: grant.companyId, documentId: grant.documentId,
        contentHash: grant.contentHash, parseRevision: grant.parseRevision };
    }
  }
  const { enterpriseId, membershipId, sessionRef, sessionDeadline } = access;
  const authorityRef = digestCustomer([who.workspaceId, who.userId, enterpriseId, membershipId, sessionRef,
    access.continuity, grant.grantId, grant.action, grant.purpose, grant.fieldScope, grant.revision, revision]);
  const fields = grant.action === 'run.result' ? runKeys : documentKeys;
  const vector = (obj: Record<string, unknown>, keys: string[]) => keys.map(key => obj[key]);
  const scopeVersion = digestCustomer([1, target ? vector(target, fields) : null, rows.map(row => vector(row, rowKeys))]);
  checkResourceTime(deadline, sessionDeadline);
  return { grant, project, target, rows, deadline, sessionDeadline, enterpriseId, membershipId,
    sessionRef, authorityRef, scopeVersion };
}
export type ResourceDecision = Awaited<ReturnType<typeof resourceDecision>>;
