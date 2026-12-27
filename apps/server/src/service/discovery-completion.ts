import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { EventInbox, Prisma, TaskRun } from '@prisma/client';
import {
  abandoned, acceptanceResponse, frozenRequest, holdAdmissionConflict, lockRun, terminal, unresolved,
} from '../bff/discovery-dispatch-state.js';
import { standaloneScope } from '../bff/discovery-execution-authority.js';
import { PROJECTION_UUID, discoveryRunId, isJsonObject, projectionInputError } from './event-projection-input.js';
import { claimPublication, disputedRun, publishedRun, recordDiscoveryReview } from './discovery-receipts.js';

type Tx = Prisma.TransactionClient;
type Event = Pick<EventInbox, 'eventId' | 'workspaceId' | 'type' | 'occurredAt' | 'aggregateId'> &
  { payload: unknown; schemaVersion?: number | null };
type Observation = Parameters<typeof recordDiscoveryReview>[1];
export type PublishedDiscovery = { id: string; type: string; refId: string };
type Effect = { kind: 'published'; notification: PublishedDiscovery } | { kind: 'duplicate' | 'waiting' }
  | { kind: 'held'; reason: Observation['reason'] };
const COMPLETED = 'DiscoveryRunCompleted';
const uuid = (s: unknown) => typeof s === 'string' && PROJECTION_UUID.test(s) ? s.toLowerCase() : null;

function identity(event: Event) {
  const payload = isJsonObject(event.payload) ? event.payload : {};
  const ref = isJsonObject(payload.taskRef) ? payload.taskRef : {};
  return {
    workspaceId: event.workspaceId, eventId: event.eventId,
    runId: uuid(discoveryRunId(payload, event.aggregateId)), planId: uuid(payload.planId),
    taskId: uuid(ref.taskId), taskRunId: uuid(ref.taskRunId),
    status: typeof payload.status === 'string' && terminal.has(payload.status) ? payload.status : null,
  };
}

function sameEnvelope(a: Event, b: Event) {
  return a.type === b.type && a.schemaVersion === b.schemaVersion && a.aggregateId === b.aggregateId &&
    a.occurredAt.getTime() === b.occurredAt.getTime() && isDeepStrictEqual(a.payload, b.payload);
}

function sameOrigin(a: Event, b: Event) {
  const x = identity(a), y = identity(b);
  return x.runId && x.runId === y.runId && x.planId === y.planId && x.taskId === y.taskId && x.taskRunId === y.taskRunId;
}

// Inspect a complete transport page before publishing its first item. Neither
// the order of duplicate IDs nor the order of opposite outcomes is evidence.
export function discoveryPageConflicts(page: Event[]) {
  const byId = new Map<string, Event>();
  const byOrigin = new Map<string, Event>();
  const conflicts = new Map<string, Event[]>();
  const pair = (a: Event, b: Event) => {
    for (const [id, other] of [[a.eventId, b], [b.eventId, a]] as const) {
      if (a.eventId === b.eventId && other === a) continue;
      const list = conflicts.get(id) ?? [];
      if (!list.includes(other)) list.push(other);
      conflicts.set(id, list);
    }
  };
  for (const event of page) {
    const saved = byId.get(event.eventId);
    if (!saved) byId.set(event.eventId, event);
    else if ((saved.type === COMPLETED || event.type === COMPLETED) && !sameEnvelope(saved, event)) pair(saved, event);
    if (event.type !== COMPLETED || projectionInputError(event.type, event.schemaVersion ?? null, event.payload, event.aggregateId)) continue;
    const { runId, planId, taskId, taskRunId, status } = identity(event);
    if (!runId || !status) continue;
    const key = JSON.stringify([runId, planId, taskId, taskRunId]);
    const prior = byOrigin.get(key);
    if (!prior) byOrigin.set(key, event);
    else if (identity(prior).status !== status) pair(prior, event);
  }
  return conflicts;
}

// This runs under the projection lock in the same transaction as inbox intake.
// The original payload stays in the inbox. Never copy payload fields into an ops view.
export async function observeDiscoveryConflicts(tx: Tx, event: Event, known: Event | null, peers: Event[]) {
  const variants = [...peers];
  if (known && (known.type === COMPLETED || event.type === COMPLETED) && !sameEnvelope(known, event) &&
      !peers.some(peer => peer.eventId === known.eventId && sameEnvelope(peer, known))) variants.push(known);
  for (const other of variants) {
    if (sameEnvelope(other, event)) continue;
    const reason = other.eventId === event.eventId ? 'EVENT_CHANGED' : 'RESULT_CONFLICT';
    for (const [current, previous] of [[event, other], [other, event]]) {
      if (current.type !== COMPLETED) continue;
      // Match the inbox's jsonb representation even when a reordered retry
      // is compared to the original read back from PostgreSQL.
      const body = JSON.stringify([current.aggregateId, current.schemaVersion, current.occurredAt, current.payload]);
      const [canonical] = await tx.$queryRaw<{ value: string }[]>`SELECT ${body}::jsonb::text AS value`;
      const fingerprint = createHash('sha256').update(canonical!.value).digest('hex');
      await recordDiscoveryReview(tx, { ...identity(current), reason, priorStatus: identity(previous).status, fingerprint });
    }
  }
}

async function standalone(tx: Tx, workspaceId: string, planId: string, runId: string) {
  const rows = await tx.idempotencyRecord.findMany({
    where: { workspaceId, scope: { startsWith: 'discovery.generic:' }, responseStatus: 202,
      responseBody: { path: ['data', 'runId'], equals: runId } },
    select: { scope: true, responseBody: true }, take: 2,
  });
  if (!rows.length) return null;
  const [row] = rows;
  if (rows.length !== 1 || row.scope !== standaloneScope(planId) || !isJsonObject(row.responseBody) ||
      !uuid(row.responseBody.requestedBy) || !isJsonObject(row.responseBody.data)) return false;
  return row.responseBody.data;
}

function matchesRequest(row: TaskRun, payload: Record<string, unknown>) {
  const ref = payload.taskRef;
  if (!isJsonObject(ref)) return false;
  if (row.dispatchState !== null) {
    try {
      const frozen = frozenRequest(row);
      if (payload.icpId !== undefined && frozen.planIcpId && uuid(payload.icpId) !== uuid(frozen.planIcpId)) return false;
    } catch { return false; }
  }
  if (payload.executionContractVersion === undefined) return Object.keys(ref).length === 2;
  return Object.keys(ref).length === 6 && payload.executionOrigin === 'SAAS_TASK'
    && uuid(ref.workspaceId) === row.workspaceId && uuid(ref.planId) === row.planId
    && !!row.attemptKey && uuid(ref.attemptId) === row.attemptKey && !!row.engineRequestSha256
    && ref.requestSha256 === row.engineRequestSha256;
}

async function parkCandidate(tx: Tx, row: TaskRun, event: Event, runId: string): Promise<Effect> {
  const details = identity(event);
  if (row.candidateRunId && row.candidateRunId !== runId) {
    await holdAdmissionConflict(tx, row);
    await recordDiscoveryReview(tx, { ...details, reason: 'BINDING_CONFLICT' });
    return { kind: 'held', reason: 'BINDING_CONFLICT' };
  }
  if (row.candidateEventId && row.candidateEventId !== event.eventId) {
    const other = await tx.eventInbox.findFirst({ where: {
      workspaceId: row.workspaceId, eventId: row.candidateEventId, type: COMPLETED,
    } });
    const priorStatus = other && identity(other).status;
    if (other && sameOrigin(event, other) && priorStatus && priorStatus !== details.status) {
      await recordDiscoveryReview(tx, { ...details, priorStatus, reason: 'RESULT_CONFLICT' });
      return { kind: 'held', reason: 'RESULT_CONFLICT' };
    }
  }
  if (!row.candidateEventId) {
    // This is a hint to read the original receipt, never permission to bind or execute.
    await tx.taskRun.update({
      where: { workspaceId: row.workspaceId, id: row.id, dispatchVersion: row.dispatchVersion },
      data: { candidateEventId: event.eventId, candidateRunId: runId, nextCheckAt: new Date(),
        leaseUntil: null, dispatchVersion: { increment: 1 } },
    });
  }
  return { kind: 'waiting' };
}

// Admission wakes pending inbox rows while holding the run. Take locks in
// that same order on intake, scheduled retries and operator replays.
export async function lockDiscoveryAttempt(tx: Tx, event: Event) {
  const { taskRunId } = identity(event);
  if (!taskRunId) return null;
  const rows = await lockRun(tx, event.workspaceId, taskRunId);
  return Array.isArray(rows) && rows.length === 1 ? taskRunId : null;
}

export async function projectDiscoveryCompletion(tx: Tx, event: Event, lockedAttempt: string | null): Promise<Effect> {
  const details = identity(event);
  const { workspaceId, eventId, runId, taskRunId, taskId, planId, status } = details;
  const payload = isJsonObject(event.payload) ? event.payload : {};
  const hold = async (reason: Observation['reason'], priorStatus?: string | null): Promise<Effect> => {
    await recordDiscoveryReview(tx, { ...details, reason, priorStatus });
    return { kind: 'held', reason };
  };
  if (!runId || !planId || !status || event.type !== COMPLETED || event.schemaVersion !== 1 ||
      [event.aggregateId, payload.run_id, payload.runId, payload.discovery_run_id, payload.discoveryRunId]
        .some(value => value !== null && value !== undefined && uuid(value) !== runId) ||
      ('workspaceId' in payload && uuid(payload.workspaceId) !== workspaceId)) return hold('BINDING_CONFLICT');
  const explicit = 'taskRef' in payload;
  if (lockedAttempt !== taskRunId || (explicit && (!taskId || !taskRunId))) return hold('BINDING_CONFLICT');
  if (['executionContractVersion', 'executionOrigin', 'icpId'].some(key => key in payload) &&
      (payload.executionContractVersion !== 3 || !uuid(payload.icpId) || uuid(event.aggregateId) !== runId ||
        payload.executionOrigin !== (explicit ? 'SAAS_TASK' : 'DIRECT') || 'cost_usd' in payload)) {
    return hold('BINDING_CONFLICT');
  }
  const unbound = await standalone(tx, workspaceId, planId, runId);
  if (unbound === false || (explicit && unbound)) return hold('BINDING_CONFLICT');
  let run: TaskRun | null = null;
  if (taskRunId && taskId) {
    run = await tx.taskRun.findFirst({ where: { workspaceId, id: taskRunId, taskId, planId } });
    if (!run || !matchesRequest(run, payload) || (run.engineRunId && run.engineRunId !== runId)) return hold('BINDING_CONFLICT');
    if (abandoned(run.dispatchState)) return hold('LATE_COMPLETION', run.status);
    if (run.dispatchState === 'REJECTED' || run.dispatchError === 'BINDING_CONFLICT') return hold('BINDING_CONFLICT', run.status);
    const dispute = await disputedRun(tx, workspaceId, runId, details);
    if (dispute) {
      if (terminal.has(run.status) && run.status !== status) return hold('RESULT_CONFLICT', run.status);
      return { kind: 'held', reason: dispute };
    }
    if (await tx.taskRun.findFirst({ where: { workspaceId, NOT: { id: run.id },
      OR: [{ engineRunId: runId }, { candidateRunId: runId }] }, select: { id: true } })) return hold('BINDING_CONFLICT');
    if (!run.engineRunId) {
      if (unresolved.includes(run.dispatchState ?? '')) return parkCandidate(tx, run, event, runId);
      return hold('UNVERIFIED_ORIGIN');
    }
    if (run.dispatchState !== null && run.dispatchState !== 'CONFIRMED') return hold('UNVERIFIED_ORIGIN');
    if (run.dispatchState === 'CONFIRMED') {
      const saved = await acceptanceResponse(tx, run);
      if (saved === false || (saved && saved.runId !== runId)) return hold('BINDING_CONFLICT');
      if (saved && terminal.has(saved.status) && saved.status !== status) return hold('RESULT_CONFLICT', saved.status);
    }
    if (terminal.has(run.status) && run.status !== status) return hold('RESULT_CONFLICT', run.status);
  } else {
    if (await tx.taskRun.findFirst({ where: { workspaceId, OR: [{ engineRunId: runId }, { candidateRunId: runId }] },
      select: { id: true } })) return hold('BINDING_CONFLICT');
    if (!unbound) {
      if (await tx.idempotencyRecord.findFirst({ where: { workspaceId, scope: standaloneScope(planId), responseStatus: 409 },
        select: { id: true } })) return { kind: 'waiting' };
      return hold('UNVERIFIED_ORIGIN');
    }
    if (typeof unbound.status !== 'string') return hold('UNVERIFIED_ORIGIN');
    if (terminal.has(unbound.status) && unbound.status !== status) return hold('RESULT_CONFLICT', unbound.status);
    const dispute = await disputedRun(tx, workspaceId, runId, details);
    if (dispute) return { kind: 'held', reason: dispute };
  }

  const published = await publishedRun(tx, workspaceId, runId);
  if (published !== null) return published === status ? { kind: 'duplicate' } : hold('RESULT_CONFLICT', String(published));
  const historic = await tx.eventInbox.findFirst({ where: {
    workspaceId, type: COMPLETED, NOT: { eventId },
    AND: [
      { OR: [{ projectionStatus: 'APPLIED' }, { projectionStatus: null }] },
      { OR: [{ aggregateId: { equals: runId, mode: 'insensitive' } },
        { payload: { path: ['runId'], equals: runId } }, { payload: { path: ['run_id'], equals: runId } }] },
    ],
  }, select: { eventId: true } });
  if (historic) return hold('LEGACY_UNPROVEN');
  const id = randomUUID();
  if (!await claimPublication(tx, workspaceId, runId, eventId, id, status)) throw new Error('DISCOVERY_PUBLICATION_RACE');
  if (run && !terminal.has(run.status)) {
    await tx.taskRun.update({
      where: { workspaceId, id: run.id, dispatchVersion: run.dispatchVersion },
      data: { status, finishedAt: event.occurredAt, dispatchVersion: { increment: 1 } },
    });
  }
  const notificationType =
    status === 'PARTIAL'
      ? 'DiscoveryRunPartial'
      : status === 'FAILED'
        ? 'DiscoveryRunFailed'
        : status === 'CANCELLED'
          ? 'DiscoveryRunCancelled'
          : 'DiscoveryRunCompleted';
  const stats = isJsonObject(payload.stats) ? payload.stats : {};
  const streaming = isJsonObject(stats.streaming) ? stats.streaming : {};
  const stages = isJsonObject(streaming.stages) ? streaming.stages : {};
  const enriching = isJsonObject(stages.l2TopKEnrich) && stages.l2TopKEnrich.status === 'running';
  const title =
    status === 'PARTIAL'
      ? '寻源任务部分完成，已产出的线索可以先去判断'
      : status === 'FAILED'
        ? '寻源任务未完成，查看原因后调整目标买家'
        : status === 'CANCELLED'
          ? '寻源任务已停止，已完成部分的线索保留'
          : enriching
            ? '已找到候选买家，仍在补充联系人信息'
            : '寻源任务已完成，线索已就绪';
  const titleEn =
    status === 'PARTIAL'
      ? 'The discovery task partially finished — judge the leads produced so far'
      : status === 'FAILED'
        ? 'The discovery task did not finish — check the reason and adjust the target customer profiles'
        : status === 'CANCELLED'
          ? 'The discovery task was stopped — leads from the finished part are kept'
          : enriching
            ? 'Buyer candidates are available. Contact enrichment is still running.'
            : 'The discovery task finished — leads are ready';
  await tx.notification.create({ data: { id, workspaceId, type: notificationType, refId: runId, title, titleEn } });
  return { kind: 'published', notification: { id, type: notificationType, refId: runId } };
}
