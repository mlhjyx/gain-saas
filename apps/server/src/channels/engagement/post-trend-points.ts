import type { NormalizedCoreMetrics } from './post-metrics.normalizer.js';

export interface PostMetricHistoryPoint {
  readonly bucketAt: string;
  readonly viewsCount: number | null;
  readonly reachCount: number | null;
  readonly likesCount: number | null;
  readonly commentsCount: number | null;
  readonly sharesCount: number | null;
  readonly savesCount: number | null;
}

/**
 * 固定 21 个帖子生命周期检查点槽位：
 * - 0–24 小时：6 个槽位（h0 / h1 / h3 / h6 / h12 / h18）
 * - 第 1–6 天：每天 1 个槽位（d1 .. d6）
 * - 第 7–29 天：每 3 天 1 个槽位（d7 / d10 / d13 / d16 / d19 / d22 / d25 / d28）
 * - 第 30 天及以上：终态槽位 d30 原地更新，永久不再增加新节点
 */
export const TREND_SLOT_ORDER = [
  'h0', 'h1', 'h3', 'h6', 'h12', 'h18',
  'd1', 'd2', 'd3', 'd4', 'd5', 'd6',
  'd7', 'd10', 'd13', 'd16', 'd19', 'd22', 'd25', 'd28',
  'd30',
] as const;

export type TrendSlot = (typeof TREND_SLOT_ORDER)[number];

const SLOT_INDEX = new Map<string, number>(TREND_SLOT_ORDER.map((slot, index) => [slot, index]));
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export interface CompactTrendPoint {
  slot: TrendSlot;
  at: string;
  v: number | null;
  r: number | null;
  l: number | null;
  c: number | null;
  sh: number | null;
  sv: number | null;
}

export function computeTrendSlot(publishedAt: Date, asOf: Date): TrendSlot {
  const ageHours = Math.max(0, (asOf.getTime() - publishedAt.getTime()) / 3_600_000);
  if (ageHours < 1) return 'h0';
  if (ageHours < 3) return 'h1';
  if (ageHours < 6) return 'h3';
  if (ageHours < 12) return 'h6';
  if (ageHours < 18) return 'h12';
  if (ageHours < 24) return 'h18';
  if (ageHours < 168) {
    const day = Math.floor(ageHours / 24);
    return `d${day}` as TrendSlot;
  }
  if (ageHours < 720) {
    const day = 7 + Math.floor((ageHours - 168) / 72) * 3;
    return `d${day}` as TrendSlot;
  }
  return 'd30';
}

export function parseStoredTrendPoints(raw: unknown): CompactTrendPoint[] {
  if (!Array.isArray(raw)) return [];
  const bySlot = new Map<TrendSlot, CompactTrendPoint>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const slot = typeof obj.slot === 'string' && SLOT_INDEX.has(obj.slot) ? (obj.slot as TrendSlot) : null;
    const at = typeof obj.at === 'string' && !Number.isNaN(Date.parse(obj.at)) ? obj.at : null;
    if (!slot || !at) continue;
    const point: CompactTrendPoint = {
      slot,
      at,
      v: nullableCount(obj.v),
      r: nullableCount(obj.r),
      l: nullableCount(obj.l),
      c: nullableCount(obj.c),
      sh: nullableCount(obj.sh),
      sv: nullableCount(obj.sv),
    };
    const prev = bySlot.get(slot);
    if (!prev || Date.parse(point.at) >= Date.parse(prev.at)) {
      bySlot.set(slot, point);
    }
  }
  return sortTrendPoints([...bySlot.values()]);
}

export function mergeTrendPoint(
  existingRaw: unknown,
  publishedAt: Date,
  asOf: Date,
  core: NormalizedCoreMetrics,
): CompactTrendPoint[] {
  const existing = parseStoredTrendPoints(existingRaw);
  const bySlot = new Map<TrendSlot, CompactTrendPoint>(existing.map((pt) => [pt.slot, pt]));
  const slot = computeTrendSlot(publishedAt, asOf);
  const atIso = asOf.toISOString();
  const prev = bySlot.get(slot);

  if (prev && Date.parse(atIso) < Date.parse(prev.at)) {
    return existing;
  }

  bySlot.set(slot, {
    slot,
    at: atIso,
    v: clampCount(core.viewsCount) ?? prev?.v ?? null,
    r: clampCount(core.reachCount) ?? prev?.r ?? null,
    l: clampCount(core.likesCount) ?? prev?.l ?? null,
    c: clampCount(core.commentsCount) ?? prev?.c ?? null,
    sh: clampCount(core.sharesCount) ?? prev?.sh ?? null,
    sv: clampCount(core.savesCount) ?? prev?.sv ?? null,
  });

  return sortTrendPoints([...bySlot.values()]);
}

/**
 * 滚动发布兼容：若 v25 进程在 v26 迁移后更新了 post_metrics_current（未写 trend_points），
 * 先将较新的 current 快照补齐进对应生命周期槽位，避免混跑期采样断点。
 */
export function reconcileCurrentIntoTrendPoints(
  existingRaw: unknown,
  publishedAt: Date,
  currentAsOf: Date | null,
  currentCore: NormalizedCoreMetrics | null,
): CompactTrendPoint[] {
  const existing = parseStoredTrendPoints(existingRaw);
  if (!currentAsOf || !currentCore) return existing;
  const latestTrendMs = existing.reduce((max, pt) => Math.max(max, Date.parse(pt.at)), -Infinity);
  if (currentAsOf.getTime() > latestTrendMs) {
    return mergeTrendPoint(existing, publishedAt, currentAsOf, currentCore);
  }
  return existing;
}

export function toHistoryPoints(raw: unknown): PostMetricHistoryPoint[] {
  return parseStoredTrendPoints(raw).map((pt) => ({
    bucketAt: pt.at,
    viewsCount: pt.v,
    reachCount: pt.r,
    likesCount: pt.l,
    commentsCount: pt.c,
    sharesCount: pt.sh,
    savesCount: pt.sv,
  }));
}

function sortTrendPoints(points: CompactTrendPoint[]): CompactTrendPoint[] {
  return points.sort((a, b) => {
    const slotDiff = (SLOT_INDEX.get(a.slot) ?? 999) - (SLOT_INDEX.get(b.slot) ?? 999);
    if (slotDiff !== 0) return slotDiff;
    return Date.parse(a.at) - Date.parse(b.at);
  });
}

function clampCount(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  return value > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : Math.trunc(value);
}

function nullableCount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : Math.trunc(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    try {
      const big = BigInt(value);
      return big > MAX_SAFE_BIGINT ? Number.MAX_SAFE_INTEGER : Number(big);
    } catch {
      return null;
    }
  }
  return null;
}
