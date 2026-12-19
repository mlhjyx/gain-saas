import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';

export const DISCOVERY_DELIVERY_TARGETS = [100, 200, 500, 1000, 'all'] as const;
export type DiscoveryDeliveryTarget = (typeof DISCOVERY_DELIVERY_TARGETS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;

export interface DiscoveryMoreInput {
  actionId: string;
  resultVersion: string;
  deliveryTarget: DiscoveryDeliveryTarget;
  resumeRunId?: string;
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

export function isDiscoveryDeliveryTarget(value: unknown): value is DiscoveryDeliveryTarget {
  return DISCOVERY_DELIVERY_TARGETS.includes(value as DiscoveryDeliveryTarget);
}

export function parseDiscoveryDeliveryTarget(value: unknown): DiscoveryDeliveryTarget {
  if (value === undefined || value === '') return 100;
  const normalized = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!isDiscoveryDeliveryTarget(normalized)) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'deliveryTarget 必须是 100、200、500、1000 或 all' } });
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
    deliveryTarget: parseDiscoveryDeliveryTarget(body.deliveryTarget),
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
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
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
  requestedTarget: DiscoveryDeliveryTarget;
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
  if (sourceTarget !== 'all' && (typeof sourceTarget !== 'number' || !Number.isSafeInteger(sourceTarget) || sourceTarget < 0)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_SOURCE_TARGET_UNKNOWN' } });
  }
  if (sourceTarget === 'all' || (input.requestedTarget !== 'all' && input.requestedTarget <= sourceTarget)) {
    throw new ConflictException({ error: { code: 'DISCOVERY_MORE_TARGET_NOT_GREATER' } });
  }
}
