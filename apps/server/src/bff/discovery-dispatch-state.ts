import { Logger } from '@nestjs/common';
import type { components } from '@gain-saas/engine-client';
import type { Prisma, TaskRun } from '@prisma/client';
import { createHash } from 'node:crypto';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const unresolved = ['DISPATCHING', 'VERIFYING', 'REVIEW'];
export const abandoned = (state: string | null) => state === 'ABANDONED_UNVERIFIED' || state === 'LATE_ACCEPTED';
export const terminal = new Set(['DONE', 'PARTIAL', 'FAILED', 'CANCELLED']);
export const validStatus = (value: unknown): value is string => typeof value === 'string'
  && (terminal.has(value) || ['RUNNING', 'QUEUED', 'QUICK', 'DEEP', 'FINALIZING'].includes(value));

type Execute = components['schemas']['ExecuteQueryPlanDto'];
export interface FrozenRequest {
  workspaceId: string;
  requestedBy: string;
  planId: string;
  body: Pick<Execute, 'attemptId' | 'manufacturerNetworkRevision'> & {
    taskRef: { taskId: string; taskRunId: string };
  };
}

export function engineDigest(workspaceId: string, requestedBy: string, planId: string, body: Execute) {
  return createHash('sha256').update(JSON.stringify([
    workspaceId.toLowerCase(), requestedBy, planId,
    body.attemptId?.toLowerCase() ?? body.taskRef?.taskRunId.toLowerCase() ?? null,
    body.taskRef?.taskId ?? null, body.taskRef?.taskRunId ?? null, body.manufacturerNetworkRevision ?? null,
  ])).digest('hex');
}

export function frozenRequest(run: TaskRun): FrozenRequest {
  // The DB shape constraint ties each identifier to this row. Verify the original bytes before network I/O.
  const frozen = run.dispatchSnapshot as unknown as FrozenRequest;
  if (!frozen || engineDigest(frozen.workspaceId, frozen.requestedBy, frozen.planId, frozen.body) !== run.engineRequestSha256) {
    throw new Error('DISPATCH_SNAPSHOT_INVALID');
  }
  return frozen;
}

export function handle(run: TaskRun) {
  return {
    id: run.id, taskRunId: run.id, runId: run.engineRunId, taskId: run.taskId, planId: run.planId,
    status: run.status, dispatchError: run.dispatchError, attempt: run.attempt, rerunOf: run.rerunOf, dispatchState: run.dispatchState,
    dispatchVersion: run.dispatchVersion, historicalUnverified: !run.dispatchState && !run.engineRunId,
  };
}

export function lockRun(tx: Prisma.TransactionClient, workspaceId: string, id: string) {
  return tx.$queryRaw`SELECT id FROM task_run WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid FOR UPDATE`;
}

export const LATE_CHECK_WINDOW = 7 * 24 * 3_600_000;

/**
 * Abandoned rows stop polling for a late admission 7 days after abandonment. A later candidate event
 * reopens the same window from its receipt, or from the operator replay that projected it, so a
 * transient lookup failure cannot drop its binding.
 * LATE_ACCEPTED rows are not capped. The caller holds the TaskRun row lock.
 */
export async function lateCheckClosed(tx: Prisma.TransactionClient, row: TaskRun, at: Date, lastError: string) {
  if (row.dispatchState !== 'ABANDONED_UNVERIFIED') return false;
  const review = await tx.dispatchReview.findUnique({ where: { workspaceId_taskRunId: { workspaceId: row.workspaceId, taskRunId: row.id } },
    select: { abandonedAt: true } });
  if (!review?.abandonedAt) return false;
  let since = review.abandonedAt.getTime();
  const event = row.candidateEventId ? await tx.eventInbox.findFirst({ where: { workspaceId: row.workspaceId, eventId: row.candidateEventId },
    select: { createdAt: true, replayOperations: { where: { status: 'SUCCEEDED' }, orderBy: { completedAt: 'desc' }, take: 1,
      select: { completedAt: true } } } }) : null;
  // An operator replay records the candidate long after the original receipt, so the window restarts at the replay.
  if (event) since = Math.max(since, event.createdAt.getTime(), event.replayOperations[0]?.completedAt?.getTime() ?? 0);
  if (at.getTime() - since < LATE_CHECK_WINDOW) return false;
  Logger.log('已放弃寻源单超过迟到核对期限，停止核对 ' + row.id, 'DiscoveryAdmission');
  await tx.auditLog.create({ data: { realm: 'service', workspaceId: row.workspaceId, actorId: 'saas-discovery-reconciler',
    action: 'discovery.dispatch.late_check_stopped', target: row.id, at, detail: { reason: 'ABANDONED_LATE_CHECK_WINDOW_EXPIRED',
      abandonedAt: review.abandonedAt.toISOString(), windowStartedAt: new Date(since).toISOString(), windowDays: 7,
      lastError, checkCount: row.checkCount + 1 } } });
  return true;
}

type Admission = components['schemas']['DiscoveryAdmissionDto'];
export function matchesAdmission(data: Partial<Admission> | undefined, row: TaskRun, frozen: FrozenRequest): data is Admission {
  const same = (value: unknown, expected: string) => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
  return !!data && data.executionContractVersion === 4 && same(data.planId, frozen.planId)
    && same(data.attemptId, frozen.body.attemptId ?? frozen.body.taskRef.taskRunId)
    && same(data.taskRef?.taskId, row.taskId) && same(data.taskRef?.taskRunId, row.id)
    && data.requestSha256 === row.engineRequestSha256 && typeof data.runId === 'string' && UUID.test(data.runId)
    && typeof data.icpId === 'string' && UUID.test(data.icpId) && validStatus(data.status)
    && (data.completedAt === null || (typeof data.completedAt === 'string' && Number.isFinite(Date.parse(data.completedAt))));
}

export async function openReview(tx: Prisma.TransactionClient, run: TaskRun, reason: string, enteringReview = false) {
  const key = { workspaceId: run.workspaceId, taskRunId: run.id };
  const clock = enteringReview ? { reviewSince: new Date() } : {};
  await tx.dispatchReview.upsert({
    where: { workspaceId_taskRunId: key }, create: { ...key, reason, ...clock },
    update: { reason, closedAt: null, ...clock,
      ...(['BINDING_CONFLICT', 'AUTH_REJECTED'].includes(reason) ? { authorizedAt: null } : {}) },
  });
}

/** The caller holds the TaskRun row lock. A terminal observation always wins over a running receipt. */
export async function bindAdmission(
  tx: Prisma.TransactionClient, row: TaskRun, receipt: { runId: string; status: string; icpId?: string | null; completedAt?: string | null },
  fromLookup: boolean,
) {
  const runId = receipt.runId.toLowerCase();
  const where = { workspaceId: row.workspaceId, id: row.id, dispatchVersion: row.dispatchVersion };
  const other = await tx.taskRun.findFirst({ where: { workspaceId: row.workspaceId, engineRunId: runId, NOT: { id: row.id } } });
  if ((row.engineRunId && row.engineRunId !== runId) || other) {
    Logger.error('寻源请求已绑定不同运行 ' + row.id, 'DiscoveryAdmission');
    if (abandoned(row.dispatchState) || row.dispatchState === 'CONFIRMED') {
      const now = new Date();
      const stop = await lateCheckClosed(tx, row, now, 'BINDING_CONFLICT');
      return tx.taskRun.update({ where, data: { dispatchError: 'BINDING_CONFLICT', leaseUntil: null,
        nextCheckAt: stop ? null : new Date(now.getTime() + 300_000), dispatchVersion: { increment: 1 } } });
    }
    await openReview(tx, row, 'BINDING_CONFLICT', row.dispatchState !== 'REVIEW');
    return tx.taskRun.update({ where, data: { dispatchState: 'REVIEW', dispatchError: 'BINDING_CONFLICT',
      leaseUntil: null, nextCheckAt: new Date(Date.now() + 300_000), dispatchVersion: { increment: 1 } } });
  }
  const late = abandoned(row.dispatchState);
  const receiptStatus = ['QUICK', 'DEEP', 'FINALIZING'].includes(receipt.status) ? 'RUNNING' : receipt.status;
  let observedStatus = receiptStatus;
  let status = terminal.has(row.status) ? row.status : receiptStatus;
  let finishedAt = row.finishedAt ?? (terminal.has(status) ? new Date(receipt.completedAt ?? Date.now()) : null);
  if (fromLookup && row.candidateEventId && row.candidateRunId === runId && (late || !terminal.has(row.status))) {
    const event = await tx.eventInbox.findFirst({ where: { workspaceId: row.workspaceId, eventId: row.candidateEventId, type: 'DiscoveryRunCompleted' } });
    const payload = event?.payload as { status?: string } | null;
    if (event && payload?.status && terminal.has(payload.status)) {
      observedStatus = payload.status;
      if (!late) {
        status = payload.status;
        finishedAt = event.occurredAt;
      }
    }
  }
  const task = await tx.acquisitionTask.findFirstOrThrow({ where: { workspaceId: row.workspaceId, id: row.taskId } });
  const icpId = receipt.icpId ?? task.icpId;
  if (icpId) await tx.discoveryRunLink.upsert({
    where: { runId }, create: { workspaceId: row.workspaceId, runId, planId: row.planId!, icpId },
    update: fromLookup ? { icpId, planId: row.planId! } : {},
  });
  await tx.acquisitionTask.updateMany({ where: { id: row.taskId, workspaceId: row.workspaceId,
    OR: [{ lastRunAt: null }, { lastRunAt: { lt: row.startedAt } }] }, data: { lastRunAt: row.startedAt } });
  const needsLookup = !fromLookup && (!icpId || !!row.candidateEventId);
  await tx.dispatchReview.updateMany({ where: { workspaceId: row.workspaceId, taskRunId: row.id, closedAt: null }, data: { closedAt: new Date() } });
  if (late) {
    // Keep the local abandonment terminal. A separate observation tracks the engine's eventual outcome.
    await tx.dispatchReview.updateMany({ where: { workspaceId: row.workspaceId, taskRunId: row.id,
      OR: [{ lateEngineStatus: null }, { lateEngineStatus: { notIn: [...terminal] } }] },
      data: { lateEngineStatus: observedStatus } });
  }
  if (late && row.dispatchState !== 'LATE_ACCEPTED') {
    const at = new Date();
    await tx.dispatchReview.update({ where: { workspaceId_taskRunId: { workspaceId: row.workspaceId, taskRunId: row.id } },
      data: { lateAcceptedAt: at } });
    await tx.auditLog.create({ data: { realm: 'service', workspaceId: row.workspaceId, actorId: 'saas-discovery-reconciler',
      action: 'discovery.dispatch.late_accepted', target: row.id, at, detail: { runId, source: fromLookup ? 'GET' : 'POST' } } });
  }
  return tx.taskRun.update({ where, data: { engineRunId: runId, dispatchState: late ? 'LATE_ACCEPTED' : 'CONFIRMED',
    status, finishedAt, nextCheckAt: needsLookup ? new Date() : late && !terminal.has(observedStatus) ? new Date(Date.now() + 300_000) : null, leaseUntil: null,
    ...(fromLookup ? { checkCount: { increment: 1 }, misses: 0 } : {}),
    dispatchError: null, dispatchVersion: { increment: 1 } } });
}
