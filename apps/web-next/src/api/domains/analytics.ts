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

import { ApiError, httpGet, httpPost, httpRequest } from '../http';
import type { WorkspaceUsageSummary } from './workspace';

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

export interface WeeklyReportSummary {
  weekStart?: string;
  weekEnd?: string;
  windowDays?: number;
  discovered?: number | null;
  qualified?: number | null;
  verifiedContacts?: number | null;
  outreachSent?: number | null;
  replied?: number | null;
  opportunities?: number | null;
  won?: number | null;
  highlights?: string[];
  [key: string]: unknown;
}

export interface VricBucket {
  bucketStart: string;
  bucketEnd?: string;
  granularity?: 'daily' | 'weekly' | string;
  icpId?: string | null;
  stratumKey?: string | null;
  discoveredCount: number | null;
  verifiedCount: number | null;
  reachableCount: number | null;
  inquiredCount: number | null;
  convertedCount: number | null;
  verificationRate?: number | null;
  reachabilityRate?: number | null;
  conversionRate?: number | null;
  [key: string]: unknown;
}

export interface MetricCatalogItem {
  code: string;
  name?: string;
  tier?: string;
  unit?: string;
  status?: string;
  description?: string | null;
  [key: string]: unknown;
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
  sourceKey?: string;
  providerKey?: string;
  sourceClass?: string;
  label?: string;
  discoveredCount: number | null;
  qualifiedCount: number | null;
  contactedCount?: number | null;
  repliedCount?: number | null;
  yieldRate: number | null;
  [key: string]: unknown;
}

export interface JudgmentStatsSummary {
  total?: number;
  accepted?: number;
  rejected?: number;
  pendingReview?: number;
  accuracyRate?: number | null;
  [key: string]: unknown;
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
  weeklyReport: AnalyticsBucketResult<WeeklyReportSummary>;
  sourceYield: AnalyticsBucketResult<SourceYieldBucket[]>;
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

/** 仅 Admin：GET /api/reports/weekly（获客与转化周报摘要）。 */
export const getWeeklyBusinessReport = (params: { from?: string; to?: string; icpId?: string } = {}, signal?: AbortSignal) =>
  httpGet<WeeklyReportSummary>('/reports/weekly', { params, noStore: true, signal });

/** 仅 Admin：构造多通道作战清表 CSV 导出地址（GET /api/reports/battle-csv）。 */
export function getBattleCsvExportUrl(params: { from?: string; to?: string; icpId?: string } = {}): string {
  const qs = new URLSearchParams();
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  if (params.icpId) qs.set('icpId', params.icpId);
  const suffix = qs.toString();
  return `/api/reports/battle-csv${suffix ? `?${suffix}` : ''}`;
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
  return unwrapList<VricBucket>(raw);
}

export async function getMetricsCatalog(signal?: AbortSignal) {
  const raw = await httpRequest<unknown>('/metrics/catalog', { method: 'GET', rawEnvelope: true, noStore: true, signal });
  return unwrapList<MetricCatalogItem>(raw).items;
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

export async function getSourceYieldMetrics(params: { from?: string; to?: string; icpId?: string } = {}, signal?: AbortSignal) {
  const raw = await httpRequest<unknown>('/metrics/source-yield', {
    method: 'GET', params, rawEnvelope: true, noStore: true, signal,
  });
  return unwrapList<SourceYieldBucket>(raw).items;
}

export const getJudgmentStats = (params: { icpId?: string; from?: string; to?: string } = {}, signal?: AbortSignal) =>
  httpGet<JudgmentStatsSummary>('/judgments/stats', { params, noStore: true, signal });

/** 仅 Admin：经营复盘首屏 4 组并行容错聚合（单桶降级互不拖垮整页）。 */
export async function fetchAnalyticsOverview(
  windowDays: 28 | 30 = 30,
  signal?: AbortSignal,
): Promise<AnalyticsOverviewBundle> {
  const [costReport, usageSummary, weeklyReport, sourceYield] = await Promise.allSettled([
    getOutreachCostReport(windowDays, signal),
    getAnalyticsUsageSummary(windowDays, signal),
    getWeeklyBusinessReport({}, signal),
    getSourceYieldMetrics({}, signal),
  ]);
  return {
    windowDays,
    costReport: settle(costReport),
    usageSummary: settle(usageSummary),
    weeklyReport: settle(weeklyReport),
    sourceYield: settle(sourceYield),
  };
}
