import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, TaskRun } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { EngineHttp } from './engine-http.js';
import { bindAdmission, engineDigest, frozenRequest, handle, lockRun, terminal, unresolved, UUID, validStatus } from './discovery-dispatch-state.js';
import { canonicalExecuteBody } from './routes.js';

const conflict = (code: string) => new ConflictException({ error: { code } });
const missing = () => new NotFoundException({ error: { code: 'NOT_FOUND' } });
const invalid = () => new BadRequestException({ error: { code: 'VALIDATION_ERROR' } });
type Actor = Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role'>;

// A locked allocation is the dispatch boundary. Pausing blocks new allocations, while
// readbacks and receipts for already claimed attempts must remain available.
export function requireActiveTask(status: string) {
  if (status === 'active') return;
  throw conflict(status === 'paused' ? 'TASK_PAUSED' : 'TASK_ARCHIVED');
}

export async function lockDispatchPlan(tx: Prisma.TransactionClient, workspaceId: string, planId: string) {
  const key = 'discovery-dispatch:' + workspaceId.toLowerCase() + ':' + planId.toLowerCase();
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

async function cleanupBlocksResume(tx: Prisma.TransactionClient, row: TaskRun) {
  const workspaceId = row.workspaceId;
  return !!(await tx.workspacePurgeReceipt.count({ where: { workspaceId } })
    || await tx.deletionMirror.count({ where: { workspaceId, at: { gte: row.createdAt } } })
    || await tx.workspacePurgeApproval.count({ where: { workspaceId, consumedAt: null, expiresAt: { gt: new Date() } } }));
}

export async function lockIntentKey(tx: Prisma.TransactionClient, workspaceId: string, key: string) {
  const lock = 'discovery-intent:' + workspaceId.toLowerCase() + ':' + key.toLowerCase();
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
}

@Injectable()
export class DiscoveryDispatchService {
  private readonly logger = new Logger(DiscoveryDispatchService.name);
  constructor(private readonly prisma: PrismaService, private readonly engine: EngineHttp,
    @Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async get(tenant: Actor, taskId: string, id: string) {
    if (!UUID.test(taskId) || !UUID.test(id)) throw invalid();
    return this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      const run = await tx.taskRun.findFirst({ where: { id, taskId, workspaceId: tenant.workspaceId }, include: { review: true, task: { select: { status: true } } } });
      if (!run) throw missing();
      return { ...handle(run), canResume: this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED
        && run.requestedBy === tenant.userId && run.dispatchState === 'REVIEW' && !run.resumeKey
        && !!run.review?.authorizedAt && run.misses >= 2 && !run.candidateEventId && !run.engineRunId
        && run.task.status === 'active' && !await cleanupBlocksResume(tx, run) };
    });
  }

  async start(tenant: Actor, taskId: string, planId: string, input: Record<string, unknown>) {
    const { workspaceId, userId } = tenant;
    const key = input.attemptId;
    if (key !== undefined && (typeof key !== 'string' || !UUID.test(key))) throw invalid();
    const clientKey = typeof key === 'string' ? key : null;
    const allocated = await this.prisma.withWorkspace(workspaceId, async tx => {
      if (clientKey) await lockIntentKey(tx, workspaceId, clientKey);
      await lockDispatchPlan(tx, workspaceId, planId);
      await tx.$queryRaw`SELECT id FROM acquisition_task WHERE workspace_id=${workspaceId}::uuid AND id=${taskId}::uuid FOR UPDATE`;
      const task = await tx.acquisitionTask.findFirst({ where: { workspaceId, id: taskId } });
      if (!task) throw missing();
      const binding = { workspaceId, taskId, planId, requestedBy: userId };
      if (this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED &&
        Object.keys(input).some(field => !['planId','attemptId','manufacturerNetworkRevision'].includes(field))) throw invalid();
      const revision = input.manufacturerNetworkRevision;
      if (revision !== undefined && revision !== 'manufacturer-network/v1' && revision !== 'manufacturer-network/v2') throw invalid();
      let prior: TaskRun | null = null;
      if (clientKey) {
        prior = await tx.taskRun.findFirst({ where: { workspaceId, taskId, attemptKey: clientKey } });
      } else {
        const [match] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM task_run WHERE workspace_id=${workspaceId}::uuid AND task_id=${taskId}::uuid
          AND plan_id=${planId}::uuid AND requested_by=${userId}::uuid
          AND dispatch_snapshot#>>'{body,manufacturerNetworkRevision}' IS NOT DISTINCT FROM ${revision ?? null}::text
          AND (dispatch_state IS NOT NULL OR execution_request_sha256 IS NULL)
          ORDER BY created_at DESC, id DESC LIMIT 1`;
        if (match) prior = await tx.taskRun.findUnique({ where: { id: match.id, workspaceId } });
      }
      if (prior && prior.dispatchState) {
        const frozen = frozenRequest(prior);
        if (prior.requestedBy !== userId || frozen.planId.toLowerCase() !== planId.toLowerCase()
          || frozen.body.manufacturerNetworkRevision !== input.manufacturerNetworkRevision) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
        return { run: prior, send: false };
      }
      if (prior && !clientKey && this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED) return { run: prior, send: false };
      if (prior && clientKey && this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED) {
        // Historical rows have no independently proven engine fingerprint. Never dispatch them again.
        const oldHash = revision ? createHash('sha256').update(JSON.stringify({ planId, attemptId: clientKey,
          manufacturerNetworkRevision: revision })).digest('hex') : null;
        if (prior.requestedBy !== userId || prior.planId !== planId.toLowerCase() || oldHash !== prior.executionRequestSha256) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
        return { run: prior, send: false };
      }
      if (!prior && clientKey && await tx.taskRun.findFirst({ where: {
        workspaceId, OR: [{ attemptKey: clientKey }, { id: clientKey }],
      }, select: { id: true } })) throw conflict('TASK_ATTEMPT_REQUEST_CONFLICT');
      const pending = await tx.taskRun.findFirst({ where: { workspaceId, planId, dispatchState: { in: unresolved } } });
      if (pending) throw new ConflictException({ error: { code: 'DISCOVERY_DISPATCH_PENDING',
        details: { taskId: pending.taskId, taskRunId: pending.id } } });
      if (!this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED) return null;
      requireActiveTask(task.status);
      const activeStatus = { notIn: [...terminal] };
      const running = await tx.taskRun.findFirst({ where: { workspaceId, planId, OR: [
        { dispatchState: 'CONFIRMED', status: activeStatus },
        { dispatchState: 'LATE_ACCEPTED', review: { lateEngineStatus: activeStatus } },
        { dispatchState: null, status: activeStatus, engineRunId: { not: null } },
        { dispatchState: null, status: activeStatus, engineRunId: null, startedAt: { gte: new Date(Date.now() - 45_000) } },
      ] }, select: { id: true } });
      if (running) throw conflict('DISCOVERY_EXECUTION_IN_PROGRESS');
      if (!clientKey && await tx.taskRun.count({ where: { ...binding, dispatchState: null } })) {
        throw conflict('DISPATCH_EXPLICIT_KEY_REQUIRED');
      }
      const attemptKey = clientKey ?? randomUUID();
      const id = randomUUID();
      const rejected = revision !== undefined && !this.config.ENGINE_MANUFACTURER_NETWORK_ENABLED;
      // Freeze the requested supported revision even when the local feature gate rejects it before any POST.
      const canonical = canonicalExecuteBody({ ...input, attemptId: attemptKey }, {
        writeAttemptId: this.config.ENGINE_RETRY_ATTEMPT_ID_ENABLED || this.config.ENGINE_DISCOVER_ATTEMPT_ID_ENABLED,
        manufacturerNetwork: true,
      });
      const body = { ...canonical, taskRef: { taskId: task.id, taskRunId: id } };
      const previous = await tx.taskRun.findFirst({ where: { workspaceId, taskId, planId }, orderBy: { attempt: 'desc' } });
      const last = await tx.taskRun.aggregate({ where: { workspaceId, taskId }, _max: { attempt: true } });
      const until = rejected ? null : new Date(Date.now() + 45_000);
      const run = await tx.taskRun.create({ data: { id, ...binding, trigger: 'manual', attemptKey, attempt: (last._max.attempt ?? 0) + 1,
        rerunOf: previous?.id, dispatchState: rejected ? 'REJECTED' : 'DISPATCHING',
        ...(rejected ? { status: 'FAILED', finishedAt: new Date(), dispatchError: 'MANUFACTURER_NETWORK_NOT_AVAILABLE' } : {}), dispatchSnapshot: { workspaceId, requestedBy: userId, planId, body },
        engineRequestSha256: engineDigest(workspaceId, userId, planId, body), leaseUntil: until, nextCheckAt: until } });
      await tx.auditLog.create({ data: { realm: 'tenant', actorId: userId, workspaceId, action: 'acquisition.task_run.start', target: id } });
      return { run, send: !rejected };
    });
    if (!allocated) return null;
    const run = allocated.send ? await this.sendOnce(tenant, allocated.run) : allocated.run;
    if (run.dispatchState === 'REJECTED') throw new BadRequestException({ error: { code: run.dispatchError } });
    return { ...handle(run), replayed: !allocated.send };
  }

  async resume(tenant: Actor, taskId: string, id: string, input: Record<string, unknown>) {
    if (!UUID.test(taskId) || !UUID.test(id) || typeof input?.operationKey !== 'string' || !UUID.test(input.operationKey)
      || !Number.isSafeInteger(input.expectedVersion) || (input.expectedVersion as number) < 0 || Object.keys(input).some(k => !['operationKey','expectedVersion'].includes(k))) throw invalid();
    if (!this.config.DISCOVERY_DISPATCH_VERIFY_ENABLED) throw conflict('DISPATCH_RESUME_DISABLED');
    const op = input.operationKey.toLowerCase();
    const expectedVersion = input.expectedVersion as number;
    const { workspaceId, userId } = tenant;
    // Check the live plan under the original user's current engine permissions before claiming the one allowed POST.
    const preview = await this.prisma.withWorkspace(workspaceId, tx => tx.taskRun.findFirst({
      where: { id, workspaceId, taskId, requestedBy: userId }, include: { review: true, task: { select: { status: true } } },
    }));
    if (!preview) throw missing();
    if (preview.resumeKey === op) return handle(preview);
    requireActiveTask(preview.task.status);
    if (!preview.review?.authorizedAt || preview.dispatchVersion !== expectedVersion || preview.dispatchState !== 'REVIEW'
      || preview.engineRunId || preview.candidateEventId || preview.resumeKey || preview.misses < 2) {
      throw conflict('DISPATCH_RESUME_UNAVAILABLE');
    }
    const frozen = frozenRequest(preview);
    const context = await this.engine.call(tenant, 'GET', '/query-plans/' + frozen.planId + '/execution-context', {
      timeoutMs: 5_000, redirect: 'error',
    }).catch(() => null);
    const plan = (context?.body as { data?: { id?: string; status?: string } } | null)?.data;
    if (context?.status !== 200 || typeof plan?.id !== 'string' || plan.id.toLowerCase() !== preview.planId || !['READY','EXECUTED'].includes(plan?.status ?? '')) {
      throw conflict('DISPATCH_RESUME_UNAVAILABLE');
    }
    const allocation = await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await tx.$queryRaw`SELECT id FROM acquisition_task WHERE workspace_id=${workspaceId}::uuid AND id=${taskId}::uuid FOR UPDATE`;
      await lockRun(tx, workspaceId, id);
      const row = await tx.taskRun.findFirst({ where: { id, workspaceId, taskId }, include: { task: true, review: true } });
      if (!row || row.requestedBy !== userId) throw missing();
      if (row.resumeKey === op) return { row, send: false } as const;
      requireActiveTask(row.task.status);
      if (row.dispatchState !== 'REVIEW' || row.resumeKey || row.engineRunId || row.candidateEventId || row.misses < 2
        || !row.review?.authorizedAt || row.dispatchVersion !== expectedVersion) throw conflict('DISPATCH_RESUME_UNAVAILABLE');
      const member = await tx.membership.findFirst({ where: { workspaceId, userId, status: 'active', user: { status: 'active' },
        role: { in: ['admin', 'member'] }, workspace: { status: 'ACTIVE' } } });
      if (!member) throw new ForbiddenException();
      if (await cleanupBlocksResume(tx, row)) throw conflict('DISPATCH_RESUME_UNAVAILABLE');
      frozenRequest(row);
      const until = new Date(Date.now() + 45_000);
      const claimed = await tx.taskRun.update({ where: { id, workspaceId, dispatchVersion: expectedVersion, dispatchState: 'REVIEW', resumeKey: null },
        data: { dispatchVersion: { increment: 1 }, dispatchState: 'DISPATCHING', resumeKey: op, leaseUntil: until, nextCheckAt: until, misses: 0, verifySince: null, checkCount: 0, dispatchError: null } });
      await tx.auditLog.create({ data: { realm: 'tenant', workspaceId, actorId: userId, action: 'discovery.dispatch.resume', target: id } });
      await tx.dispatchReview.update({ where: { workspaceId_taskRunId: { workspaceId, taskRunId: id } },
        data: { closedAt: new Date(), authorizedAt: null, reviewSince: null, claimedBy: null } });
      return { row: claimed, send: true, role: member.role as Actor['role'] } as const;
    });
    return handle(allocation.send ? await this.sendOnce({ ...tenant, role: allocation.role }, allocation.row) : allocation.row);
  }

  private async sendOnce(tenant: Actor, original: TaskRun) {
    const frozen = frozenRequest(original);
    try {
      const response = await this.engine.call({ ...tenant, userId: frozen.requestedBy }, 'POST',
        '/query-plans/' + frozen.planId + '/execute', { body: frozen.body, redirect: 'error' });
      const data = (response.body as { data?: { runId?: string; status?: string } } | null)?.data;
      if (response.status === 202 && data?.runId && UUID.test(data.runId) && validStatus(data.status)) {
        const receipt = { runId: data.runId, status: data.status };
        return await this.prisma.withWorkspace(tenant.workspaceId, async tx => {
          await lockRun(tx, tenant.workspaceId, original.id);
          const current = await tx.taskRun.findFirstOrThrow({ where: { id: original.id, workspaceId: tenant.workspaceId } });
          return bindAdmission(tx, current, receipt, false);
        });
      }
    } catch { this.logger.warn('寻源受理回执未确认，将核对原请求'); }
    // HTTP intermediaries can produce the same status and error envelope as the engine. Keep ambiguous receipts open.
    return this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      await tx.taskRun.updateMany({ where: { id: original.id, workspaceId: tenant.workspaceId, dispatchState: 'DISPATCHING',
        resumeKey: original.resumeKey }, data: { dispatchState: 'VERIFYING', verifySince: new Date(), checkCount: 0,
        leaseUntil: null, nextCheckAt: new Date(), dispatchVersion: { increment: 1 } } });
      return tx.taskRun.findFirstOrThrow({ where: { id: original.id, workspaceId: tenant.workspaceId } });
    });
  }
}
