import type { operations } from '@gain-saas/engine-client';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, type EmployeeDiscoveryConfirmation, type TaskRun } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cleanupBlocksDispatch, lockCleanupFence } from '../bff/discovery-cleanup-fence.js';
import { frozenRequest } from '../bff/discovery-dispatch-state.js';
import { IdempotencyService } from '../shared/idempotency.service.js';
import { employeeSchemaReady, type PrismaService } from '../shared/prisma.service.js';
import { lockedEmployeePauseCount } from './employee-pause-boundary.js';
import { employeeStatusBinding } from './employee-status.js';
import { personalAuthorityCurrent, personalSessionDeadline } from './personal-authority.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
type Actor = Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role' | 'jti' | 'exp' | 'initialExp' | 'identityOnly'>;
type Subject = Pick<EmployeeDiscoveryConfirmation,
  'workspaceId' | 'membershipId' | 'userId' | 'role' | 'subjectBinding' | 'pauseCount'>;
type ConfirmationEvidence = NonNullable<
  operations['DiscoveryController_previewExecution_v1']['responses'][200]['content']['application/json']['data']['employeeConfirmationEvidence']
>;
const uuid = z.uuid().toLowerCase();
const intent = z.strictObject({
  action: z.enum(['confirm', 'reconfirm']),
  expectedVersion: z.number().int().min(1).max(2147483646),
  seenScopeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  confirmationAttemptId: uuid,
});
const evidence = intent.extend({ reference: uuid }) satisfies z.ZodType<ConfirmationEvidence>;
const forbidden = () => new ForbiddenException({ error: { code: 'FORBIDDEN' } });

// The task responsibility writer takes these locks before the task row.
// Callers in dispatch must keep this order even when resuming a prior run.
export async function lockEmployeeDiscoveryWorkspace(tx: Tx, workspaceId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'),hashtext(${workspaceId.toLowerCase()}))`;
}

// An old or partially upgraded schema may still reconcile receipts. It
// cannot establish a new personal authorization or renew one on replay.
export async function employeeDiscoveryEvidenceReady(tx: Tx, workspaceId: string, purpose: 'execution' | 'history') {
  const transaction = purpose === 'history'
    ? Prisma.sql`current_setting('transaction_isolation')='repeatable read' AND current_setting('transaction_read_only')='on'`
    : Prisma.sql`current_setting('transaction_isolation')='read committed'`;
  const [row] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT ${transaction}
      AND public.current_workspace_id()=${workspaceId}::uuid
      AND current_user='gain_saas_app' AND session_user=current_user
      AND EXISTS (
        SELECT FROM pg_catalog.pg_trigger t WHERE t.tgrelid='public.task_run'::regclass
          AND t.tgname='record_employee_discovery_allocation' AND t.tgenabled IN ('O','A')
          AND t.tgfoid=to_regprocedure('public.record_employee_discovery_allocation()') AND t.tgtype=5
      )
      AND 2=(
        SELECT count(*) FROM (VALUES
          ('employee_discovery_confirmation','protect_discovery_confirmation','discovery_confirmation_scope'),
          ('employee_discovery_run','protect_discovery_run','discovery_run_scope')
        ) expected(rel,guard,policy)
        JOIN pg_catalog.pg_class c ON c.oid=to_regclass('public.'||expected.rel)
        JOIN pg_catalog.pg_trigger t ON t.tgrelid=c.oid AND t.tgname=expected.guard
        JOIN pg_catalog.pg_policy p ON p.polrelid=c.oid AND p.polname=expected.policy
        WHERE c.relrowsecurity AND c.relforcerowsecurity AND row_security_active(c.oid)
          AND has_table_privilege(c.oid,'SELECT')
          AND CASE WHEN expected.rel='employee_discovery_confirmation' THEN has_table_privilege(c.oid,'INSERT')
                   ELSE NOT has_any_column_privilege(c.oid,'INSERT') END
          AND NOT has_table_privilege(c.oid,'DELETE,TRUNCATE') AND NOT has_any_column_privilege(c.oid,'UPDATE')
          AND t.tgfoid=to_regprocedure('public.guard_employee_discovery_evidence()')
          AND t.tgenabled IN ('O','A') AND t.tgtype=31 AND t.tgqual IS NULL AND t.tgattr=''::int2vector
          AND 1=(SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid=c.oid)
          AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[0::oid]
          AND pg_get_expr(p.polqual,c.oid) IN ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
          AND pg_get_expr(p.polwithcheck,c.oid)=pg_get_expr(p.polqual,c.oid)
      ) AS ready`;
  return row?.ready === true && await employeeSchemaReady(tx);
}

// Managed rollout is checked by the calling route. Independently exclude
// enterprise enrollment under lock, including a change after the HTTP guard.
async function currentSubject(tx: Tx, workspaceId: string, userId: string, hashes: IdempotencyService): Promise<Subject | null> {
  if (!await employeeDiscoveryEvidenceReady(tx, workspaceId, 'execution')) return null;
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM public.membership m
    JOIN public.users u ON u.id=m.user_id JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=${workspaceId}::uuid AND m.user_id=${userId}::uuid
      AND m.role IN ('admin','member') AND m.status='active' AND u.status='active' AND w.status='ACTIVE'
    FOR SHARE OF m,u,w`;
  if (!locked) return null;
  type Identity = Parameters<typeof employeeStatusBinding>[2];
  const [row] = await tx.$queryRaw<Identity[]>`
    SELECT m.id,m.user_id AS "userId",m.role,m.position,m.employee_name AS name,u.email,h.reference AS handover
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    CROSS JOIN LATERAL public.app_employee_handover(m.id) h
    WHERE m.workspace_id=${workspaceId}::uuid AND m.id=${locked.id}::uuid AND m.user_id=${userId}::uuid
      AND h.sole AND m.pause_request_id IS NULL
      AND NOT EXISTS (SELECT FROM public.workspace_employee_policy WHERE workspace_id=m.workspace_id)
      AND NOT EXISTS (SELECT FROM public.enterprise_owner_activation WHERE workspace_id=m.workspace_id)
      AND NOT EXISTS (SELECT FROM public.employee_organization_decision WHERE workspace_id=m.workspace_id)
      AND NOT EXISTS (SELECT FROM public.enterprise WHERE workspace_id=m.workspace_id AND verification_status<>'verified')`;
  if (!row) return null;
  const pauseCount = await lockedEmployeePauseCount(tx, workspaceId, row.id);
  if (pauseCount === undefined) return null;
  const subjectBinding = employeeStatusBinding(hashes, workspaceId, row);
  return { workspaceId, membershipId: row.id, userId, role: row.role, subjectBinding, pauseCount };
}

function sameSubject(a: Subject, b: Subject) {
  return a.workspaceId === b.workspaceId && a.membershipId === b.membershipId && a.userId === b.userId
    && a.role === b.role && a.subjectBinding === b.subjectBinding && a.pauseCount === b.pauseCount;
}

function matchesIntent(original: EmployeeDiscoveryConfirmation, input: z.infer<typeof intent>) {
  return original.confirmationAttemptId === input.confirmationAttemptId && original.action === input.action
    && original.expectedVersion === input.expectedVersion && original.seenScopeDigest === input.seenScopeDigest;
}

async function session(tx: Tx, actor: Actor, startedAt: Date, hashes: IdempotencyService) {
  const { exp, initialExp = exp } = actor;
  if (actor.identityOnly || !Number.isSafeInteger(exp) || !Number.isSafeInteger(initialExp)) throw forbidden();
  const subject = await currentSubject(tx, actor.workspaceId, actor.userId, hashes);
  if (!subject || subject.role !== actor.role) throw forbidden();
  const deadline = await personalSessionDeadline(tx, { ...actor, exp: Math.min(exp, initialExp) }, startedAt);
  if (!deadline) throw forbidden();
  return { subject, deadline };
}

function continuous(tx: Tx, original: EmployeeDiscoveryConfirmation) {
  return personalAuthorityCurrent(tx, original.workspaceId, original.userId, original.recordedAt, original.role === 'admin');
}

// Commit the local attempt before the engine call. This fact alone never
// proves engine acceptance, even if a legacy attempt has the very same key.
export async function prepareEmployeeConfirmation(
  db: PrismaService, actor: Actor, plan: string, input: unknown, startedAt: Date,
  expectedReference?: string,
) {
  // An explicitly missing post-signing reference must never fall through
  // to the initial allocation path.
  const recheck = arguments.length >= 6;
  const parsed = intent.safeParse(input);
  const planId = uuid.safeParse(plan);
  if (recheck && (!parsed.success || !planId.success || !uuid.safeParse(expectedReference).success
    || !uuid.safeParse(actor?.workspaceId).success || !uuid.safeParse(actor?.userId).success)) throw forbidden();
  if (!parsed.success || !planId.success) throw new BadRequestException({ error: { code: 'VALIDATION_ERROR' } });
  const { workspaceId } = actor;
  const key = { workspaceId, planId: planId.data, confirmationAttemptId: parsed.data.confirmationAttemptId };
  return db.withWorkspace(workspaceId, async tx => {
    // This is the same workspace-wide projection lock used by dispatch and
    // purge. Concurrent first attempts re-read the winner after the wait.
    await lockCleanupFence(tx, workspaceId);
    await lockEmployeeDiscoveryWorkspace(tx, workspaceId);
    const { subject, deadline } = await session(tx, actor, startedAt, new IdempotencyService(db));
    const original = await tx.employeeDiscoveryConfirmation.findUnique({
      where: { workspaceId_planId_confirmationAttemptId: key },
    });
    // After signing, the only successful result is the same persisted
    // attempt under the same uninterrupted appointment and current session.
    if (recheck) {
      if (!original || original.reference !== expectedReference || !matchesIntent(original, parsed.data)
        || !sameSubject(original, subject) || !await continuous(tx, original)
        || await cleanupBlocksDispatch(tx, workspaceId, original.recordedAt) || deadline <= Date.now()) throw forbidden();
      return { kind: 'send', reference: original.reference, deadline } as const;
    }
    if (original) {
      if (original.userId !== subject.userId || original.membershipId !== subject.membershipId
        || !matchesIntent(original, parsed.data)) {
        throw new ConflictException({ error: { code: 'CONFIRMATION_BINDING_CONFLICT' } });
      }
      if (!sameSubject(original, subject) || !await continuous(tx, original)) return { kind: 'read' } as const;
    }
    if (await cleanupBlocksDispatch(tx, workspaceId, original?.recordedAt ?? startedAt)) throw forbidden();
    const reference = original?.reference ?? randomUUID();
    if (!original) {
      await tx.employeeDiscoveryConfirmation.create({
        data: { ...subject, planId: planId.data, ...parsed.data, reference },
      });
    }
    if (deadline <= Date.now()) throw forbidden();
    return { kind: 'send', reference, deadline } as const;
  }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

const transaction = Symbol('employee discovery allocation');
export type EmployeeDiscoveryBinding = Readonly<Subject & {
  [transaction]: Tx; planId: string; taskRunId: string; reference: string; deadline: number;
}>;

// Only the trusted execution preview can supply this evidence. The caller
// verifies its plan, confirmation and profile before taking the task lock.
export async function requireEmployeeConfirmation(
  tx: Tx, actor: Actor, planId: string, previewEvidence: unknown, startedAt: Date,
  hashes: IdempotencyService, taskRunId: string,
): Promise<EmployeeDiscoveryBinding> {
  const parsed = evidence.safeParse(previewEvidence);
  if (!parsed.success || !uuid.safeParse(planId).success || !uuid.safeParse(taskRunId).success) throw forbidden();
  const { subject, deadline } = await session(tx, actor, startedAt, hashes);
  const { reference } = parsed.data;
  const original = await tx.employeeDiscoveryConfirmation.findUnique({
    where: { workspaceId_reference: { workspaceId: actor.workspaceId, reference } },
  });
  if (!original || original.planId !== planId.toLowerCase() || !matchesIntent(original, parsed.data)
    || !sameSubject(original, subject) || !await continuous(tx, original) || deadline <= Date.now()) throw forbidden();
  // Local to this transaction. Only the selected new row consumes it.
  // No session ticket or request body is copied to the database setting.
  const allocation = {
    taskRunId: taskRunId.toLowerCase(), reference, membershipId: subject.membershipId,
    role: subject.role, subjectBinding: subject.subjectBinding, pauseCount: subject.pauseCount,
  };
  await tx.$queryRaw`SELECT set_config('app.employee_discovery_allocation',${JSON.stringify(allocation)},true)`;
  return Object.freeze({ ...subject, ...allocation, [transaction]: tx, planId: original.planId, deadline });
}

function allocation(run: TaskRun) {
  if (run.trigger !== 'manual' || !run.dispatchState || !run.planId || !run.attemptKey || !run.engineRequestSha256) return null;
  try {
    const { body, planIcpId } = frozenRequest(run);
    if (!body.confirmationId || !planIcpId) return null;
    return {
      taskRunId: run.id, taskId: run.taskId, attemptKey: run.attemptKey, engineRequestSha256: run.engineRequestSha256,
      confirmationId: body.confirmationId.toLowerCase(), planIcpId: planIcpId.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export async function recordEmployeeDiscoveryRun(tx: Tx, run: TaskRun, binding: EmployeeDiscoveryBinding) {
  const request = allocation(run);
  if (!request || binding[transaction] !== tx || binding.deadline <= Date.now() || run.dispatchState !== 'DISPATCHING'
    || run.id !== binding.taskRunId || run.workspaceId !== binding.workspaceId
    || run.planId !== binding.planId || run.requestedBy !== binding.userId) {
    throw forbidden();
  }
  // Only TaskRun's AFTER INSERT trigger can append the record. Absence,
  // contradictory evidence or an expired session rolls back the allocation.
  const { workspaceId, taskRunId } = binding;
  const stored = await tx.employeeDiscoveryRun.findUnique({ where: { workspaceId_taskRunId: { workspaceId, taskRunId } } });
  if (!stored || !sameSubject(binding, stored) || stored.reference !== binding.reference || stored.planId !== binding.planId
    || stored.taskId !== request.taskId || stored.attemptKey !== request.attemptKey
    || stored.engineRequestSha256 !== request.engineRequestSha256 || stored.confirmationId !== request.confirmationId
    || stored.planIcpId !== request.planIcpId || binding.deadline <= Date.now()) throw forbidden();
}

// Historical evidence identifies the original allocation. It grants no
// permission to send, and remains readable after the appointment ends.
async function originalAllocation(tx: Tx, run: TaskRun, request = allocation(run)) {
  if (!request) return null;
  const stored = await tx.employeeDiscoveryRun.findUnique({
    where: { workspaceId_taskRunId: { workspaceId: run.workspaceId, taskRunId: run.id } },
    include: { confirmation: true },
  });
  if (!stored || stored.userId !== run.requestedBy || !sameSubject(stored, stored.confirmation)
    || stored.planId !== run.planId || stored.confirmation.planId !== run.planId || stored.taskId !== request.taskId
    || stored.attemptKey !== request.attemptKey || stored.engineRequestSha256 !== request.engineRequestSha256
    || stored.confirmationId !== request.confirmationId || stored.planIcpId !== request.planIcpId
    || stored.recordedAt < stored.confirmation.recordedAt) return null;
  return stored;
}

export async function sameEmployeeDiscoveryOrigin(tx: Tx, source: TaskRun, child: TaskRun) {
  const original = await originalAllocation(tx, source);
  const continued = original && await originalAllocation(tx, child);
  return !!original && !!continued && original.reference === continued.reference
    && original.confirmationId === continued.confirmationId && original.planIcpId === continued.planIcpId
    && original.taskId === continued.taskId && sameSubject(original, continued);
}

// No preview is needed to check an existing local allocation. Explicit
// resume must pass the actual preview value, even when it is undefined.
export async function employeeDiscoveryRunReference(
  tx: Tx, run: TaskRun, hashes: IdempotencyService, ...preview: [] | [unknown]
): Promise<string | null> {
  const request = allocation(run);
  if (!request) return null;
  const subject = await currentSubject(tx, run.workspaceId, run.requestedBy, hashes);
  if (!subject) return null;
  const stored = await originalAllocation(tx, run, request);
  if (!stored || !sameSubject(subject, stored)) return null;
  if (preview.length) {
    const parsed = evidence.safeParse(preview[0]);
    if (!parsed.success || parsed.data.reference !== stored.reference || !matchesIntent(stored.confirmation, parsed.data)) return null;
  }
  return await continuous(tx, stored.confirmation) ? stored.reference : null;
}

export async function employeeDiscoveryRunCurrent(
  tx: Tx, run: TaskRun, hashes: IdempotencyService, ...preview: [] | [unknown]
): Promise<boolean> {
  return (await employeeDiscoveryRunReference(tx, run, hashes, ...preview)) !== null;
}
