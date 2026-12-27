import { createHash } from 'node:crypto';
import type { Prisma, TaskRun } from '@prisma/client';
import { PROJECTION_UUID, isJsonObject } from './event-projection-input.js';

type Tx = Prisma.TransactionClient;
const PUBLICATION = 'discovery.terminal/v1';
const REVIEW = 'discovery.review/v1';
const DISPUTED = 'discovery.disputed/v1';
const DELIVERIES = new Map([
  ['DiscoveryRunCompleted', 'DONE'], ['DiscoveryRunPartial', 'PARTIAL'],
  ['DiscoveryRunFailed', 'FAILED'], ['DiscoveryRunCancelled', 'CANCELLED'],
]);

export function discoveryNotificationStatus(type: string): string | undefined {
  return DELIVERIES.get(type);
}

const REASONS = ['LATE_ADMISSION', 'LATE_REJECTION', 'LATE_COMPLETION', 'BINDING_CONFLICT',
  'RESULT_CONFLICT', 'EVENT_CHANGED', 'UNVERIFIED_ORIGIN', 'LEGACY_UNPROVEN'] as const;
type ReviewReason = (typeof REASONS)[number];
const reviewReason = (value: unknown) => REASONS.find(reason => reason === value) ?? 'UNVERIFIED_ORIGIN';

type Observation = {
  workspaceId: string;
  reason: ReviewReason;
  planId?: string | null;
  taskId?: string | null;
  taskRunId?: string | null;
  runId?: string | null;
  eventId?: string | null;
  status?: string | null;
  priorStatus?: string | null;
  fingerprint?: string | null;
  blockPublication?: boolean;
};

const uuid = (value: unknown) => typeof value === 'string' && PROJECTION_UUID.test(value) ? value.toLowerCase() : null;
const STATES = new Set(['QUEUED', 'RUNNING', 'ADMITTED', 'REJECTED', 'DONE', 'PARTIAL', 'CANCELLED', 'FAILED']);
const state = (value: unknown) => typeof value === 'string' && STATES.has(value) ? value : null;
const digest = (row: unknown) => createHash('sha256').update(JSON.stringify(row)).digest('hex');

// An event can name a real run and the wrong task. Only the dispatcher's
// verified binding can block every claim on that run.
function originKey(input: Pick<Observation, 'runId' | 'planId' | 'taskId' | 'taskRunId'>) {
  return digest([uuid(input.runId), uuid(input.planId), uuid(input.taskId), uuid(input.taskRunId)]);
}

// Like the original standalone dispatch receipt, these are workspace records,
// independent of the 24h HTTP cache. Workspace purge removes all three scopes.
async function append(tx: Tx, workspaceId: string, scope: string, key: string,
  responseBody: Prisma.InputJsonObject, responseStatus: number) {
  const written = await tx.idempotencyRecord.createMany({
    data: { workspaceId, scope, key, requestHash: digest(responseBody), responseStatus, responseBody,
      expiresAt: new Date('9999-12-31T00:00:00Z') },
    skipDuplicates: true,
  });
  return written.count === 1;
}

function receipt(tx: Tx, workspaceId: string, scope: string, key: string) {
  return tx.idempotencyRecord.findUnique({
    where: { workspaceId_scope_key: { workspaceId, scope, key } },
    select: { responseBody: true },
  });
}

export async function recordDiscoveryReview(tx: Tx, input: Observation) {
  const { workspaceId, reason } = input;
  const runId = uuid(input.runId);
  const body = {
    reason, runId, taskId: uuid(input.taskId), taskRunId: uuid(input.taskRunId), eventId: uuid(input.eventId),
    status: state(input.status), priorStatus: state(input.priorStatus),
    fingerprint: input.fingerprint && /^[a-f0-9]{64}$/u.test(input.fingerprint) ? input.fingerprint : null,
  };
  await append(tx, workspaceId, REVIEW, digest(body), body, 409);
  if (runId && (input.blockPublication || (input.planId && (reason === 'RESULT_CONFLICT' || reason === 'EVENT_CHANGED')))) {
    const key = input.blockPublication ? runId : originKey(input);
    await append(tx, workspaceId, DISPUTED, key, { reason, eventId: body.eventId }, 409);
  }
}

export async function reviewDiscoveryReceipts(tx: Tx, workspaceId: string, after?: string) {
  const rows = await tx.idempotencyRecord.findMany({
    where: { workspaceId, scope: REVIEW, ...(after ? { id: { gt: after } } : {}) },
    orderBy: { id: 'asc' }, take: 101,
    select: { id: true, responseBody: true, createdAt: true },
  });
  const data = rows.slice(0, 100).map(({ id, responseBody, createdAt }) => {
    const row = isJsonObject(responseBody) ? responseBody : {};
    return { id, createdAt, reason: reviewReason(row.reason), runId: uuid(row.runId), taskId: uuid(row.taskId),
      taskRunId: uuid(row.taskRunId), eventId: uuid(row.eventId), status: state(row.status),
      priorStatus: state(row.priorStatus) };
  });
  return { data, nextCursor: rows.length > 100 ? rows[99]!.id : null };
}

export async function wakeDiscoveryCompletions(tx: Tx, row: TaskRun) {
  const refs: Prisma.EventInboxWhereInput[] = [];
  if (row.candidateEventId) refs.push({ eventId: row.candidateEventId });
  for (const id of new Set([row.engineRunId, row.candidateRunId])) {
    if (id) refs.push({ aggregateId: { equals: id, mode: 'insensitive' } });
  }
  if (!refs.length) return;
  await tx.eventInbox.updateMany({
    where: { workspaceId: row.workspaceId, type: 'DiscoveryRunCompleted', projectionStatus: 'PENDING',
      projectionError: 'DISCOVERY_AWAITING_ADMISSION', OR: refs },
    data: { projectionNextAttemptAt: new Date() },
  });
}

export async function disputedRun(tx: Tx, workspaceId: string, runId: string, origin: Parameters<typeof originKey>[0]) {
  const saved = await tx.idempotencyRecord.findFirst({
    where: { workspaceId, scope: DISPUTED, key: { in: [runId, originKey(origin)] } },
    orderBy: { id: 'asc' }, select: { responseBody: true },
  });
  if (!saved) return null;
  return reviewReason(isJsonObject(saved.responseBody) ? saved.responseBody.reason : null);
}

export async function publishedRun(tx: Tx, workspaceId: string, runId: string) {
  const saved = await receipt(tx, workspaceId, PUBLICATION, runId);
  if (!saved) return null;
  if (!isJsonObject(saved.responseBody) || !state(saved.responseBody.status)) throw new Error('DISCOVERY_RECEIPT_INVALID');
  return saved.responseBody.status;
}

export function claimPublication(tx: Tx, workspaceId: string, runId: string, eventId: string,
  notificationId: string, status: string) {
  return append(tx, workspaceId, PUBLICATION, runId, { eventId, notificationId, status }, 201);
}

export async function verifiedDiscoveryNotifications(tx: Tx, workspaceId: string,
  rows: readonly { id: string; type: string; refId: string | null; userId: string | null }[]) {
  const ids = rows.filter(row => !row.userId && discoveryNotificationStatus(row.type))
    .flatMap(row => uuid(row.refId) ?? []);
  const valid = new Set<string>();
  if (!ids.length) return valid;
  const proofs = await tx.idempotencyRecord.findMany({
    where: { workspaceId, scope: PUBLICATION, key: { in: ids }, responseStatus: 201 },
    select: { key: true, responseBody: true },
  });
  const byRun = new Map(proofs.map(row => [row.key, row.responseBody]));
  for (const row of rows) {
    if (row.userId || !row.refId) continue;
    const recorded = byRun.get(row.refId.toLowerCase());
    if (isJsonObject(recorded) && recorded.notificationId === row.id && uuid(recorded.eventId)
        && discoveryNotificationStatus(row.type) && recorded.status === discoveryNotificationStatus(row.type)) valid.add(row.id);
  }
  return valid;
}
