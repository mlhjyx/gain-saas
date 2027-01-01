import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { DISCOVERY_DELIVERY_TARGETS, isDiscoveryDeliveryTarget, isStoredDiscoveryDeliveryTarget,
  isStreamingL2InProgress, type DiscoveryDeliveryTarget, type StoredDiscoveryDeliveryTarget } from '@gain-saas/shared';
import type { Prisma, TaskRun } from '@prisma/client';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import { sameEmployeeDiscoveryOrigin } from '../tenant/employee-discovery-authority.js';
import { personalAuthorityCurrent, personalSessionDeadline } from '../tenant/personal-authority.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { frozenRequest, lockRun } from './discovery-dispatch-state.js';

export { DISCOVERY_DELIVERY_TARGETS, isDiscoveryDeliveryTarget, type DiscoveryDeliveryTarget };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;

export interface DiscoveryMoreInput {
  actionId: string;
  resultVersion: string;
  deliveryTarget: StoredDiscoveryDeliveryTarget;
  resumeRunId?: string;
}

export type DiscoveryMoreAction = DiscoveryMoreInput & { sourceTaskRunId: string; startedAt: Date };
export type CheckedMoreAction = DiscoveryMoreAction & { sourceStatus: string };

// Keep the SaaS-only version outside the engine payload and its historical digest.
export function moreRequestBinding(hashes: IdempotencyService, engineHash: string, action: DiscoveryMoreAction) {
  const digest = hashes.requestHash(['acquisition.task_run.more/v1', engineHash, action.sourceTaskRunId, action.resultVersion]);
  // Tenant audit details are visible to administrators. Do not expose the
  // source, result version or a reusable request identifier in that view.
  return { digest, detail: { binding: hashes.requestHash(['acquisition.task_run.more.audit/v1', digest]) } };
}

// Only an unambiguously old request may follow the existing legacy flow.
// A missing or malformed managed snapshot cannot opt out of employee checks.
function legacyShape(run: TaskRun) {
  if (run.dispatchState === null) return run.dispatchSnapshot === null && run.engineRequestSha256 === null;
  try {
    const frozen = frozenRequest(run);
    return !('planIcpId' in frozen) && !('confirmationId' in frozen.body) && !run.executionRequestSha256;
  } catch {
    return false;
  }
}

// The first lookup runs before reading a live estimate. The same check runs
// again after preflight and under the allocation locks for concurrent callers.
export async function findMoreAttempt(tx: Prisma.TransactionClient, hashes: IdempotencyService,
  actor: Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role' | 'jti' | 'exp' | 'initialExp'>,
  taskId: string, action: DiscoveryMoreAction, allowLegacy = false) {
  const { workspaceId, userId } = actor;
  const { sourceTaskRunId, actionId, deliveryTarget, resumeRunId } = action;
  const conflict = () => new ConflictException({ error: { code: 'TASK_ATTEMPT_REQUEST_CONFLICT' } });
  const matches = await tx.taskRun.findMany({
    where: { workspaceId, OR: [{ attemptKey: actionId }, { id: actionId }] }, take: 2,
  });
  const [run] = matches;
  if (!run) return null;
  if (!matches.some(row => row.requestedBy === userId)) throw new NotFoundException({ error: { code: 'DISCOVERY_RUN_NOT_FOUND' } });
  if (matches.length !== 1 || run.id === actionId || run.attemptKey !== actionId || run.taskId !== taskId.toLowerCase()) throw conflict();
  if (allowLegacy && legacyShape(run)) return null;
  if (run.rerunOf !== sourceTaskRunId || !run.dispatchState || !run.engineRequestSha256) throw conflict();
  const binding = moreRequestBinding(hashes, run.engineRequestSha256, action);
  if (run.executionRequestSha256 !== binding.digest) throw conflict();
  let frozen;
  try { frozen = frozenRequest(run); } catch { throw conflict(); }
  const sourceRunId = frozen.body.resumeRunId;
  if (!frozen.body.confirmationId || !sourceRunId || frozen.body.deliveryTarget !== deliveryTarget
    || (resumeRunId !== undefined && resumeRunId !== sourceRunId)) throw conflict();
  const source = await tx.taskRun.findFirst({ where: {
    workspaceId, id: sourceTaskRunId, requestedBy: userId, taskId, planId: run.planId, engineRunId: sourceRunId,
    dispatchState: 'CONFIRMED',
  } });
  if (!source || !await sameEmployeeDiscoveryOrigin(tx, source, run)) throw conflict();
  const audits = await tx.auditLog.findMany({
    where: { workspaceId, action: 'acquisition.task_run.start', target: run.id },
    select: { realm: true, actorId: true, detail: true }, take: 2,
  });
  const [audit] = audits;
  if (audits.length !== 1 || audit?.realm !== 'tenant' || audit.actorId !== userId
    || !isDeepStrictEqual(audit.detail, binding.detail)) throw conflict();
  // Revalidate the session which requested the receipt, not the permission
  // from the historical allocation. A fresh login after a pause may read it.
  const exp = Math.min(actor.exp, actor.initialExp ?? actor.exp);
  if (!await personalSessionDeadline(tx, { ...actor, exp }, action.startedAt)) {
    throw new ForbiddenException({ error: { code: 'FORBIDDEN' } });
  }
  return { run, sourceRunId };
}

export interface DiscoveryEstimate {
  kind: 'estimate';
  currency: 'USD';
  estimatedCostCents: number | null;
  estimatedDurationSeconds: { lower: number; upper: number } | null;
  actualCostCents: number | null;
  actualDurationSeconds: number | null;
  source: 'engine_quote' | 'historical_run' | 'unavailable';
  assumptions: string[];
}

export function parseDiscoveryDeliveryTarget(value: unknown): DiscoveryDeliveryTarget {
  if (value === undefined) return 100;
  const normalized = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (!isDiscoveryDeliveryTarget(normalized)) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: `deliveryTarget 必须是 ${DISCOVERY_DELIVERY_TARGETS.join('、')}` } });
  }
  return normalized;
}

export function parseDiscoveryMoreInput(input: unknown): DiscoveryMoreInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '请求体必须是 JSON 对象' } });
  }
  const body = input as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.some((key) => !['actionId', 'resultVersion', 'deliveryTarget', 'resumeRunId'].includes(key))) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '再要更多只允许 actionId、resultVersion、deliveryTarget、resumeRunId' } });
  }
  if (typeof body.actionId !== 'string' || !UUID.test(body.actionId)) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'actionId 必须是 UUID' } });
  }
  if (typeof body.resultVersion !== 'string' || !SHA256.test(body.resultVersion)) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'resultVersion 必须是 64 位哈希' } });
  }
  if (body.deliveryTarget === undefined || body.deliveryTarget === null || body.deliveryTarget === '') {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '再要更多必须显式提供 deliveryTarget' } });
  }
  const resumeRunId = body.resumeRunId;
  if (resumeRunId !== undefined && (typeof resumeRunId !== 'string' || !UUID.test(resumeRunId))) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'resumeRunId 必须是 UUID' } });
  }
  return {
    actionId: body.actionId.toLowerCase(),
    resultVersion: body.resultVersion.toLowerCase(),
    // Locate the original receipt first. start() refuses any fresh allocation at this limit.
    deliveryTarget: body.deliveryTarget === 1000 ? 1000 : parseDiscoveryDeliveryTarget(body.deliveryTarget),
    ...(resumeRunId === undefined ? {} : { resumeRunId: String(resumeRunId).toLowerCase() }),
  };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, stable(entry)]));
}

/** Stable source-run fingerprint. It is only a binding token, never a billing receipt. */
export function discoveryResultVersion(value: unknown): string {
  const source = value as Record<string, unknown> | null;
  const stats = source?.stats as Record<string, unknown> | null;
  const delivery = stats?.streamingDelivery as Record<string, unknown> | null;
  // The frozen delivery identifies the expansion. Late diagnostics, e-mail counts and
  // additional suggestions may still change between a successful POST and its retry.
  const fingerprint = delivery?.version === 'streaming-delivery/v1' && typeof delivery.lockedAt === 'string'
    ? { id: source?.id, planId: source?.planId, taskRef: source?.taskRef, status: source?.status,
        target: stats?.deliveryTarget, version: delivery.version, lockedAt: delivery.lockedAt,
        deliveryTarget: delivery.deliveryTarget, lockedCount: delivery.lockedCount, resumedCount: delivery.resumedCount }
    : value;
  return createHash('sha256').update(JSON.stringify(stable(fingerprint))).digest('hex');
}

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function targetUnits(target: DiscoveryDeliveryTarget, fallback: number | null): number | null {
  if (target === 'all') return fallback;
  return target;
}

/**
 * Estimate only. It never reserves quota or calls an execution endpoint.
 * Engine quote fields are preferred. Historical duration is shown as a bounded
 * heuristic and is clearly labelled as an estimate.
 */
export function estimateDiscoveryRun(input: {
  target: DiscoveryDeliveryTarget;
  engineQuoteCents?: unknown;
  engineEstimatedVolume?: unknown;
  sourceDurationSeconds?: unknown;
  sourceTarget?: unknown;
  actualCostCents?: unknown;
}): DiscoveryEstimate {
  const quote = numeric(input.engineQuoteCents);
  const volume = numeric(input.engineEstimatedVolume);
  const sourceTarget = numeric(input.sourceTarget);
  const requestedUnits = targetUnits(input.target, volume ?? sourceTarget);
  const baselineUnits = sourceTarget ?? volume;
  const scale = requestedUnits !== null && baselineUnits && baselineUnits > 0
    ? Math.max(1, requestedUnits / baselineUnits) : null;
  const estimatedCostCents = quote === null ? null : Math.max(0, Math.ceil(quote * (scale ?? 1)));
  const sourceDuration = numeric(input.sourceDurationSeconds);
  const estimatedDurationSeconds = sourceDuration === null ? null : (() => {
    const projected = Math.max(1, Math.ceil(sourceDuration * (scale ?? 1)));
    return { lower: Math.max(1, Math.floor(projected * 0.8)), upper: Math.ceil(projected * 1.5) };
  })();
  return {
    kind: 'estimate',
    currency: 'USD',
    estimatedCostCents,
    estimatedDurationSeconds,
    actualCostCents: numeric(input.actualCostCents),
    actualDurationSeconds: sourceDuration,
    source: quote !== null ? 'engine_quote' : sourceDuration !== null ? 'historical_run' : 'unavailable',
    assumptions: [
      '估算不预留额度、不调用执行端点、不代表实际账单',
      ...(quote === null ? ['引擎未回读技术报价，费用保持未知'] : ['费用按引擎技术报价并按目标规模线性上界估算']),
      ...(sourceDuration === null ? ['没有可用历史耗时，时长保持未知'] : ['时长按源 run 历史耗时给出 80%–150% 区间']),
    ],
  };
}

export function assertMoreSource(input: {
  taskRunStatus: string;
  sourceRunId: string | null;
  requestedResumeRunId?: string;
  expectedSourceRunId: string;
  expectedResultVersion: string;
  resultVersion: string;
  sourceTarget?: unknown;
  requestedTarget: StoredDiscoveryDeliveryTarget;
}) {
  if (!['DONE', 'PARTIAL'].includes(input.taskRunStatus)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_REQUIRES_TERMINAL_RUN' } });
  }
  if (!input.sourceRunId || input.sourceRunId.toLowerCase() !== input.expectedSourceRunId.toLowerCase()) {
    throw new NotFoundException({ error: { code: 'DISCOVERY_RUN_NOT_FOUND' } });
  }
  if (input.requestedResumeRunId && input.requestedResumeRunId.toLowerCase() !== input.expectedSourceRunId.toLowerCase()) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_RESUME_BINDING_CONFLICT' } });
  }
  if (input.resultVersion.toLowerCase() !== input.expectedResultVersion.toLowerCase()) {
    throw new ConflictException({ error: { code: 'DISCOVERY_RESULT_VERSION_CHANGED' } });
  }
  const sourceTarget = input.sourceTarget;
  if (!isStoredDiscoveryDeliveryTarget(sourceTarget)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_SOURCE_TARGET_UNKNOWN' } });
  }
  // A stopped run can finish the original target, including “all”. Completed runs must expand it.
  if (input.taskRunStatus === 'PARTIAL' && input.requestedTarget === sourceTarget) return;
  if (sourceTarget === 'all' || (input.requestedTarget !== 'all' && input.requestedTarget <= sourceTarget)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_TARGET_NOT_GREATER' } });
  }
}

export function deliveryTargetOf(snapshot: unknown): StoredDiscoveryDeliveryTarget | undefined {
  const target = (snapshot as { body?: { deliveryTarget?: unknown } } | null)?.body?.deliveryTarget;
  return isStoredDiscoveryDeliveryTarget(target) ? target : undefined;
}

export function sourceDeliveryTarget(snapshot: unknown, stats: unknown): StoredDiscoveryDeliveryTarget {
  const frozen = deliveryTargetOf(snapshot);
  const reported = (stats as { deliveryTarget?: unknown } | null)?.deliveryTarget;
  if (reported !== undefined && (!isStoredDiscoveryDeliveryTarget(reported) || (frozen !== undefined && frozen !== reported))) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_SOURCE_BINDING_INVALID' } });
  }
  const target = frozen ?? reported;
  if (!isStoredDiscoveryDeliveryTarget(target)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_SOURCE_TARGET_UNKNOWN' } });
  }
  return target;
}

export function assertSourceBinding(source: Record<string, unknown>, run: {
  id: string; planId: string | null; engineRunId: string | null; status: string;
}, taskId: string) {
  if (isStreamingL2InProgress(undefined, source)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_EXECUTION_IN_PROGRESS' } });
  }
  const ref = source.taskRef as { taskId?: unknown; taskRunId?: unknown } | null;
  const same = (value: unknown, expected: string | null) =>
    typeof value === 'string' && value.toLowerCase() === expected?.toLowerCase();
  if (!same(source.id, run.engineRunId) || !same(source.planId, run.planId) ||
      !same(ref?.taskId, taskId) || !same(ref?.taskRunId, run.id) || source.status !== run.status) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_SOURCE_BINDING_INVALID' } });
  }
}

// Called under the plan and task locks after same-key replay. A second device cannot
// create another child of a source that has already been continued.
export async function assertLatestSource(tx: Prisma.TransactionClient, binding: {
  workspaceId: string; taskId: string; planId: string; requestedBy: string;
}, resumeRunId: string, action: CheckedMoreAction, managed: boolean) {
  await lockRun(tx, binding.workspaceId, action.sourceTaskRunId);
  const latest = await tx.taskRun.findFirst({
    where: { workspaceId: binding.workspaceId, taskId: binding.taskId, planId: binding.planId },
    orderBy: { attempt: 'desc' },
  });
  if (latest?.engineRunId !== resumeRunId.toLowerCase() || latest.requestedBy !== binding.requestedBy ||
      latest.id !== action.sourceTaskRunId || latest.status !== action.sourceStatus ||
      !['PARTIAL', 'DONE'].includes(latest.status) ||
      !await personalAuthorityCurrent(tx, binding.workspaceId, binding.requestedBy, latest.createdAt)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_RESULT_VERSION_CHANGED' } });
  }
  if (!managed && (!legacyShape(latest) || await tx.employeeDiscoveryRun.findUnique({
    where: { workspaceId_taskRunId: { workspaceId: binding.workspaceId, taskRunId: latest.id } }, select: { taskRunId: true },
  }))) throw new ForbiddenException({ error: { code: 'FORBIDDEN' } });
  return latest;
}
