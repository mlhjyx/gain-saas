import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma, TaskRun } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { isManagedDiscoveryEnabled, isStrictDiscoveryWorkspace, type AppConfig } from '../config/configuration.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { DispatchLeaseExpired } from '../service/engine-token.signer.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { cleanupBlocksDispatch, lockCleanupFence } from './discovery-cleanup-fence.js';
import { IdempotencyService } from '../shared/idempotency.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { employeeDiscoveryRunReference, lockEmployeeDiscoveryWorkspace, recordEmployeeDiscoveryRun,
  requireEmployeeConfirmation } from '../tenant/employee-discovery-authority.js';
import { personalSessionDeadline } from '../tenant/personal-authority.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { canSendDiscoveryRun, discoveryExecutionCurrent, managedSendReference, standaloneScope } from './discovery-execution-authority.js';
import { checkDispatchDeadline, DispatchSessionExpired, EngineHttp } from './engine-http.js';
import { acceptanceResponse, canApplyResumeCheck, canCheckResume, canHoldAdmissionConflict, conflictsWithRunBinding, contradictsAcceptance, engineDigest,
  expiredSend, frozenRequest, handle, holdAdmissionConflict, holdExpiredSend, lockRun, lockTask, openReview,
  recordAcceptanceResponse, sameDispatchAttempt, SEND_LEASE_EXPIRED, SEND_LEASE_MS, sendingWithinLease,
  stopSettledCheck, terminal, unresolved, UUID, type FrozenRequest } from './discovery-dispatch-state.js';
import { admissionWriteFailure, applyAdmissionObservation, observeAdmission, type AdmissionAccessCheck } from './discovery-dispatch-worker.js';
import { assertLatestSource, findMoreAttempt, moreRequestBinding,
  type CheckedMoreAction, type DiscoveryMoreAction } from './discovery-fee-more.js';
import { validDeliveryOptions, isStoredDiscoveryDeliveryTarget } from '@gain-saas/shared';
import { canonicalExecuteBody, deliveryOptions } from './routes.js';

export { cleanupBlocksDispatch, lockCleanupFence };

const conflict = (code: string) => new ConflictException({ error: { code } });
const missing = () => new NotFoundException({ error: { code: 'NOT_FOUND' } });
const invalid = () => new BadRequestException({ error: { code: 'VALIDATION_ERROR' } });
const admissionUnavailable = () => new ServiceUnavailableException({ error: { code: 'MANAGED_ADMISSION_UNAVAILABLE' } });
type Actor = Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role' | 'jti' | 'exp' | 'initialExp'>;
type ManagedSend = { role: Actor['role']; leaseUntil: Date; sessionDeadline: number; reference: string | null };
// The employee evidence check must see commits made while waiting on the
// workspace and membership locks, even under a different pool default.
const evidenceTransaction = { requireTopLevel: true, isolationLevel: 'ReadCommitted' } as const;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function responseData(body: unknown): Record<string, unknown> | undefined {
  if (typeof body !== 'object' || body === null || 'error' in body || !('data' in body)) return;
  const data = body.data;
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) return data as Record<string, unknown>;
}

function dispatchHandle(row: TaskRun) {
  if (row.dispatchState !== 'REJECTED') return handle(row);
  if (row.dispatchError === 'MANUFACTURER_NETWORK_NOT_AVAILABLE') {
    throw new BadRequestException({ error: { code: row.dispatchError } });
  }
  if (row.dispatchError === 'FORBIDDEN') throw new ForbiddenException({ error: { code: row.dispatchError } });
  const view = handle(row);
  throw new ConflictException({ error: { code: row.dispatchError, ...(view.details ? { details: view.details } : {}) } });
}

// A locked allocation is the dispatch boundary. Pausing blocks new allocations, while
// readbacks and receipts for already claimed attempts must remain available.
function inactiveTaskCode(status: string) {
  if (status === 'active') return;
  return status === 'paused' ? 'TASK_PAUSED' : 'TASK_ARCHIVED';
}

export function requireActiveTask(status: string) {
  const reason = inactiveTaskCode(status);
  if (reason) throw conflict(reason);
}

// Legacy rows store the digest of the exact outbound shape. Both historical
// flag choices must be checked without changing the stored operation identity.
export function legacyRequestHash(planId: string, canonical: ReturnType<typeof canonicalExecuteBody>) {
  return canonical.deliveryMode !== undefined || canonical.mandateVersion !== undefined
    || canonical.manufacturerNetworkRevision || canonical.deliveryTarget !== undefined || canonical.resumeRunId !== undefined
    ? createHash('sha256').update(JSON.stringify({ planId, ...canonical })).digest('hex')
    : null;
}

export function assertLegacyReplay(
  row: Pick<TaskRun, 'planId' | 'requestedBy' | 'dispatchState' | 'executionRequestSha256' | 'attemptKey' | 'taskId'>,
  taskId: string, planId: string, userId: string, attemptId: string, input: Record<string, unknown>,
) {
  if (row.dispatchState || row.requestedBy !== userId || row.taskId !== taskId.toLowerCase() ||
      row.planId !== planId.toLowerCase() || row.attemptKey !== attemptId.toLowerCase() ||
      ![true, false].some(writeAttemptId => {
        const canonical = canonicalExecuteBody({ ...input, attemptId }, { writeAttemptId, manufacturerNetwork: true, historicalReplay: true });
        return legacyRequestHash(planId, canonical) === row.executionRequestSha256;
      })) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
}

export async function lockDispatchPlan(tx: Prisma.TransactionClient, workspaceId: string, planId: string) {
  const key = 'discovery-dispatch:' + workspaceId.toLowerCase() + ':' + planId.toLowerCase();
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

function activeMember(tx: Prisma.TransactionClient, { workspaceId, userId }: Actor) {
  return tx.membership.findFirst({ where: { workspaceId, userId, status: 'active', user: { status: 'active' },
    role: { in: ['admin', 'member'] }, workspace: { status: 'ACTIVE' } }, select: { role: true } });
}

async function readLockedActiveRole(tx: Prisma.TransactionClient, { workspaceId, userId }: Actor) {
  // Share-lock all three rows so a manual read or write serializes with revocation.
  const [member] = await tx.$queryRaw<Array<{ role: Actor['role'] }>>`
    SELECT m.role FROM membership m JOIN users u ON u.id = m.user_id JOIN workspace w ON w.id = m.workspace_id
    WHERE m.workspace_id = ${workspaceId}::uuid AND m.user_id = ${userId}::uuid
      AND m.status = 'active' AND m.role IN ('admin', 'member') AND u.status = 'active' AND w.status = 'ACTIVE'
    FOR SHARE OF m, u, w`;
  return member?.role;
}

async function lockActiveRole(tx: Prisma.TransactionClient, actor: Actor) {
  const role = await readLockedActiveRole(tx, actor);
  if (!role) throw new ForbiddenException();
  return role;
}

function canClaimResume(row: TaskRun, authorized: boolean) {
  return canCheckResume(row, authorized) && !row.candidateEventId && !row.candidateRunId
    && row.misses >= 2 && row.dispatchError === 'NOT_SEEN';
}

// Call under the plan lock, after replay checks, in both dispatch modes.
// A legacy POST may have reached the engine even after the old 45s lease.
// Old failRun also recorded lost responses as FAILED without a rejection.
export async function requireIdlePlan(tx: Prisma.TransactionClient, workspaceId: string, planId: string,
  userId: string, except?: string) {
  const activeStatus = { notIn: [...terminal] };
  const other = await tx.taskRun.findFirst({ where: { workspaceId, planId, ...(except ? { id: { not: except } } : {}), OR: [
    { dispatchState: { in: unresolved } },
    { dispatchState: 'CONFIRMED', status: activeStatus },
    { dispatchState: 'LATE_ACCEPTED', review: { lateEngineStatus: activeStatus } },
    { dispatchState: null, status: activeStatus },
    { dispatchState: null, engineRunId: null, trigger: 'manual', status: 'FAILED', dispatchError: null },
  ] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, taskId: true, requestedBy: true, engineRunId: true, dispatchState: true } });
  if (!other) {
    if (await tx.idempotencyRecord.findFirst({ where: {
      workspaceId, scope: standaloneScope(planId), responseStatus: 409,
    }, select: { id: true } })) throw conflict('DISCOVERY_DISPATCH_PENDING');
    return;
  }
  if (!other.dispatchState && !other.engineRunId) {
    throw new ConflictException({ error: { code: 'DISCOVERY_DISPATCH_PENDING',
      ...(other.requestedBy === userId ? { details: { taskId: other.taskId, taskRunId: other.id } } : {}) } });
  }
  throw conflict('DISCOVERY_EXECUTION_IN_PROGRESS');
}

export async function lockIntentKey(tx: Prisma.TransactionClient, workspaceId: string, key: string) {
  const lock = 'discovery-intent:' + workspaceId.toLowerCase() + ':' + key.toLowerCase();
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
}

// Both entry points serialize on the plan. A taskRef changes the request
// binding, so a standalone receipt can never be replayed as a task run.
async function requireTaskKey(tx: Prisma.TransactionClient, workspaceId: string, planId: string, key: string) {
  const receipt = await tx.idempotencyRecord.findUnique({
    where: { workspaceId_scope_key: { workspaceId, scope: standaloneScope(planId), key: key.toLowerCase() } },
    select: { responseStatus: true },
  });
  if (receipt) throw conflict(receipt.responseStatus === 409 ? 'DISCOVERY_DISPATCH_PENDING' : 'TASK_ATTEMPT_REQUEST_CONFLICT');
}

export async function lockTaskPlan(tx: Prisma.TransactionClient, workspaceId: string, planId: string, key?: string | null) {
  if (key) await lockIntentKey(tx, workspaceId, key);
  await lockDispatchPlan(tx, workspaceId, planId);
  if (key) await requireTaskKey(tx, workspaceId, planId, key);
}

@Injectable()
export class DiscoveryDispatchService {
  private readonly logger = new Logger(DiscoveryDispatchService.name);
  private readonly hashes: IdempotencyService;
  constructor(private readonly prisma: PrismaService, private readonly engine: EngineHttp,
    @Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.hashes = new IdempotencyService(prisma);
  }

  private requireResumeProtocol(workspaceId: string, frozen: FrozenRequest) {
    if (frozen.body.confirmationId) {
      if (!isManagedDiscoveryEnabled(this.config, workspaceId)) throw conflict('DISPATCH_RESUME_DISABLED');
    } else if (isStrictDiscoveryWorkspace(this.config, workspaceId)) {
      throw conflict('CONFIRMATION_REQUIRED');
    }
    if (frozen.body.manufacturerNetworkRevision && !this.config.ENGINE_MANUFACTURER_NETWORK_ENABLED) {
      throw conflict('DISPATCH_RESUME_DISABLED');
    }
  }

  async get(tenant: Actor, taskId: string, id: string) {
    if (!UUID.test(taskId) || !UUID.test(id)) throw invalid();
    return this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      const run = await tx.taskRun.findFirst({ where: { id, taskId, workspaceId: tenant.workspaceId }, include: { review: true, task: { select: { status: true } } } });
      if (!run) throw missing();
      const snapshot = run.dispatchSnapshot as unknown as FrozenRequest | null;
      const managed = !!snapshot?.planIcpId;
      return { ...handle(run), canResume: this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED
        && (managed ? isManagedDiscoveryEnabled(this.config, tenant.workspaceId) : !isStrictDiscoveryWorkspace(this.config, tenant.workspaceId))
        && run.requestedBy === tenant.userId && canClaimResume(run, !!run.review?.authorizedAt && !run.review.closedAt)
        && (this.config.ENGINE_MANUFACTURER_NETWORK_ENABLED || !snapshot?.body?.manufacturerNetworkRevision)
        && run.task.status === 'active'
        && await canSendDiscoveryRun(tx, run, snapshot?.body?.confirmationId, this.hashes)
        && !await cleanupBlocksDispatch(tx, run.workspaceId, run.createdAt) };
    }, isManagedDiscoveryEnabled(this.config, tenant.workspaceId) ? evidenceTransaction : undefined);
  }

  async replayMore(tenant: Actor, taskId: string, action: DiscoveryMoreAction) {
    return this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      if (!await activeMember(tx, tenant)) throw new ForbiddenException();
      const prior = await findMoreAttempt(tx, this.hashes, tenant, taskId, action,
        !isStrictDiscoveryWorkspace(this.config, tenant.workspaceId));
      if (!prior) return null;
      return { data: { ...dispatchHandle(prior.run), replayed: true },
        more: { sourceRunId: prior.sourceRunId, resultVersion: action.resultVersion } };
    });
  }

  async start(tenant: Actor, taskId: string, planId: string, input: Record<string, unknown>, more?: CheckedMoreAction) {
    const startedAt = new Date();
    if (!isUuid(taskId) || !isUuid(planId) || !input || typeof input !== 'object' || Array.isArray(input)
      || (Object.hasOwn(input, 'planId') && (!isUuid(input.planId) || input.planId.toLowerCase() !== planId.toLowerCase()))) throw invalid();
    const { workspaceId, userId } = tenant;
    const key = input.attemptId;
    const confirmation = input.confirmationId;
    const managed = Object.hasOwn(input, 'confirmationId');
    if ((key !== undefined && !isUuid(key)) || (managed && (!isUuid(confirmation) || !isUuid(key)))
      || ['confirmationAttemptId', 'seenScopeDigest', 'action'].some(field => Object.hasOwn(input, field))) throw invalid();
    const deliveryTarget = input.deliveryTarget;
    if (!validDeliveryOptions(input) || (deliveryTarget !== undefined && !isStoredDiscoveryDeliveryTarget(deliveryTarget))) throw invalid();
    const options = deliveryOptions(input);
    const resumeRunId = input.resumeRunId;
    if (more) {
      if (!isUuid(resumeRunId) || more.actionId !== key || more.deliveryTarget !== deliveryTarget
        || (more.resumeRunId !== undefined && more.resumeRunId !== resumeRunId)) throw invalid();
      if (!managed && isStrictDiscoveryWorkspace(this.config, workspaceId)) throw conflict('CONFIRMATION_REQUIRED');
    } else if (resumeRunId !== undefined) throw invalid();
    if ((managed || this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED) && Object.keys(input)
      .some(field => !['planId', 'attemptId', 'manufacturerNetworkRevision', 'confirmationId', 'deliveryTarget', 'resumeRunId', 'deliveryMode', 'mandateVersion'].includes(field))) throw invalid();
    const revision = input.manufacturerNetworkRevision;
    if (revision !== undefined && revision !== 'manufacturer-network/v1' && revision !== 'manufacturer-network/v2') throw invalid();
    const clientKey = typeof key === 'string' ? key : null;
    const confirmationId = isUuid(confirmation) ? confirmation.toLowerCase() : null;
    const strict = isStrictDiscoveryWorkspace(this.config, workspaceId);
    const findManagedAttempt = async (tx: Prisma.TransactionClient) => {
      if (more) return (await findMoreAttempt(tx, this.hashes, tenant, taskId, more))?.run ?? null;
      const prior = await tx.taskRun.findFirst({ where: { workspaceId, attemptKey: clientKey } });
      if (prior) {
        if (prior.requestedBy !== userId || prior.taskId !== taskId.toLowerCase()
          || prior.planId !== planId.toLowerCase() || !prior.dispatchState) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
        const frozen = frozenRequest(prior);
        if (frozen.body.confirmationId?.toLowerCase() !== confirmationId
          || frozen.body.manufacturerNetworkRevision !== revision
          || frozen.body.deliveryTarget !== deliveryTarget
          || frozen.body.deliveryMode !== options.deliveryMode || frozen.body.mandateVersion !== options.mandateVersion
          || frozen.body.resumeRunId !== resumeRunId) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
        return prior;
      }
      if (await tx.taskRun.findFirst({ where: { workspaceId, id: clientKey! }, select: { id: true } })) {
        throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
      }
      return null;
    };
    const taskRunId = randomUUID();
    let preflight: { role: Actor['role']; planIcpId: string; body: FrozenRequest['body']; evidence: unknown } | undefined;
    const rejected = revision !== undefined && !this.config.ENGINE_MANUFACTURER_NETWORK_ENABLED;
    if (confirmationId && clientKey) {
      const pending = await this.prisma.withWorkspace(workspaceId, async tx => {
        const member = await activeMember(tx, tenant);
        if (!member) throw new ForbiddenException();
        const prior = await findManagedAttempt(tx);
        if (prior) return { prior } as const;
        if (deliveryTarget === 1000) throw invalid();
        // Avoid a needless engine preview. Recheck under the lock on allocation.
        await requireTaskKey(tx, workspaceId, planId, clientKey);
        const task = await tx.acquisitionTask.findFirst({ where: { workspaceId, id: taskId } });
        if (!task) throw missing();
        requireActiveTask(task.status);
        if (await cleanupBlocksDispatch(tx, workspaceId, task.createdAt)) throw conflict('WORKSPACE_PURGING');
        return { task, role: member.role as Actor['role'] } as const;
      });
      if (pending.prior) return { ...dispatchHandle(pending.prior), replayed: true };
      if (!isManagedDiscoveryEnabled(this.config, workspaceId)) throw admissionUnavailable();
      try {
        const actor = { ...tenant, role: pending.role };
        const planIcpId = await this.readPlanIcp(actor, planId);
        if (!planIcpId) throw admissionUnavailable();
        if (pending.task.icpId && pending.task.icpId !== planIcpId) throw conflict('ICP_PRODUCT_SCOPE_INVALIDATED');
        const body: FrozenRequest['body'] = { attemptId: clientKey.toLowerCase(), confirmationId,
          taskRef: { taskId: pending.task.id, taskRunId },
          ...(revision ? { manufacturerNetworkRevision: revision } : {}),
          ...options,
          ...(deliveryTarget === undefined ? {} : { deliveryTarget }),
          ...(resumeRunId === undefined ? {} : { resumeRunId }),
        };
        const evidence = rejected ? undefined : await this.verifyExecutionPreview(actor,
          { workspaceId, requestedBy: userId, planId, planIcpId, body });
        preflight = { role: pending.role, planIcpId, body, evidence };
      } catch (error) {
        // A competing device may have committed its own candidate while we were in preflight.
        const winner = await this.prisma.withWorkspace(workspaceId, async tx => {
          if (!await activeMember(tx, tenant)) throw new ForbiddenException();
          return findManagedAttempt(tx);
        });
        if (winner) return { ...dispatchHandle(winner), replayed: true };
        throw error;
      }
    }
    const allocated = await this.prisma.withWorkspace(workspaceId, async tx => {
      if (preflight) {
        await lockCleanupFence(tx, workspaceId);
        await lockEmployeeDiscoveryWorkspace(tx, workspaceId);
      }
      await lockTaskPlan(tx, workspaceId, planId, clientKey);
      await lockTask(tx, workspaceId, taskId);
      const task = await tx.acquisitionTask.findFirst({ where: { workspaceId, id: taskId } });
      if (!task) throw missing();
      const binding = { workspaceId, taskId, planId, requestedBy: userId };
      let prior: TaskRun | null = null;
      let confirmed: Awaited<ReturnType<typeof requireEmployeeConfirmation>> | undefined;
      if (preflight) {
        const role = await lockActiveRole(tx, tenant);
        prior = await findManagedAttempt(tx);
        if (prior) return { run: prior, send: false } as const;
        if (role !== preflight.role || !confirmationId || !await discoveryExecutionCurrent(tx, {
          ...binding, confirmationId, newAllocation: true,
        })) throw new ForbiddenException();
        if (await cleanupBlocksDispatch(tx, workspaceId, task.createdAt)) throw conflict('WORKSPACE_PURGING');
        if (task.icpId && task.icpId !== preflight.planIcpId) throw conflict('ICP_PRODUCT_SCOPE_INVALIDATED');
        // An existing attempt above returns its receipt without creating a
        // new grant. Only an actual allocation may bind the original evidence.
        if (!rejected) confirmed = await requireEmployeeConfirmation(tx, tenant, planId, preflight.evidence, startedAt, this.hashes, taskRunId);
      } else if (clientKey) {
        prior = await tx.taskRun.findFirst({ where: { workspaceId, taskId, attemptKey: clientKey } });
      } else {
        const [match] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM task_run WHERE workspace_id=${workspaceId}::uuid AND task_id=${taskId}::uuid
          AND plan_id=${planId}::uuid AND requested_by=${userId}::uuid
          AND dispatch_snapshot#>>'{body,manufacturerNetworkRevision}' IS NOT DISTINCT FROM ${revision ?? null}::text
          AND dispatch_snapshot#>>'{body,deliveryTarget}' IS NOT DISTINCT FROM ${deliveryTarget === undefined ? null : String(deliveryTarget)}::text
          AND dispatch_snapshot#>>'{body,resumeRunId}' IS NOT DISTINCT FROM ${resumeRunId?.toLowerCase() ?? null}::text
          AND dispatch_snapshot#>>'{body,deliveryMode}' IS NOT DISTINCT FROM ${options.deliveryMode ?? null}::text
          AND dispatch_snapshot#>>'{body,mandateVersion}' IS NOT DISTINCT FROM ${options.mandateVersion?.toString() ?? null}::text
          AND dispatch_snapshot#>>'{body,confirmationId}' IS NULL
          AND (dispatch_state IS NOT NULL OR execution_request_sha256 IS NULL)
          ORDER BY created_at DESC, id DESC LIMIT 1`;
        if (match) prior = await tx.taskRun.findUnique({ where: { id: match.id, workspaceId } });
      }
      if (prior && prior.dispatchState) {
        const frozen = frozenRequest(prior);
        if (frozen.body.confirmationId || prior.requestedBy !== userId || frozen.planId.toLowerCase() !== planId.toLowerCase()
          || frozen.body.manufacturerNetworkRevision !== input.manufacturerNetworkRevision
          || frozen.body.deliveryTarget !== deliveryTarget
          || frozen.body.deliveryMode !== options.deliveryMode || frozen.body.mandateVersion !== options.mandateVersion
          || frozen.body.resumeRunId !== resumeRunId) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
        return { run: prior, send: false } as const;
      }
      if (prior && !clientKey && (this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED || strict)) return { run: prior, send: false } as const;
      if (prior && clientKey) {
        assertLegacyReplay(prior, taskId, planId, userId, clientKey, input);
        return { run: prior, send: false } as const;
      }
      if (!preflight && !prior && clientKey && await tx.taskRun.findFirst({ where: {
        workspaceId, OR: [{ attemptKey: clientKey }, { id: clientKey }],
      }, select: { id: true } })) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
      if (deliveryTarget === 1000) throw invalid();
      if (!managed && strict) throw conflict('CONFIRMATION_REQUIRED');
      const pending = await tx.taskRun.findFirst({ where: { workspaceId, planId, dispatchState: { in: unresolved } } });
      if (pending) throw new ConflictException({ error: { code: 'DISCOVERY_DISPATCH_PENDING',
        ...(pending.requestedBy === userId ? { details: { taskId: pending.taskId, taskRunId: pending.id } } : {}) } });
      if (!this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED) return null;
      requireActiveTask(task.status);
      if (more && resumeRunId) {
        // A prior confirmation alone cannot establish that this particular
        // source was allocated to the same uninterrupted appointment.
        const source = await assertLatestSource(tx, binding, resumeRunId, more, managed);
        if (managed && (!confirmed || source.dispatchState !== 'CONFIRMED'
          || await employeeDiscoveryRunReference(tx, source, this.hashes) !== confirmed.reference)) {
          throw new ForbiddenException({ error: { code: 'FORBIDDEN' } });
        }
      }
      await requireIdlePlan(tx, workspaceId, planId, userId);
      if (!clientKey && await tx.taskRun.count({ where: { ...binding, dispatchState: null } })) {
        throw conflict('DISPATCH_EXPLICIT_KEY_REQUIRED');
      }
      const attemptKey = clientKey ?? randomUUID();
      const id = taskRunId;
      // Freeze the requested supported revision even when the local feature gate rejects it before any POST.
      const body = preflight?.body ?? {
        ...canonicalExecuteBody({ ...input, attemptId: attemptKey }, {
          writeAttemptId: this.config.ENGINE_RETRY_ATTEMPT_ID_ENABLED || this.config.ENGINE_DISCOVER_ATTEMPT_ID_ENABLED,
          manufacturerNetwork: true,
        }),
        taskRef: { taskId: task.id, taskRunId: id },
      };
      const previous = await tx.taskRun.findFirst({ where: { workspaceId, taskId, planId }, orderBy: { attempt: 'desc' } });
      const last = await tx.taskRun.aggregate({ where: { workspaceId, taskId }, _max: { attempt: true } });
      const allocatedAt = new Date();
      const until = rejected ? null : new Date(allocatedAt.getTime() + SEND_LEASE_MS);
      const engineRequestSha256 = engineDigest(workspaceId, userId, planId, body);
      const continuation = more && confirmed ? moreRequestBinding(this.hashes, engineRequestSha256, more) : null;
      const run = await tx.taskRun.create({ data: { id, ...binding, trigger: 'manual', attemptKey, attempt: (last._max.attempt ?? 0) + 1,
        rerunOf: previous?.id, dispatchState: rejected ? 'REJECTED' : 'DISPATCHING',
        ...(rejected ? { status: 'FAILED', finishedAt: new Date(), dispatchError: 'MANUFACTURER_NETWORK_NOT_AVAILABLE' } : {}),
        dispatchSnapshot: { workspaceId, requestedBy: userId, planId, body, ...(preflight ? { planIcpId: preflight.planIcpId } : {}) },
        ...(continuation ? { executionRequestSha256: continuation.digest } : {}),
        engineRequestSha256, leaseUntil: until, nextCheckAt: until,
        verifySince: rejected ? null : allocatedAt } });
      if (confirmed) await recordEmployeeDiscoveryRun(tx, run, confirmed);
      await tx.auditLog.create({ data: { realm: 'tenant', actorId: userId, workspaceId, action: 'acquisition.task_run.start',
        target: id, ...(continuation ? { detail: continuation.detail } : {}) } });
      if (confirmed && !(confirmed.deadline > Date.now())) throw new ForbiddenException();
      return { run, send: !rejected, role: preflight?.role ?? tenant.role };
    }, preflight ? evidenceTransaction : { requireTopLevel: true });
    if (!allocated) return null;
    const run = allocated.send ? await this.sendOnce({ ...tenant, role: allocated.role }, allocated.run, undefined, startedAt) : allocated.run;
    return { ...dispatchHandle(run), replayed: !allocated.send };
  }

  private async readPlanIcp(tenant: Actor, planId: string, managed = true) {
    const context = await this.engine.call(tenant, 'GET', '/query-plans/' + planId + '/execution-context', {
      timeoutMs: 5_000, redirect: 'error', cache: 'no-store',
    }).catch(() => null);
    const plan = responseData(context?.body);
    if (context?.status !== 200 || !isUuid(plan?.id) || plan.id.toLowerCase() !== planId.toLowerCase()
      || (plan.status !== 'READY' && plan.status !== 'EXECUTED')) return;
    if (isUuid(plan.icpId)) return plan.icpId.toLowerCase();
    // The old recovery contract used only plan identity and status.
    if (!managed) return null;
  }

  private async verifyExecutionPreview(tenant: Actor, frozen: FrozenRequest) {
    const preview = await this.engine.previewManagedDiscovery(tenant, frozen).catch(() => null);
    if (preview && [400, 401, 403, 404, 409, 503].includes(preview.status)) {
      throw this.engine.clientException(preview.status, preview.body, preview.headers);
    }
    const data = responseData(preview?.body);
    // The replay branch of the engine preview already has a run. It cannot authorize a new POST.
    if (preview?.status !== 200 || !isUuid(data?.confirmationId)
      || data.confirmationId.toLowerCase() !== frozen.body.confirmationId?.toLowerCase()
      || 'runId' in data || 'status' in data || typeof data.queryCount !== 'number'
      || !Number.isSafeInteger(data.queryCount) || data.queryCount < 1
      || !Array.isArray(data.sourceDegradations)
      || !data.sourceDegradations.every(code => typeof code === 'string' && /^[a-z0-9_-]{1,80}$/.test(code))) {
      throw admissionUnavailable();
    }
    return data.employeeConfirmationEvidence;
  }

  async resume(tenant: Actor, taskId: string, id: string, input: Record<string, unknown>) {
    if (!UUID.test(taskId) || !UUID.test(id) || typeof input?.operationKey !== 'string' || !UUID.test(input.operationKey)
      || !Number.isSafeInteger(input.expectedVersion) || (input.expectedVersion as number) < 0 || Object.keys(input).some(k => !['operationKey','expectedVersion'].includes(k))) throw invalid();
    if (!this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED) throw conflict('DISPATCH_RESUME_DISABLED');
    const op = input.operationKey.toLowerCase();
    const expectedVersion = input.expectedVersion as number;
    const { workspaceId, userId } = tenant;
    const authorize = (tx: Prisma.TransactionClient) => lockActiveRole(tx, tenant);
    const preview = await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await authorize(tx);
      return tx.taskRun.findFirst({
        where: { id, workspaceId, taskId, requestedBy: userId }, include: { review: true, task: true },
      });
    });
    if (!preview) throw missing();
    if (preview.resumeKey === op || preview.dispatchState === 'REJECTED') return dispatchHandle(preview);
    if (preview.dispatchVersion !== expectedVersion
      || !canCheckResume(preview, !!preview.review?.authorizedAt && !preview.review.closedAt)) throw conflict('DISPATCH_RESUME_UNAVAILABLE');
    const frozen = frozenRequest(preview);
    const managed = !!frozen.body.confirmationId;
    const reload = () => this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await authorize(tx);
      return tx.taskRun.findFirstOrThrow({ where: { id, workspaceId, taskId, requestedBy: userId } });
    });
    const didFinish = (row: TaskRun) => row.resumeKey === op || row.dispatchState === 'REJECTED'
      || row.dispatchState === 'CONFIRMED' || row.dispatchState === 'LATE_ACCEPTED';
    const outcome = await observeAdmission(this.engine, preview);
    if (!('reason' in outcome)) {
      let row: TaskRun | null;
      try { row = await applyAdmissionObservation(this.prisma, preview, outcome, { manual: true, authorize }); }
      catch (error) {
        if (error instanceof ForbiddenException) throw error;
        await this.recordUnresolved(preview, admissionWriteFailure(error), { fromResume: true, authorize });
        throw conflict('DISPATCH_RESUME_UNAVAILABLE');
      }
      row ??= await reload();
      if (didFinish(row)) return dispatchHandle(row);
      throw conflict('DISPATCH_RESUME_UNAVAILABLE');
    }
    if (outcome.reason !== 'NOT_SEEN') {
      if (outcome.reason === 'BINDING_CONFLICT' || outcome.reason === 'AUTH_REJECTED') {
        await this.recordUnresolved(preview, outcome.reason, { fromResume: true, authorize });
      }
      const row = await reload();
      if (didFinish(row)) return dispatchHandle(row);
      throw conflict('DISPATCH_RESUME_UNAVAILABLE');
    }
    // A receipt can still settle after revocation. Only a fresh send
    // requires uninterrupted authority over the original allocation.
    const role = await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      if (managed) await lockEmployeeDiscoveryWorkspace(tx, workspaceId);
      const current = await authorize(tx);
      if (!await canSendDiscoveryRun(tx, preview, frozen.body.confirmationId, this.hashes)) {
        throw new ForbiddenException();
      }
      return current;
    }, managed ? evidenceTransaction : undefined);
    this.requireResumeProtocol(workspaceId, frozen);
    requireActiveTask(preview.task.status);
    if (!canClaimResume(preview, !!preview.review?.authorizedAt && !preview.review.closedAt)) {
      throw conflict('DISPATCH_RESUME_UNAVAILABLE');
    }
    // Check the live plan and original request without holding the allocation locks.
    const actor = { ...tenant, role };
    const icpId = await this.readPlanIcp(actor, frozen.planId, managed);
    let evidence: unknown;
    try {
      if (icpId === undefined || (managed && (icpId !== frozen.planIcpId
        || (preview.task.icpId && preview.task.icpId !== icpId)))) throw conflict('DISPATCH_RESUME_UNAVAILABLE');
      if (managed) evidence = await this.verifyExecutionPreview(actor, frozen);
    } catch (error) {
      const row = await reload();
      if (didFinish(row)) return dispatchHandle(row);
      throw error;
    }
    const allocation = await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockCleanupFence(tx, workspaceId);
      if (managed) await lockEmployeeDiscoveryWorkspace(tx, workspaceId);
      await lockTaskPlan(tx, workspaceId, frozen.planId, preview.attemptKey ?? preview.id);
      await lockTask(tx, workspaceId, taskId);
      await lockRun(tx, workspaceId, id);
      const currentRole = await authorize(tx);
      const row = await tx.taskRun.findFirst({ where: { id, workspaceId, taskId }, include: { task: true, review: true } });
      if (!row || row.requestedBy !== userId) throw missing();
      if (didFinish(row)) return { row, send: false } as const;
      requireActiveTask(row.task.status);
      const current = frozenRequest(row);
      this.requireResumeProtocol(workspaceId, current);
      if (managed !== !!current.body.confirmationId || !sameDispatchAttempt(row, preview) ||
          !await canSendDiscoveryRun(tx, row, current.body.confirmationId, this.hashes, { evidence })) {
        throw new ForbiddenException();
      }
      if (!canClaimResume(row, !!row.review?.authorizedAt && !row.review.closedAt) || row.dispatchVersion !== expectedVersion
        || role !== currentRole || (managed && (icpId !== current.planIcpId || (row.task.icpId && row.task.icpId !== icpId)))
        || await cleanupBlocksDispatch(tx, workspaceId, row.createdAt)
        || (await acceptanceResponse(tx, row)) !== null) throw conflict('DISPATCH_RESUME_UNAVAILABLE');
      await requireIdlePlan(tx, workspaceId, frozen.planId, userId, id);
      const now = new Date();
      const until = new Date(now.getTime() + SEND_LEASE_MS);
      const claimed = await tx.taskRun.update({ where: { id, workspaceId, dispatchVersion: expectedVersion, dispatchState: 'REVIEW', resumeKey: null },
        data: { dispatchVersion: { increment: 1 }, dispatchState: 'DISPATCHING', resumeKey: op, leaseUntil: until, nextCheckAt: until, misses: 0, verifySince: now, checkCount: 0, dispatchError: null } });
      await tx.auditLog.create({ data: { realm: 'tenant', workspaceId, actorId: userId, action: 'discovery.dispatch.resume', target: id } });
      await tx.dispatchReview.update({ where: { workspaceId_taskRunId: { workspaceId, taskRunId: id } },
        data: { closedAt: new Date(), authorizedAt: null, reviewSince: null, claimedBy: null } });
      return { row: claimed, send: true, role: currentRole } as const;
    }, managed ? evidenceTransaction : { requireTopLevel: true });
    return dispatchHandle(allocation.send ? await this.sendOnce({ ...tenant, role: allocation.role }, allocation.row, authorize) : allocation.row);
  }

  // The verification-disabled controller has no frozen dispatch snapshot.
  // Recheck its original allocation without enabling the managed protocol.
  async authorizeLegacySend(tenant: Actor, original: TaskRun, startedAt = original.createdAt) {
    const { workspaceId, userId } = tenant;
    const checked = await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockCleanupFence(tx, workspaceId);
      await lockTask(tx, workspaceId, original.taskId);
      await lockRun(tx, workspaceId, original.id);
      const row = await tx.taskRun.findFirst({
        where: { workspaceId, id: original.id, taskId: original.taskId, requestedBy: userId, trigger: 'manual',
          planId: original.planId, attemptKey: original.attemptKey, executionRequestSha256: original.executionRequestSha256,
          dispatchState: null, engineRunId: null, status: 'RUNNING', createdAt: original.createdAt },
        include: { task: { select: { status: true } } },
      });
      if (!row) throw conflict('DISCOVERY_DISPATCH_PENDING');
      const role = await readLockedActiveRole(tx, tenant);
      let denial = role && role === tenant.role ? inactiveTaskCode(row.task.status) : 'FORBIDDEN';
      if (!denial && await cleanupBlocksDispatch(tx, workspaceId, row.createdAt)) denial = 'WORKSPACE_PURGING';
      const sessionDeadline = !denial && await personalSessionDeadline(tx, tenant, startedAt);
      if (role && sessionDeadline) return { role, sessionDeadline } as const;
      denial ??= 'FORBIDDEN';
      await this.recordLegacyDenial(tx, row, denial);
      return { denial } as const;
    }, { requireTopLevel: true });
    if (checked.denial === 'FORBIDDEN') throw new ForbiddenException({ error: { code: checked.denial } });
    if (checked.denial) throw conflict(checked.denial);
    if (!checked.role) throw new ForbiddenException();
    return checked;
  }

  private async recordLegacyDenial(tx: Prisma.TransactionClient, row: TaskRun, reason: string) {
    const { workspaceId, id } = row;
    await tx.taskRun.update({ where: { workspaceId, id },
      data: { status: 'FAILED', dispatchError: 'LEGACY_NOT_SENT', finishedAt: new Date() } });
    await tx.auditLog.create({ data: {
      realm: 'tenant', workspaceId, actorId: row.requestedBy, action: 'discovery.dispatch.not_sent',
      target: id, detail: { reason, resumed: false },
    } });
  }

  // Expiry after commit or while signing is a proven local refusal. Never
  // overwrite a receipt or a competing worker's newer dispatch version.
  async rejectExpiredSend(original: TaskRun, reason: 'FORBIDDEN' | typeof SEND_LEASE_EXPIRED = 'FORBIDDEN'): Promise<never> {
    const { workspaceId, id } = original;
    await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockCleanupFence(tx, workspaceId);
      await lockTask(tx, workspaceId, original.taskId);
      await lockRun(tx, workspaceId, id);
      const row = await tx.taskRun.findFirst({ where: { workspaceId, id } });
      if (!row || !sameDispatchAttempt(row, original)) return;
      if (row.dispatchVersion !== original.dispatchVersion) {
        // A worker can already have placed the same expired send on hold.
        // Record the sender's evidence without reclaiming or reopening it.
        if (row.dispatchVersion === original.dispatchVersion + 1 && row.dispatchState === 'REVIEW' &&
            row.dispatchError === SEND_LEASE_EXPIRED && !await tx.auditLog.findFirst({ where: {
              workspaceId, realm: 'tenant', target: id, action: 'discovery.dispatch.not_sent',
              detail: { path: ['dispatchVersion'], equals: original.dispatchVersion },
            }, select: { id: true } })) await this.auditNotSent(tx, original, reason);
        return;
      }
      if (row.dispatchState === 'DISPATCHING') await this.recordSendDenial(tx, row, reason);
      else if (!row.dispatchState && !row.engineRunId && row.status === 'RUNNING') {
        await this.recordLegacyDenial(tx, row, 'FORBIDDEN');
      }
    }, { requireTopLevel: true });
    if (reason === SEND_LEASE_EXPIRED) throw conflict(reason);
    throw new ForbiddenException({ error: { code: 'FORBIDDEN' } });
  }

  private async sendOnce(tenant: Actor, original: TaskRun, authorize?: AdmissionAccessCheck,
    startedAt = original.createdAt) {
    const frozen = frozenRequest(original);
    const { workspaceId, id } = original;
    type Stopped = { denial: string } | { row: TaskRun };
    const checkSend = () => this.prisma.withWorkspace(workspaceId, async (tx): Promise<
      Stopped | { send: ManagedSend }
    > => {
      await lockCleanupFence(tx, workspaceId);
      if (frozen.body.confirmationId) await lockEmployeeDiscoveryWorkspace(tx, workspaceId);
      await lockTask(tx, workspaceId, original.taskId);
      await lockRun(tx, workspaceId, id);
      const role = await readLockedActiveRole(tx, tenant);
      const row = await tx.taskRun.findFirstOrThrow({
        where: { workspaceId, id, taskId: original.taskId, requestedBy: tenant.userId },
        include: { task: { select: { status: true, icpId: true } } },
      });
      if (row.dispatchState !== 'DISPATCHING' || row.dispatchVersion !== original.dispatchVersion ||
        !sameDispatchAttempt(row, original) || row.leaseUntil?.getTime() !== original.leaseUntil?.getTime()) {
        return role ? { row } : { denial: 'FORBIDDEN' };
      }
      const leaseUntil = row.leaseUntil;
      let denial: string | undefined = role ? inactiveTaskCode(row.task.status) : 'FORBIDDEN';
      const reference = !denial && frozen.body.confirmationId
        ? await managedSendReference(tx, row, frozen.body.confirmationId, this.hashes) : null;
      if (!denial && frozen.body.confirmationId && !reference) denial = 'FORBIDDEN';
      if (!denial && frozen.body.confirmationId && row.task.icpId && row.task.icpId !== frozen.planIcpId) {
        denial = 'ICP_PRODUCT_SCOPE_INVALIDATED';
      }
      if (!denial && await cleanupBlocksDispatch(tx, workspaceId, row.createdAt)) denial = 'WORKSPACE_PURGING';
      // Acknowledgements may settle after logout. Only a fresh POST needs
      // the exact initiating session, including on an explicit resume.
      const issuingActor = frozen.body.confirmationId
        ? { ...tenant, exp: Math.min(tenant.initialExp ?? tenant.exp, tenant.exp) } : tenant;
      const sessionDeadline = !denial && role === tenant.role && await personalSessionDeadline(tx, issuingActor, startedAt);
      if (!sessionDeadline) denial ??= 'FORBIDDEN';
      if (sessionDeadline && role && leaseUntil && Math.floor(leaseUntil.getTime() / 1000) > Math.floor(Date.now() / 1000)) {
        return { send: { role, leaseUntil, sessionDeadline, reference } };
      }
      denial ??= SEND_LEASE_EXPIRED;
      await this.recordSendDenial(tx, row, denial);
      return { denial };
    }, frozen.body.confirmationId ? evidenceTransaction : { requireTopLevel: true });
    const stopped = (decision: Stopped) => {
      if ('row' in decision) return decision.row;
      if (decision.denial === 'FORBIDDEN') throw new ForbiddenException({ error: { code: decision.denial } });
      throw conflict(decision.denial);
    };
    const checked = await checkSend();
    if (!('send' in checked)) return stopped(checked);
    const managed = frozen.body.confirmationId ? checked.send : undefined;
    let interrupted: Stopped | undefined;
    const beforeSend = async () => {
      const current = await checkSend();
      if ('send' in current) {
        const { reference, sessionDeadline } = current.send;
        return reference && reference === managed?.reference ? { reference, sessionDeadline } : null;
      }
      // The denial has already been recorded or a newer receipt won.
      interrupted = current;
      return null;
    };
    let response: Awaited<ReturnType<EngineHttp['call']>> | undefined;
    try {
      checkDispatchDeadline(checked.send.sessionDeadline, checked.send.leaseUntil);
      response = managed
        ? await this.engine.executeManagedDiscovery({ ...tenant, role: managed.role }, frozen, managed.leaseUntil, managed.sessionDeadline, beforeSend)
        : await this.engine.call({ ...tenant, role: checked.send.role, userId: frozen.requestedBy }, 'POST',
        '/query-plans/' + frozen.planId + '/execute', { body: frozen.body, sessionDeadline: checked.send.sessionDeadline,
          leaseUntil: checked.send.leaseUntil, redirect: 'error', cache: 'no-store' });
    } catch (error) {
      if (interrupted) return stopped(interrupted);
      if (error instanceof DispatchSessionExpired) return this.rejectExpiredSend(original);
      if (error instanceof DispatchLeaseExpired) return this.rejectExpiredSend(original, SEND_LEASE_EXPIRED);
      this.logger.warn('寻源受理回执未确认，将核对原请求');
    }
    const reload = () => this.prisma.withWorkspace(workspaceId, async tx => {
      if (authorize) await lockFollowupProjection(tx, workspaceId);
      await authorize?.(tx);
      return tx.taskRun.findFirstOrThrow({ where: { workspaceId, id, requestedBy: original.requestedBy, taskId: original.taskId } });
    });
    let current = original;
    if (response?.status === 202) {
      // Keep the receipt for the already sent POST even if the operator can no longer see it.
      const saved = await this.saveAcceptanceResponse(original, responseData(response.body));
      if (!saved) {
        // Protect the already sent request independently of the caller's right to view it.
        const held = await this.recordUnresolved(original, 'BINDING_CONFLICT', { auditUnavailable: true }).catch(() => {
          this.logger.error('寻源受理回执及冲突状态均未能确认写入 ' + id);
          throw admissionUnavailable();
        });
        return authorize ? reload() : held;
      }
      current = saved;
      // Persisting a receipt does not grant the sender a lookup after worker takeover.
      if (!sendingWithinLease(current, new Date()) || !sameDispatchAttempt(current, original) || !canHoldAdmissionConflict(current)
        || current.dispatchError === 'BINDING_CONFLICT') return authorize ? reload() : current;
    } else if (!managed && !sendingWithinLease(original, new Date())) {
      // A POST that outlived its lease without a receipt cannot take over the held lookup.
      return this.recordUnresolved(original, 'LOOKUP_UNAVAILABLE', { authorize });
    }
    const outcome = await observeAdmission(this.engine, current);
    if ('reason' in outcome) {
      // Only the worker's spaced lookups count toward operator-authorized recovery.
      return this.recordUnresolved(current, outcome.reason === 'NOT_SEEN' ? 'LOOKUP_UNAVAILABLE' : outcome.reason, { authorize });
    }
    let row: TaskRun | null;
    try { row = await applyAdmissionObservation(this.prisma, current, outcome, { authorize }); }
    catch (error) {
      if (error instanceof ForbiddenException) throw error;
      return this.recordUnresolved(current, admissionWriteFailure(error), { authorize });
    }
    if (row) return row;
    // A completion event may advance the version during the live sender's GET.
    // Keep its candidate and arrange a fresh lookup if the send is still unresolved.
    return current.dispatchState === 'DISPATCHING'
      ? this.recordUnresolved(current, 'LOOKUP_UNAVAILABLE', { authorize }) : reload();
  }

  /** The caller holds the run lock and has not issued this send. */
  private async recordSendDenial(tx: Prisma.TransactionClient, row: TaskRun, reason: string) {
    const { workspaceId, id, dispatchVersion } = row;
    const receipt = await acceptanceResponse(tx, row);
    const at = new Date();
    const where = { workspaceId, id, dispatchVersion };
    if (row.dispatchError === 'BINDING_CONFLICT' || receipt === false) {
      await holdAdmissionConflict(tx, row);
    } else if (row.resumeKey || receipt || row.candidateEventId || row.candidateRunId || row.engineRunId) {
      // The current send never left, but an earlier attempt can still have a result.
      await tx.taskRun.update({ where, data: {
        dispatchState: 'VERIFYING', dispatchError: 'LOOKUP_UNAVAILABLE',
        leaseUntil: null, nextCheckAt: at, dispatchVersion: { increment: 1 },
      } });
    } else if (!frozenRequest(row).body.confirmationId) {
      // Legacy snapshots cannot carry managed rejection details. Preserve
      // the original attempt for review without scheduling another send.
      const hold = reason === 'FORBIDDEN' ? 'AUTH_REJECTED' : reason;
      await openReview(tx, row, hold, true);
      await tx.taskRun.update({ where, data: {
        dispatchState: 'REVIEW', dispatchError: hold, misses: 0,
        leaseUntil: null, nextCheckAt: null, dispatchVersion: { increment: 1 },
      } });
    } else {
      await tx.taskRun.update({ where, data: {
        dispatchState: 'REJECTED', status: 'FAILED', finishedAt: at, dispatchError: reason,
        dispatchRejectionDetails: { category: reason, missingMarkets: [], missingSources: [] },
        leaseUntil: null, nextCheckAt: null, dispatchVersion: { increment: 1 },
      } });
    }
    await this.auditNotSent(tx, row, reason);
  }

  private async auditNotSent(tx: Prisma.TransactionClient, row: TaskRun, reason: string) {
    await tx.auditLog.create({ data: {
      realm: 'tenant', workspaceId: row.workspaceId, actorId: row.requestedBy, action: 'discovery.dispatch.not_sent',
      target: row.id, detail: { reason, resumed: row.resumeKey !== null, dispatchVersion: row.dispatchVersion },
    } });
  }

  private async saveAcceptanceResponse(original: TaskRun, data: unknown) {
    const { workspaceId, id } = original;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.withWorkspace(workspaceId, async tx => {
          await lockFollowupProjection(tx, workspaceId);
          await lockRun(tx, workspaceId, id);
          const row = await tx.taskRun.findFirstOrThrow({ where: { workspaceId, id } });
          if (!sameDispatchAttempt(row, original)) return row;
          const accepted = await recordAcceptanceResponse(tx, row, data);
          if (accepted === null) return row;
          if (!accepted) return holdAdmissionConflict(tx, row);
          if ('conflict' in accepted) return holdAdmissionConflict(tx, row, accepted.conflict);
          if (row.dispatchError === 'BINDING_CONFLICT') return row;
          // Check the new evidence even when another process owns the lookup.
          if (await conflictsWithRunBinding(tx, row, accepted.runId, !!frozenRequest(row).body.confirmationId)) {
            return holdAdmissionConflict(tx, row, { observed: accepted });
          }
          if (row.dispatchState !== 'DISPATCHING' && row.dispatchError !== SEND_LEASE_EXPIRED) return row;
          // The sender owns the first lookup after a persisted 202. A completion event
          // may clear leaseUntil, so keep the same verifySince fence as a live send.
          const now = new Date();
          const until = new Date(now.getTime() + SEND_LEASE_MS);
          if (row.dispatchError === SEND_LEASE_EXPIRED) {
            await tx.dispatchReview.updateMany({ where: { workspaceId, taskRunId: id, closedAt: null },
              data: { closedAt: now, authorizedAt: null, reviewSince: null, claimedBy: null } });
          }
          return tx.taskRun.update({ where: { workspaceId, id, dispatchVersion: row.dispatchVersion },
            data: { dispatchState: 'DISPATCHING', dispatchError: null, nextCheckAt: until, leaseUntil: until,
              verifySince: now, dispatchVersion: { increment: 1 } } });
        }, { requireTopLevel: true });
      } catch { /* Retry only the local receipt transaction, including an unknown commit. */ }
    }
    this.logger.error('寻源受理回执重试后仍未能确认写入，将锁定冲突 ' + id);
    return null;
  }

  private recordUnresolved(original: TaskRun, reason: string, { fromResume = false, authorize, auditUnavailable = false }: {
    fromResume?: boolean; authorize?: AdmissionAccessCheck; auditUnavailable?: boolean;
  } = {}) {
    const { workspaceId, id, dispatchVersion } = original;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await lockRun(tx, workspaceId, id);
      await authorize?.(tx);
      const row = await tx.taskRun.findFirstOrThrow({ where: { workspaceId, id,
        ...(authorize ? { requestedBy: original.requestedBy, taskId: original.taskId } : {}) } });
      if (!sameDispatchAttempt(row, original)) return row;
      if (reason === 'BINDING_CONFLICT' || row.dispatchError === 'BINDING_CONFLICT') {
        // The abandoned-row lookup reads the same unavailable audit table. Keep the
        // cancellation and closed review intact while stopping further reconciliation.
        const skipLateAudit = auditUnavailable && row.dispatchState === 'ABANDONED_UNVERIFIED';
        if (!skipLateAudit && await stopSettledCheck(tx, row, false)) return row;
        return holdAdmissionConflict(tx, row, { auditUnavailable });
      }
      if (row.dispatchError === SEND_LEASE_EXPIRED) return row;
      if (fromResume
        ? row.dispatchVersion !== dispatchVersion || !await canApplyResumeCheck(tx, row)
        : row.dispatchState !== 'DISPATCHING') return row;
      const at = new Date();
      const acceptance = await acceptanceResponse(tx, row);
      if (acceptance !== null && contradictsAcceptance(row, acceptance)) return holdAdmissionConflict(tx, row);
      if (!frozenRequest(row).body.confirmationId && acceptance === null && expiredSend(row, at)) return holdExpiredSend(tx, row);
      const alert = reason === 'AUTH_REJECTED';
      const review = alert || row.dispatchState === 'REVIEW';
      if (alert) await openReview(tx, row, reason, row.dispatchState !== 'REVIEW');
      return tx.taskRun.update({ where: { workspaceId, id, dispatchVersion: row.dispatchVersion }, data: {
        dispatchState: review ? 'REVIEW' : 'VERIFYING', dispatchError: reason,
        verifySince: row.dispatchState === 'DISPATCHING' ? at : row.verifySince ?? at,
        leaseUntil: null, nextCheckAt: at,
        misses: 0, dispatchVersion: { increment: 1 },
      } });
    });
  }
}
