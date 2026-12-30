/**
 * 经营复盘（/analytics）业务域 API 客户端（仅 Admin！100% 对齐 apps/server 真实源码）。
 *
 * 后端路由源码对照：
 *  - apps/server/src/outreach/outreach-metrics.controller.ts:29-50（GET /api/outreach/cost-report、POST /api/outreach/metric-snapshots）
 *  - apps/server/src/outreach/outreach-reconciliation.controller.ts:13-17（GET /api/outreach/reconciliation，仅 Admin）
 *  - apps/server/src/tenant/workspace-context.controller.ts:77-172（GET /api/workspace/usage-summary?windowDays=28|30）
 *  - apps/server/src/bff/routes.ts:163-164（GET /api/reports/weekly、GET /api/reports/battle-csv，均仅 Admin）
 *  - apps/server/src/bff/routes.ts:172（GET /api/judgments/stats）
 *  - apps/server/src/bff/routes.ts:176-180（GET /api/metrics/{vric,catalog,observations,rollups,source-yield}）
 *
 * 设计约束与口径铁律：
 *  - 页面路由 `/analytics` 仅对 Admin 开放，Member 在路由守卫与侧边栏零 403 隐藏，严禁在 Member 会话中预取；
 *  - 已彻底剔除旧站 120 行研发草稿噪声（无试验性草稿拼接、无伪造占位指标、无零填充缺侧断线）；
 *  - 缺侧数据严格保留 `null` 语义（绝不以 0 冒充缺失），Wilson 95% 区间与 UNAVAILABLE 状态原样透出。
 */

import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';
import { ApiError, httpGet, httpPost, httpRequest } from '../http';
import type { WorkspaceUsageSummary } from './workspace';

dayjs.extend(utc);
dayjs.extend(isoWeek);

// ── 1. 外联成本报表与指标快照类型（对齐 outreach-metrics.service.ts） ──

export interface WilsonInterval {
  low: number;
  high: number;
}

export type CohortRateUnavailableReason =
  | 'MISSING_SEND_EVIDENCE'
  | 'MISSING_EVENT_ATTRIBUTION'
  | 'NO_ELIGIBLE_SENDS'
  | 'INVALID_COUNTS'
  | 'MISSING_REPLY_ATTRIBUTION_AND_DELIVERY_EVIDENCE';

export type CohortRate =
  | { status: 'MEASURED'; value: number; wilson95: WilsonInterval; numerator: number; denominator: number }
  | { status: 'UNAVAILABLE'; reason: CohortRateUnavailableReason | string; value: null; wilson95: null; numerator?: null; denominator?: null };

export interface OutreachWindowMetrics {
  sent: number;
  eligibleSent: number;
  hardBounces: number;
  dsnBounces: number;
  complaints: number;
  replies: number;
  unsubscribes: number;
  optOuts: number;
  oneClickUnsubscribes: number;
  meetings: number;
  windowStart: string;
  windowEnd: string;
  definitionVersion: string;
  costMicros: number;
  rates: {
    hardBounceRate: CohortRate;
    complaintRate: CohortRate;
    replyRate: CohortRate;
    optOutRate: CohortRate;
    rr1?: CohortRate;
    rr3?: CohortRate;
  };
}

export interface OutreachCostReport {
  channel: 'email' | string;
  windowDays: number;
  definitionVersion: string;
  metrics: OutreachWindowMetrics;
  costPerMeetingMicros: number | null;
  costPerSentMicros: number | null;
  limitations: string[];
}

export interface OutreachMetricSnapshotRow {
  id: string;
  workspaceId: string;
  channel: string;
  metric: string;
  numerator: number;
  denominator: number;
  windowStart: string;
  windowEnd: string;
  definitionVersion: string;
  costMicros: number;
  createdAt?: string;
}

export interface OutreachReconciliationReport {
  date?: string;
  day?: string;
  matched?: boolean;
  diffCount?: number;
  gaps?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

// ── 2. 漏斗、周报与 BFF 引擎指标类型（保留缺侧 null 断线语义） ──

interface ReachMeasurement {
  numerator?: number;
  denominator?: number | null;
  value: number | null;
}

interface TrendRow {
  bucket?: string;
  bucketStart?: string;
  stratumKey?: string | null;
  strict?: ReachMeasurement | number | null;
  plus?: ReachMeasurement | number | null;
  discoveredCount?: number | null;
  verifiedCount?: number | null;
  reachableCount?: number | null;
  inquiredCount?: number | null;
  convertedCount?: number | null;
}

export interface VricBucket extends TrendRow {
  bucketStart: string;
  strict?: number | null;
  plus?: number | null;
}

// Engine reach is measured per 1,000 companies. Never treat a missing side as zero.
function perThousand(side: TrendRow['strict']): number | null {
  if (typeof side === 'number') return Number.isFinite(side) ? side : null;
  if (!side || !Number.isFinite(side.value)) return null;
  if ('denominator' in side && (!side.denominator || side.denominator < 0)) return null;
  return side.value;
}

function mapTrend(row: TrendRow): VricBucket {
  const { bucket, bucketStart, strict, plus, ...rest } = row;
  const period = bucket ?? bucketStart ?? '';
  if ('strict' in row || 'plus' in row) {
    return { ...rest, bucketStart: period, strict: perThousand(strict), plus: perThousand(plus) };
  }
  return { ...rest, bucketStart: period };
}

export interface MetricCatalogItem {
  metricId: string;
  version?: number;
  name?: string;
  tier?: string;
  unit?: string;
  status?: string;
  definition?: string | null;
}

export interface MetricObservation {
  id?: string;
  metricCode: string;
  observedAt: string;
  value: number | null;
  numerator?: number | null;
  denominator?: number | null;
  stratumKey?: string | null;
  status?: string | null;
  [key: string]: unknown;
}

export interface MetricRollup {
  metricCode: string;
  bucketStart: string;
  bucketEnd?: string;
  granularity?: string;
  value: number | null;
  numerator?: number | null;
  denominator?: number | null;
  stratumKey?: string | null;
  status?: string | null;
  [key: string]: unknown;
}

export interface SourceYieldBucket {
  bucket?: string;
  sourceKey?: string;
  providerKey?: string;
  sourceClass?: string;
  label?: string;
  discoveredCount: number | null;
  qualifiedCount: number | null;
  yieldRate?: number | null;
}

type SourceRow = Partial<SourceYieldBucket> & { recordCount?: number; newQualifiedCount?: number };

export interface JudgmentStatsSummary {
  windowDays?: number;
  byStatus?: Record<string, number>;
  overturn?: { resolved: number; overturned: number; rate: number | null };
  total?: number;
  accepted?: number;
  rejected?: number;
  pendingReview?: number;
  accuracyRate?: number | null;
}

export interface AnalyticsWindowQuery {
  from?: string;
  to?: string;
  granularity?: 'daily' | 'weekly';
  icpId?: string;
  metricCode?: string;
  cursor?: string;
  limit?: number;
}

export interface AnalyticsBucketResult<T> {
  ok: boolean;
  data: T | null;
  error: ApiError | null;
}

export interface AnalyticsOverviewBundle {
  windowDays: 28 | 30;
  costReport: AnalyticsBucketResult<OutreachCostReport>;
  usageSummary: AnalyticsBucketResult<WorkspaceUsageSummary>;
}

function assertWindowDays(days: number): number {
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'windowDays 必须是 1..90 的整数' });
  }
  return days;
}

function settle<T>(r: PromiseSettledResult<T>): AnalyticsBucketResult<T> {
  if (r.status === 'fulfilled') return { ok: true, data: r.value, error: null };
  const error = r.reason instanceof ApiError
    ? r.reason
    : new ApiError({ status: 0, code: 'ANALYTICS_BUCKET_FAILED', message: r.reason instanceof Error ? r.reason.message : 'ANALYTICS_BUCKET_FAILED' });
  return { ok: false, data: null, error };
}

function unwrapList<T>(raw: unknown): { items: T[]; nextCursor: string | null; hasMore: boolean } {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const dataNode = rec.data;
  const items = Array.isArray(dataNode)
    ? (dataNode as T[])
    : Array.isArray((dataNode as Record<string, unknown> | undefined)?.items)
      ? ((dataNode as { items: T[] }).items)
      : Array.isArray(rec.items)
        ? (rec.items as T[])
        : [];
  const page = (rec.page ?? (dataNode && typeof dataNode === 'object' ? (dataNode as Record<string, unknown>).page : undefined)) as
    | { next_cursor?: string | null; nextCursor?: string | null; has_more?: boolean; hasMore?: boolean }
    | undefined;
  const nextCursor = page?.nextCursor ?? page?.next_cursor ?? null;
  return { items, nextCursor, hasMore: Boolean(page?.hasMore ?? page?.has_more ?? nextCursor) };
}

// ── 3. 核心经营概览、发信/回复成本、对账与周报导出 API（均仅 Admin） ──

/** GET /api/outreach/cost-report?windowDays=1..90（经营复盘主口径，含退信/投诉/退订 Wilson 95% 区间）。 */
export const getOutreachCostReport = (windowDays = 30, signal?: AbortSignal) =>
  httpGet<OutreachCostReport>('/outreach/cost-report', {
    params: { windowDays: assertWindowDays(windowDays) }, noStore: true, signal,
  });

/** 仅 Admin：POST /api/outreach/metric-snapshots（冻结经营复盘窗口指标快照）。 */
export const createOutreachMetricSnapshot = (windowDays?: number) =>
  httpPost<OutreachMetricSnapshotRow[]>(
    '/outreach/metric-snapshots',
    windowDays === undefined ? {} : { windowDays: assertWindowDays(windowDays) },
    { noStore: true },
  );

/** GET /api/workspace/usage-summary?windowDays=28|30（实体规模、30 日发信量与存储配额水位）。 */
export const getAnalyticsUsageSummary = (windowDays: 28 | 30 = 30, signal?: AbortSignal) =>
  httpGet<WorkspaceUsageSummary>('/workspace/usage-summary', { params: { windowDays }, noStore: true, signal });

export type ReportKind = 'weekly' | 'battle-csv';

export function isReportProfileId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

// 28 December always belongs to the last ISO week of that year.
export function isReportWeek(week: string): boolean {
  if (!/^[2-9]\d{3}-W\d{2}$/.test(week)) return false;
  const number = Number(week.slice(6));
  return number >= 1 && number <= dayjs.utc(`${week.slice(0, 4)}-12-28`).isoWeek();
}

// Both GETs record export decisions. Only call from an explicit download action.
export async function downloadAnalyticsReport(
  kind: ReportKind, icpId: string, rawWeek?: string, signal?: AbortSignal, includeReviewable = false,
) {
  const week = rawWeek?.trim() || undefined;
  // Filtering by week is based on an acceptance decision. Pending matches have no such date.
  if (!isReportProfileId(icpId) || (week && !isReportWeek(week)) ||
      (includeReviewable && (kind !== 'battle-csv' || week))) {
    throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'Invalid report selection' });
  }
  const { file, headers } = await httpRequest<{ file: Blob; headers: Headers }>(`/reports/${kind}`, {
    params: { icpId, week, ...(includeReviewable ? { scope: 'reviewable' } : {}) }, responseType: 'csv', noStore: true, signal,
  });
  const reportedWeek = headers.get('x-report-week');
  signal?.throwIfAborted();
  const period = reportedWeek ?? week ?? (kind === 'battle-csv' ? 'all' : undefined);
  if ((reportedWeek !== null && !isReportWeek(reportedWeek) && reportedWeek !== 'all') ||
      (week && period !== week) || (kind === 'weekly' && period === 'all') ||
      (kind === 'battle-csv' && !week && period !== 'all')) {
    throw new ApiError({ status: 200, code: 'REPORT_PERIOD_MISMATCH', message: 'Unexpected report period' });
  }
  const rows = headers.get('x-report-rows');
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${kind === 'weekly' ? 'weekly' : includeReviewable ? 'battle-reviewable' : 'battle'}-report-${period || (kind === 'weekly' ? 'current' : 'all')}-${icpId}.csv`;
  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return { kind, period, includeReviewable, rows: rows && /^\d+$/.test(rows) ? Number(rows) : null };
}

/** 仅 Admin：GET /api/outreach/reconciliation?date=YYYY-MM-DD（发送台账日对账报告）。 */
export const getOutreachReconciliation = (date?: string, signal?: AbortSignal) =>
  httpGet<OutreachReconciliationReport>('/outreach/reconciliation', {
    params: date ? { date } : undefined, noStore: true, signal,
  });

// ── 4. 寻源漏斗、VRIC 趋势、渠道产出率与判定统计 API ──

export async function getVricMetrics(params: AnalyticsWindowQuery = {}, signal?: AbortSignal) {
  const raw = await httpRequest<unknown>('/metrics/vric', {
    method: 'GET', params: params as Record<string, string | number | undefined>, rawEnvelope: true, noStore: true, signal,
  });
  const result = unwrapList<TrendRow>(raw);
  return { ...result, items: result.items.map(mapTrend) };
}

export async function getMetricsCatalog(signal?: AbortSignal) {
  const raw = await httpRequest<unknown>('/metrics/catalog', { method: 'GET', rawEnvelope: true, noStore: true, signal });
  type CatalogRow = Partial<MetricCatalogItem> & { code?: string; description?: string | null };
  return unwrapList<CatalogRow>(raw).items.map((row): MetricCatalogItem => ({
    ...row,
    metricId: row.metricId ?? row.code ?? '',
    definition: row.definition ?? row.description,
  }));
}

export async function getMetricObservations(params: AnalyticsWindowQuery = {}, signal?: AbortSignal) {
  const raw = await httpRequest<unknown>('/metrics/observations', {
    method: 'GET', params: params as Record<string, string | number | undefined>, rawEnvelope: true, noStore: true, signal,
  });
  return unwrapList<MetricObservation>(raw);
}

export async function getMetricRollups(params: AnalyticsWindowQuery = {}, signal?: AbortSignal) {
  const raw = await httpRequest<unknown>('/metrics/rollups', {
    method: 'GET', params: params as Record<string, string | number | undefined>, rawEnvelope: true, noStore: true, signal,
  });
  return unwrapList<MetricRollup>(raw);
}

export async function getSourceYieldMetrics(
  params: { from?: string; to?: string; granularity?: 'day' | 'week'; limit?: number } = {},
  signal?: AbortSignal,
) {
  const raw = await httpRequest<unknown>('/metrics/source-yield', {
    method: 'GET', params, rawEnvelope: true, noStore: true, signal,
  });
  const result = unwrapList<SourceRow>(raw);
  const items = result.items.map((row): SourceYieldBucket => ({
    ...row,
    discoveredCount: row.recordCount ?? row.discoveredCount ?? null,
    qualifiedCount: row.newQualifiedCount ?? row.qualifiedCount ?? null,
  }));
  return { ...result, items };
}

export async function getJudgmentStats(days: number, signal?: AbortSignal) {
  const stats = await httpGet<JudgmentStatsSummary>('/judgments/stats', {
    params: { window: assertWindowDays(days) }, noStore: true, signal,
  });
  if (stats.overturn) {
    const status = stats.byStatus;
    return {
      kind: 'review' as const,
      days: stats.windowDays ?? days,
      rate: stats.overturn.resolved > 0 ? stats.overturn.rate : null,
      resolved: stats.overturn.resolved,
      overturned: stats.overturn.overturned,
      pending: status ? (status.queued ?? 0) + (status.in_review ?? 0) : null,
    };
  }
  const hasAccuracy = typeof stats.accuracyRate === 'number';
  return {
    kind: hasAccuracy ? 'accuracy' as const : 'acceptance' as const,
    days,
    rate: stats.accuracyRate ?? (stats.total && stats.total > 0 && stats.accepted != null ? stats.accepted / stats.total : null),
    accepted: stats.accepted,
    rejected: stats.rejected,
    pending: stats.pendingReview,
  };
}

/** Admin overview reads only. CSV exports must never run on page load. */
export async function fetchAnalyticsOverview(
  windowDays: 28 | 30 = 30,
  signal?: AbortSignal,
): Promise<AnalyticsOverviewBundle> {
  const [costReport, usageSummary] = await Promise.allSettled([
    getOutreachCostReport(windowDays, signal),
    getAnalyticsUsageSummary(windowDays, signal),
  ]);
  return {
    windowDays,
    costReport: settle(costReport),
    usageSummary: settle(usageSummary),
  };
}
