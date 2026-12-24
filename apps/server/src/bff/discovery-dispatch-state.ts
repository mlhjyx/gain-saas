import { Logger } from '@nestjs/common';
import type { components } from '@gain-saas/engine-client';
import type { Prisma, TaskRun } from '@prisma/client';
import { rejectionDetails } from '../shared/http-error.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const unresolved = ['DISPATCHING', 'VERIFYING', 'REVIEW'];
export const abandoned = (state: string | null) => state === 'ABANDONED_UNVERIFIED' || state === 'LATE_ACCEPTED';
export const terminal = new Set(['DONE', 'PARTIAL', 'FAILED', 'CANCELLED']);
const runningPhases = new Set(['QUICK', 'DEEP', 'FINALIZING']);
export const validStatus = (value: unknown): value is string => typeof value === 'string'
  && (terminal.has(value) || value === 'RUNNING' || value === 'QUEUED' || runningPhases.has(value));

// The engine exposes phases of a single RUNNING task. Keep the receipt
// unchanged and normalize only the task_run projection.
export const taskRunStatus = (status: string) => runningPhases.has(status) ? 'RUNNING' : status;
export const SEND_LEASE_MS = 45_000;
export const SEND_LEASE_EXPIRED = 'SEND_LEASE_EXPIRED';

export function sendingWithinLease(row: TaskRun, at: Date) {
  // A candidate event may clear the polling lease while the original POST is still on the wire.
  return row.dispatchState === 'DISPATCHING'
    && (row.verifySince ?? row.createdAt).getTime() + SEND_LEASE_MS > at.getTime();
}

export function expiredSend(row: TaskRun, at: Date) {
  return row.dispatchState === 'DISPATCHING' && canHoldAdmissionConflict(row) && !sendingWithinLease(row, at);
}

export function canCheckResume(row: TaskRun, authorized: boolean) {
  return authorized && row.dispatchState === 'REVIEW' && !row.resumeKey && !row.engineRunId
    && row.dispatchError !== 'BINDING_CONFLICT' && row.dispatchError !== SEND_LEASE_EXPIRED
    && (!row.leaseUntil || row.leaseUntil.getTime() <= Date.now());
}

export async function canApplyResumeCheck(tx: Prisma.TransactionClient, row: TaskRun) {
  return canCheckResume(row, true) && !!await tx.dispatchReview.findFirst({
    where: { workspaceId: row.workspaceId, taskRunId: row.id, closedAt: null, authorizedAt: { not: null } },
    select: { taskRunId: true },
  });
}

type Execute = components['schemas']['ExecuteQueryPlanDto'];
export interface FrozenRequest {
  workspaceId: string;
  requestedBy: string;
  planId: string;
  planIcpId?: string;
  body: Pick<Execute, 'attemptId' | 'manufacturerNetworkRevision' | 'deliveryTarget' | 'resumeRunId'> & {
    confirmationId?: string;
    taskRef: { taskId: string; taskRunId: string };
  };
}

export function engineDigest(workspaceId: string, requestedBy: string, planId: string, body: Execute) {
  const values: unknown[] = [
    workspaceId.toLowerCase(), requestedBy, planId,
    body.attemptId?.toLowerCase() ?? body.taskRef?.taskRunId.toLowerCase() ?? null,
    body.taskRef?.taskId ?? null, body.taskRef?.taskRunId ?? null, body.manufacturerNetworkRevision ?? null,
  ];
  // Preserve the historical digest for legacy rows. Wave2 requests get an
  // extended binding only when one of the new continuation fields is present.
  if (body.deliveryTarget !== undefined || body.resumeRunId !== undefined) {
    values.push(body.deliveryTarget ?? null, body.resumeRunId?.toLowerCase() ?? null);
  }
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function frozenRequest(run: TaskRun): FrozenRequest {
  // The DB shape constraint ties each identifier to this row. Verify the original bytes before network I/O.
  const frozen = run.dispatchSnapshot as unknown as FrozenRequest;
  if (!frozen || engineDigest(frozen.workspaceId, frozen.requestedBy, frozen.planId, frozen.body) !== run.engineRequestSha256) {
    throw new Error('DISPATCH_SNAPSHOT_INVALID');
  }
  if (frozen.body.deliveryTarget !== undefined
    && !([100, 200, 500, 1000, 'all'] as const).includes(frozen.body.deliveryTarget as never)) throw new Error('DISPATCH_SNAPSHOT_INVALID');
  if (frozen.body.resumeRunId !== undefined && (typeof frozen.body.resumeRunId !== 'string' || !UUID.test(frozen.body.resumeRunId))) {
    throw new Error('DISPATCH_SNAPSHOT_INVALID');
  }
  if ('confirmationId' in frozen.body || 'planIcpId' in frozen) {
    const same = (value: string | undefined, expected: string | null) =>
      typeof value === 'string' && UUID.test(value) && value.toLowerCase() === expected?.toLowerCase();
    if (!same(frozen.workspaceId, run.workspaceId) || !same(frozen.requestedBy, run.requestedBy)
      || !same(frozen.planId, run.planId) || !same(frozen.body.attemptId, run.attemptKey)
      || !same(frozen.body.taskRef.taskId, run.taskId) || !same(frozen.body.taskRef.taskRunId, run.id)
      || typeof frozen.body.confirmationId !== 'string' || !UUID.test(frozen.body.confirmationId)
      || typeof frozen.planIcpId !== 'string' || !UUID.test(frozen.planIcpId)) throw new Error('DISPATCH_SNAPSHOT_INVALID');
  }
  return frozen;
}

// Completion projection can change the version and lease without changing the request.
export function sameDispatchAttempt(row: TaskRun, original: TaskRun) {
  return row.workspaceId === original.workspaceId && row.id === original.id && row.taskId === original.taskId
    && row.requestedBy === original.requestedBy && row.planId === original.planId && row.attemptKey === original.attemptKey
    && row.resumeKey === (original.resumeKey ?? null) && row.engineRequestSha256 === original.engineRequestSha256
    && isDeepStrictEqual(row.dispatchSnapshot, original.dispatchSnapshot);
}

export function handle(run: TaskRun) {
  const details = rejectionDetails(run.dispatchError ?? '', run.dispatchRejectionDetails);
  return {
    id: run.id, taskRunId: run.id, runId: run.engineRunId, taskId: run.taskId, planId: run.planId,
    status: run.status, dispatchError: run.dispatchError, attempt: run.attempt, rerunOf: run.rerunOf, dispatchState: run.dispatchState,
    ...(details ? { details } : {}),
    dispatchVersion: run.dispatchVersion, historicalUnverified: !run.dispatchState && !run.engineRunId,
  };
}

export function lockRun(tx: Prisma.TransactionClient, workspaceId: string, id: string) {
  return tx.$queryRaw`SELECT id FROM task_run WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid FOR UPDATE`;
}

export function lockTask(tx: Prisma.TransactionClient, workspaceId: string, taskId: string) {
  return tx.$queryRaw`SELECT id FROM acquisition_task WHERE workspace_id = ${workspaceId}::uuid AND id = ${taskId}::uuid FOR UPDATE`;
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
  if (!object(data)) return false;
  if (frozen.body.confirmationId) {
    if (!('confirmationId' in data) || !same(data.confirmationId, frozen.body.confirmationId)
      || !frozen.planIcpId || !same(data.icpId, frozen.planIcpId)) return false;
  } else if ('confirmationId' in data) return false;
  return data.executionContractVersion === 4 && same(data.planId, frozen.planId)
    && same(data.attemptId, frozen.body.attemptId ?? frozen.body.taskRef.taskRunId)
    && same(data.taskRef?.taskId, row.taskId) && same(data.taskRef?.taskRunId, row.id)
    && data.requestSha256 === row.engineRequestSha256 && typeof data.runId === 'string' && UUID.test(data.runId)
    && typeof data.icpId === 'string' && UUID.test(data.icpId) && validStatus(data.status)
    && (data.completedAt === null || (typeof data.completedAt === 'string' && Number.isFinite(Date.parse(data.completedAt))));
}

// Decode untrusted JSON before it can settle a frozen request. Old admission DTOs
// are insufficient for a confirmed request even when their v4 digest matches.
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type AcceptanceResponse = { runId: string; status: string };
export const acceptanceAction = 'discovery.dispatch.accepted_response';
const lateRejectionAction = 'discovery.dispatch.late_rejected';
export const reconciler = 'saas-discovery-reconciler';

function dispatchAudit(row: TaskRun, action: string) {
  // The server assigns the TaskRun ID once. Resume keeps it, and new runs get new IDs.
  return { workspaceId: row.workspaceId, realm: 'service', actorId: reconciler, action, target: row.id };
}

function decodeAcceptance(data: unknown): AcceptanceResponse | false {
  return object(data) && typeof data.runId === 'string' && UUID.test(data.runId) && validStatus(data.status)
    ? { runId: data.runId.toLowerCase(), status: data.status } : false;
}

export async function recordAcceptanceResponse(tx: Prisma.TransactionClient, row: TaskRun, data: unknown) {
  const confirmationId = frozenRequest(row).body.confirmationId;
  const accepted = object(data) && (confirmationId
    ? typeof data.confirmationId === 'string' && data.confirmationId.toLowerCase() === confirmationId.toLowerCase()
    : !('confirmationId' in data)) && decodeAcceptance(data);
  // Run under the row lock. A retry after an unknown commit must confirm the existing evidence.
  const saved = await acceptanceResponse(tx, row);
  if (saved !== null) {
    if (!accepted || !saved || saved.runId !== accepted.runId || saved.status !== accepted.status) return false;
    return saved;
  }
  await tx.auditLog.create({ data: { ...dispatchAudit(row, acceptanceAction), detail: accepted || {} } });
  return accepted;
}

export async function acceptanceResponse(tx: Prisma.TransactionClient, row: TaskRun): Promise<AcceptanceResponse | false | null> {
  const saved = await tx.auditLog.findMany({ where: dispatchAudit(row, acceptanceAction),
    select: { detail: true } });
  if (!saved.length) return null;
  const accepted = decodeAcceptance(saved[0]?.detail);
  if (!accepted) return false;
  for (const { detail } of saved.slice(1)) {
    const other = decodeAcceptance(detail);
    if (!other || other.runId !== accepted.runId || other.status !== accepted.status) return false;
  }
  return accepted;
}

export function contradictsAcceptance(row: TaskRun, acceptance: AcceptanceResponse | false,
  receipt?: { runId: string; status: string }) {
  return !acceptance || row.dispatchError === 'BINDING_CONFLICT'
    || (!!receipt && (acceptance.runId !== receipt.runId.toLowerCase()
      || (terminal.has(acceptance.status) && acceptance.status !== receipt.status)));
}

/** A final late result preserves local cancellation and prevents a stale observation from restarting polling. */
export async function stopSettledLateCheck(tx: Prisma.TransactionClient, row: TaskRun) {
  if (!abandoned(row.dispatchState)) return false;
  const settled = row.dispatchState === 'LATE_ACCEPTED'
    ? await tx.dispatchReview.findFirst({ where: { workspaceId: row.workspaceId, taskRunId: row.id,
        lateEngineStatus: { in: [...terminal] } }, select: { taskRunId: true } })
    : await tx.auditLog.findFirst({ where: dispatchAudit(row, lateRejectionAction),
        select: { id: true } });
  if (!settled) return false;
  if (row.nextCheckAt || row.leaseUntil) {
    await tx.taskRun.update({ where: { id: row.id, workspaceId: row.workspaceId, dispatchVersion: row.dispatchVersion },
      data: { nextCheckAt: null, leaseUntil: null, dispatchVersion: { increment: 1 } } });
  }
  return true;
}

function timestamp(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function matchOutcome(value: unknown, row: TaskRun, frozen: FrozenRequest) {
  const same = (v: unknown, expected: string | undefined) =>
    typeof v === 'string' && UUID.test(v) && v.toLowerCase() === expected?.toLowerCase();
  if (!object(value) || 'workspaceId' in value || 'requestedBy' in value ||
    value.outcomeVersion !== 1 || value.executionContractVersion !== 4 ||
    !same(value.confirmationId, frozen.body.confirmationId) || !same(value.planId, frozen.planId) ||
    !same(value.attemptId, frozen.body.attemptId) || value.requestSha256 !== row.engineRequestSha256 ||
    !object(value.taskRef) || !same(value.taskRef.taskId, row.taskId) || !same(value.taskRef.taskRunId, row.id)) return;
  if (value.outcome === 'ADMITTED') {
    if ('code' in value || 'details' in value || 'decidedAt' in value || !same(value.icpId, frozen.planIcpId)
      || (value.completedAt !== null && !timestamp(value.completedAt))) return;
    const receipt = value as Partial<Admission>;
    if (matchesAdmission(receipt, row, frozen)) return { receipt } as const;
  } else if (value.outcome === 'REJECTED') {
    if (['runId', 'icpId', 'status', 'completedAt'].some(key => key in value) ||
      !timestamp(value.decidedAt) || typeof value.code !== 'string') return;
    const details = rejectionDetails(value.code, value.details);
    if (details) return { rejection: details } as const;
  }
}

export async function settleRejection(
  tx: Prisma.TransactionClient, row: TaskRun, outcome: unknown,
) {
  // A lease protects the row version, not the response identity. Recheck the
  // full receipt under lock before closing a review or stopping a late lookup.
  const frozen = frozenRequest(row);
  if (!frozen.body.confirmationId) return false;
  const details = matchOutcome(outcome, row, frozen)?.rejection;
  if (!details) return false;
  const { workspaceId, id, dispatchVersion } = row;
  const late = row.dispatchState === 'ABANDONED_UNVERIFIED';
  if (row.engineRunId || row.candidateRunId || row.candidateEventId ||
      (!late && !unresolved.includes(row.dispatchState ?? ''))) return false;
  const at = late ? (await tx.auditLog.create({ data: { ...dispatchAudit(row, lateRejectionAction),
    detail: { code: details.category } }, select: { at: true } })).at : new Date();
  await tx.taskRun.update({ where: { id, workspaceId, dispatchVersion }, data: {
    ...(late ? {} : { dispatchState: 'REJECTED', status: 'FAILED', finishedAt: at,
      dispatchError: details.category, dispatchRejectionDetails: details }),
    nextCheckAt: null, leaseUntil: null, dispatchVersion: { increment: 1 }, checkCount: { increment: 1 },
  } });
  await tx.dispatchReview.updateMany({ where: { workspaceId, taskRunId: id, closedAt: null }, data: { closedAt: at } });
  return true;
}

export async function openReview(tx: Prisma.TransactionClient, run: TaskRun, reason: string, enteringReview = false) {
  const key = { workspaceId: run.workspaceId, taskRunId: run.id };
  const clock = enteringReview ? { reviewSince: new Date() } : {};
  await tx.dispatchReview.upsert({
    where: { workspaceId_taskRunId: key }, create: { ...key, reason, ...clock },
    update: { reason, closedAt: null, ...clock,
      ...(['BINDING_CONFLICT', 'AUTH_REJECTED', SEND_LEASE_EXPIRED].includes(reason) ? { authorizedAt: null } : {}) },
  });
}

export function canHoldAdmissionConflict(row: TaskRun) {
  return !row.engineRunId && (row.dispatchState === 'ABANDONED_UNVERIFIED'
    || (unresolved.includes(row.dispatchState ?? '') && !terminal.has(row.status)));
}

/** The caller holds the run lock and has found an expired send with no response evidence. */
export async function holdExpiredSend(tx: Prisma.TransactionClient, row: TaskRun) {
  await openReview(tx, row, SEND_LEASE_EXPIRED, true);
  return tx.taskRun.update({ where: { workspaceId: row.workspaceId, id: row.id, dispatchVersion: row.dispatchVersion },
    data: { dispatchState: 'REVIEW', dispatchError: SEND_LEASE_EXPIRED, misses: 0,
      leaseUntil: null, nextCheckAt: null, dispatchVersion: { increment: 1 } } });
}

/** The caller holds the run lock and has rechecked the frozen attempt. */
export async function holdAdmissionConflict(
  tx: Prisma.TransactionClient, row: TaskRun, { auditUnavailable = false }: { auditUnavailable?: boolean } = {},
) {
  if (!canHoldAdmissionConflict(row)) return row;
  const review = row.dispatchState !== 'ABANDONED_UNVERIFIED';
  if (row.dispatchError === 'BINDING_CONFLICT' && !row.nextCheckAt && !row.leaseUntil
    && (!review || row.dispatchState === 'REVIEW')) return row;
  if (review && row.dispatchError !== SEND_LEASE_EXPIRED) {
    // A conflict discovered during a hold still needs the operator to verify
    // that the sender stopped. Keep that requirement on the open review.
    // The conflict may be the first writer after expiry, before the worker can open a hold.
    // After the receipt transaction exhausted its retries, this fresh transaction
    // must be able to protect the task even if the audit table is still unavailable.
    const expiredWithoutReceipt = expiredSend(row, new Date()) && (auditUnavailable || !await acceptanceResponse(tx, row));
    const waitingForSender = row.dispatchError === 'BINDING_CONFLICT' && await tx.dispatchReview.findFirst({
      where: { workspaceId: row.workspaceId, taskRunId: row.id, closedAt: null, reason: SEND_LEASE_EXPIRED },
      select: { taskRunId: true },
    });
    if (!waitingForSender) {
      await openReview(tx, row, expiredWithoutReceipt ? SEND_LEASE_EXPIRED : 'BINDING_CONFLICT', row.dispatchState !== 'REVIEW');
    }
  }
  return tx.taskRun.update({ where: { workspaceId: row.workspaceId, id: row.id, dispatchVersion: row.dispatchVersion },
    data: { ...(review ? { dispatchState: 'REVIEW' } : {}), dispatchError: 'BINDING_CONFLICT',
      misses: 0, leaseUntil: null, nextCheckAt: null, dispatchVersion: { increment: 1 } } });
}

export async function conflictsWithRunBinding(tx: Prisma.TransactionClient, row: TaskRun, runId: string, managed: boolean) {
  if (row.engineRunId && row.engineRunId !== runId) return true;
  if (managed && row.candidateRunId && row.candidateRunId !== runId) return true;
  return !!await tx.taskRun.findFirst({
    where: { workspaceId: row.workspaceId, engineRunId: runId, NOT: { id: row.id } },
    select: { id: true },
  });
}

/** The caller locks the parent task before the run. A terminal observation wins over a running receipt. */
export async function bindAdmission(
  tx: Prisma.TransactionClient, row: TaskRun, receipt: { runId: string; status: string; icpId?: string | null; completedAt?: string | null },
  fromLookup: boolean,
) {
  if (row.dispatchState === 'REJECTED') return row;
  const frozen = frozenRequest(row);
  if (frozen.body.confirmationId
    ? !fromLookup || !matchOutcome(receipt, row, frozen)?.receipt
    : 'confirmationId' in receipt)
    throw new Error('BINDING_CONFLICT');
  const runId = receipt.runId.toLowerCase();
  const where = { workspaceId: row.workspaceId, id: row.id, dispatchVersion: row.dispatchVersion };
  if (await conflictsWithRunBinding(tx, row, runId, !!frozen.body.confirmationId)) {
    Logger.error('寻源请求已绑定不同运行 ' + row.id, 'DiscoveryAdmission');
    if (abandoned(row.dispatchState) || row.dispatchState === 'CONFIRMED') {
      const now = new Date();
      const stop = await lateCheckClosed(tx, row, now, 'BINDING_CONFLICT');
      return tx.taskRun.update({ where, data: { dispatchError: 'BINDING_CONFLICT', leaseUntil: null,
        nextCheckAt: stop ? null : new Date(now.getTime() + 300_000), dispatchVersion: { increment: 1 } } });
    }
    return holdAdmissionConflict(tx, row);
  }
  const late = abandoned(row.dispatchState);
  const receiptStatus = taskRunStatus(receipt.status);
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
