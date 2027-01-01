import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { publicErrorCode } from '../shared/http-error.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { personalAuthorityCurrent, personalSessionCurrent, personalSessionDeadline } from '../tenant/personal-authority.js';
import { UUID, validStatus } from './discovery-dispatch-state.js';
import { cleanupBlocksDispatch, lockCleanupFence, lockDispatchPlan, requireIdlePlan } from './discovery-dispatch.service.js';
import { standaloneScope } from './discovery-execution-authority.js';
import { checkDispatchDeadline, DispatchSessionExpired, type EngineCallResult } from './engine-http.js';

// Compatibility requests have no taskRef. Never invent a task, infer acceptance
// from elapsed time, or use a task-bound lookup to settle an unrelated request.
export async function executeStandalone(prisma: PrismaService, tenant: TenantRequestContext,
  plan: string, input: unknown, send: (deadline: number) => Promise<EngineCallResult>): Promise<EngineCallResult> {
  const { workspaceId, userId } = tenant;
  const started = new Date();
  const planId = plan.toLowerCase();
  if (!UUID.test(planId) || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['attemptId', 'manufacturerNetworkRevision', 'deliveryTarget', 'deliveryMode', 'mandateVersion'].includes(k))) {
    throw new BadRequestException();
  }
  const { attemptId, manufacturerNetworkRevision, deliveryTarget, deliveryMode, mandateVersion } = input as Record<string, unknown>;
  if (attemptId !== undefined && (typeof attemptId !== 'string' || !UUID.test(attemptId))) throw new BadRequestException();
  // Bind to the client operation even when an older engine strips attemptId.
  const key = typeof attemptId === 'string' ? attemptId.toLowerCase() : 'initial';
  const scope = standaloneScope(planId);
  const requestHash = createHash('sha256').update(JSON.stringify({
    workspaceId, planId, userId, key, manufacturerNetworkRevision, deliveryTarget, deliveryMode, mandateVersion,
  })).digest('hex');
  const claim = await prisma.withWorkspace(workspaceId, async tx => {
    await lockCleanupFence(tx, workspaceId);
    await lockDispatchPlan(tx, workspaceId, planId);
    if (await cleanupBlocksDispatch(tx, workspaceId, started)) throw new ConflictException();
    if (!await personalSessionCurrent(tx, tenant, started)) throw new ForbiddenException();
    const prior = await tx.idempotencyRecord.findUnique({ where: { workspaceId_scope_key: { workspaceId, scope, key } } });
    if (prior?.responseStatus === 409) throw new ConflictException({ error: { code: 'DISCOVERY_DISPATCH_PENDING' } });
    if (prior) {
      if (prior.requestHash !== requestHash || prior.responseStatus !== 202 ||
          !await personalAuthorityCurrent(tx, workspaceId, userId, prior.createdAt)) {
        throw new ConflictException({ error: { code: 'TASK_ATTEMPT_REQUEST_CONFLICT' } });
      }
      const saved = prior.responseBody as { data: { runId: string; status: string } };
      return { replay: { data: saved.data } } as const;
    }
    if (deliveryTarget === 1000) throw new BadRequestException({ error: { code: 'VALIDATION_ERROR' } });
    // Pending work prevents a new execution, never an authorized read of
    // an earlier receipt. A task may have used taskRunId as its effective key
    // even when the original attemptId was stripped for an older engine.
    await requireIdlePlan(tx, workspaceId, planId, userId);
    if (attemptId !== undefined && await tx.taskRun.findFirst({
      where: { workspaceId, planId, OR: [{ attemptKey: key }, { id: key }] }, select: { id: true },
    })) throw new ConflictException({ error: { code: 'TASK_ATTEMPT_REQUEST_CONFLICT' } });
    // A dispatch receipt must outlive the normal 24h response cache. It is
    // workspace data and is purged with the existing idempotency records.
    const row = await tx.idempotencyRecord.create({ data: {
      workspaceId, scope, key, requestHash, responseStatus: 409, responseBody: { requestedBy: userId },
      createdAt: started, expiresAt: new Date('9999-12-31T00:00:00Z'),
    } });
    return { id: row.id } as const;
  }, { requireTopLevel: true });
  if (claim.replay) return { status: 202, body: claim.replay, headers: {}, contentType: 'application/json' };

  // The reservation is committed before any network I/O. Only a proven
  // non-admission may release it without a receipt.
  const where = { workspaceId, id: claim.id, scope, key, requestHash, responseStatus: 409 };
  const deadline = await prisma.withWorkspace(workspaceId, async tx => {
    await lockCleanupFence(tx, workspaceId);
    if (!await tx.idempotencyRecord.findFirst({ where, select: { id: true } })) return false;
    const until = !await cleanupBlocksDispatch(tx, workspaceId, started) && await personalSessionDeadline(tx, tenant, started);
    if (until) return until;
    // No POST has been attempted. Remove only this invocation's reservation.
    await tx.idempotencyRecord.deleteMany({ where });
    return false;
  }, { requireTopLevel: true });
  if (!deadline) throw new ForbiddenException();
  let result: EngineCallResult;
  try {
    checkDispatchDeadline(deadline);
    result = await send(deadline);
  } catch (error) {
    if (!(error instanceof DispatchSessionExpired)) throw error;
    await prisma.withWorkspace(workspaceId, tx => tx.idempotencyRecord.deleteMany({ where }));
    throw new ForbiddenException();
  }
  const body = result.body as { data?: { runId?: unknown; status?: unknown }; error?: { code?: unknown; message?: unknown } } | null;
  if (result.status === 409 && body && body.data === undefined && publicErrorCode(body.error?.code)
      && typeof body.error?.message === 'string') {
    await prisma.withWorkspace(workspaceId, tx => tx.idempotencyRecord.deleteMany({ where }));
  }
  if (result.status >= 400) return result;
  const data = body?.data;
  if (result.status !== 202 || body?.error !== undefined || typeof data?.runId !== 'string' ||
      !UUID.test(data.runId) || !validStatus(data.status)) throw new BadGatewayException();
  const receipt = { runId: data.runId.toLowerCase(), status: data.status };
  const saved = await prisma.withWorkspace(workspaceId, tx => tx.idempotencyRecord.updateMany({
    where, data: { responseStatus: 202, responseBody: { requestedBy: userId, data: receipt } },
  }));
  if (saved.count !== 1) throw new BadGatewayException();
  return result;
}
