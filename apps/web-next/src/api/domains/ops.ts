/**
 * 壳 ③ 物理独立内部运营台（/ops/*）与平台入驻审核（/platform-admin/*）API 客户端。
 *
 * 物理隔离铁律（严禁违背）：
 *  - 零引入租户 `../http`、`../realtime/auth-sync` 或 `sessionStore`；
 *  - 使用独立原生 `fetch` 通道（`credentials: 'same-origin'`、`cache: 'no-store'`），
 *    仅携带运维独立 Cookie `saas_ops_session`（或平台管理独立 Cookie）；
 *  - 任意 401 响应均由壳 ③ 局部接管并抛 `OpsApiError`，100% 豁免租户 401 全局踢出，绝不污染租户壳 ② `sessionStore`！
 *
 * 后端路由源码对照：
 *  - apps/server/src/ops/ops-auth.controller.ts:19-57（POST /api/ops/auth/login、GET session、POST logout）
 *  - apps/server/src/ops/ops.controller.ts:45-476（overview/alerts/workspaces/users/providers/channels/sources/audit/schedules/workflows/campaign-metrics）
 *  - apps/server/src/ops/dispatch-review.controller.ts:17-116（GET/POST /api/ops/workspaces/:workspaceId/dispatch-reviews*）
 *  - apps/server/src/ops/event-quarantine.controller.ts:22-62（GET/POST /api/ops/workspaces/:workspaceId/event-quarantine*）
 *  - apps/server/src/ops/ops-attribution.controller.ts:15-18（GET /api/ops/workspaces/:id/attribution）
 *  - apps/server/src/ops/ops-platform-capabilities.controller.ts:24-128（provider-health / ops-agents / evaluation/*）
 *  - apps/server/src/cooperation/cooperation-ops.controller.ts:26-78（/api/ops/cooperation-intents*）
 *  - apps/server/src/channels/runtime/channel-ops-diagnostics.controller.ts:12-55（/api/ops/channel-runtime/*）
 *  - apps/server/src/admin/{auth,applications,desk}.controller.ts（/api/admin/v1/* 企业入驻审核独立管理域）
 */

export const OPS_SESSION_COOKIE_NAME = 'saas_ops_session' as const;

const enc = encodeURIComponent;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_OPS_TIMEOUT_MS = 30_000;

export class OpsApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly requestId?: string;
  readonly isNetwork: boolean;
  readonly isTimeout: boolean;

  constructor(init: {
    status: number; code: string; message: string; details?: unknown;
    requestId?: string; isNetwork?: boolean; isTimeout?: boolean;
  }) {
    super(init.message);
    this.name = 'OpsApiError';
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.requestId = init.requestId;
    this.isNetwork = Boolean(init.isNetwork);
    this.isTimeout = Boolean(init.isTimeout);
  }
}

interface IsolatedFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  params?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  rawEnvelope?: boolean;
}

function buildIsolatedUrl(base: '/api/ops' | '/api/admin/v1', path: string, params?: IsolatedFetchOptions['params']): string {
  const norm = `${base}${path.startsWith('/') ? path : `/${path}`}`;
  if (!params) return norm;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const suffix = qs.toString();
  return suffix ? `${norm}?${suffix}` : norm;
}

async function isolatedRequest<T>(
  base: '/api/ops' | '/api/admin/v1',
  path: string,
  options: IsolatedFetchOptions = {},
): Promise<T> {
  const { method = 'GET', params, body, signal, timeoutMs = DEFAULT_OPS_TIMEOUT_MS, rawEnvelope } = options;
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : undefined;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(buildIsolatedUrl(base, path, params), {
      method, credentials: 'same-origin', cache: 'no-store', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    throw new OpsApiError({
      status: 0,
      code: timedOut ? 'OPS_REQUEST_TIMEOUT' : 'OPS_NETWORK_ERROR',
      message: err instanceof Error ? err.message : 'Network error',
      isNetwork: true, isTimeout: timedOut,
    });
  }
  if (timer) clearTimeout(timer);
  signal?.removeEventListener('abort', onAbort);

  const text = await res.text().catch(() => '');
  let parsed: unknown = null;
  if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }

  if (!res.ok || (parsed && typeof parsed === 'object' && 'error' in parsed)) {
    const rec = (parsed && typeof parsed === 'object' ? parsed : null) as Record<string, unknown> | null;
    const err = (rec?.error && typeof rec.error === 'object' ? rec.error : null) as Record<string, unknown> | null;
    const code = typeof err?.code === 'string' ? err.code : typeof rec?.code === 'string' ? rec.code : `HTTP_${res.status}`;
    const message = typeof err?.message === 'string' ? err.message : typeof rec?.message === 'string' ? rec.message : `HTTP ${res.status}`;
    throw new OpsApiError({
      status: res.status, code, message, details: err?.details,
      requestId: res.headers.get('x-request-id') ?? undefined,
    });
  }
  if (rawEnvelope) return parsed as T;
  return (parsed && typeof parsed === 'object' && 'data' in parsed ? (parsed as { data: T }).data : parsed) as T;
}

const opsGet = <T>(path: string, opts?: Omit<IsolatedFetchOptions, 'method' | 'body'>) => isolatedRequest<T>('/api/ops', path, { ...opts, method: 'GET' });
const opsPost = <T>(path: string, body?: unknown, opts?: Omit<IsolatedFetchOptions, 'method' | 'body'>) => isolatedRequest<T>('/api/ops', path, { ...opts, method: 'POST', body });
const opsPut = <T>(path: string, body?: unknown, opts?: Omit<IsolatedFetchOptions, 'method' | 'body'>) => isolatedRequest<T>('/api/ops', path, { ...opts, method: 'PUT', body });
const opsPatch = <T>(path: string, body?: unknown, opts?: Omit<IsolatedFetchOptions, 'method' | 'body'>) => isolatedRequest<T>('/api/ops', path, { ...opts, method: 'PATCH', body });
const opsDelete = <T>(path: string, opts?: Omit<IsolatedFetchOptions, 'method' | 'body'>) => isolatedRequest<T>('/api/ops', path, { ...opts, method: 'DELETE' });

function assertUuid(id: string, field: string): string {
  const t = id.trim();
  if (!UUID_RE.test(t)) throw new OpsApiError({ status: 400, code: 'VALIDATION', message: `${field} 必须是有效 UUID` });
  return t;
}

// ── 1. 运营台认证（独立 Cookie saas_ops_session，ops-auth.controller.ts） ──

export interface OpsUserView { id: string; email: string }
export const opsLogin = (payload: { email: string; password: string }) =>
  opsPost<{ user: OpsUserView }>('/auth/login', payload);
export const getOpsSession = (signal?: AbortSignal) =>
  opsGet<{ user: OpsUserView }>('/auth/session', { signal });
export const opsLogout = () =>
  opsPost<{ ok: boolean }>('/auth/logout', {});

// ── 2. 派单复核（dispatch-review.controller.ts）与事件隔离重放（event-quarantine.controller.ts） ──

export type OpsDispatchReviewAction = 'claim' | 'recheck' | 'authorize-resume' | 'abandon';
export interface OpsDispatchReviewItem {
  taskRunId: string; workspaceId: string; reason: string; reviewSince: string | null;
  claimedBy: string | null; authorizedAt: string | null; abandonedAt: string | null; closedAt: string | null;
  memberLeft: boolean; abandonAfter: string | null; canAbandon: boolean;
  run: {
    taskId: string; planId: string; requestedBy: string; attemptKey: string;
    dispatchState: string; engineRequestSha256: string | null; engineRunId: string | null;
    dispatchVersion: number; misses: number; checkCount: number; dispatchError: string | null;
    effectiveAttemptId: string;
  };
}
export interface OpsDispatchReviewActionInput {
  action: OpsDispatchReviewAction; expectedVersion: number;
  originalBindingVerified?: boolean; v4KeyRetained?: boolean; noDeletionOrPurge?: boolean;
  senderStoppedVerified?: boolean; reason?: string;
}

export async function listOpsDispatchReviews(
  workspaceId: string,
  params: { view?: 'open' | 'abandoned'; after?: string } = {},
  signal?: AbortSignal,
) {
  const raw = await opsGet<{ data?: OpsDispatchReviewItem[]; nextCursor?: string | null }>(
    `/workspaces/${enc(assertUuid(workspaceId, 'workspaceId'))}/dispatch-reviews`,
    { params, rawEnvelope: true, signal },
  );
  return { items: Array.isArray(raw?.data) ? raw.data : [], nextCursor: raw?.nextCursor ?? null };
}

export const actOpsDispatchReview = (workspaceId: string, taskRunId: string, payload: OpsDispatchReviewActionInput) => {
  if (!Number.isSafeInteger(payload.expectedVersion) || payload.expectedVersion < 0) {
    throw new OpsApiError({ status: 400, code: 'VALIDATION', message: 'expectedVersion 必须是非负整数' });
  }
  return opsPost<{ taskRunId: string; dispatchVersion: number }>(
    `/workspaces/${enc(assertUuid(workspaceId, 'workspaceId'))}/dispatch-reviews/${enc(assertUuid(taskRunId, 'taskRunId'))}/actions`,
    payload,
  );
};

export const listOpsQuarantinedEvents = (
  workspaceId: string,
  params: Record<string, string | number | boolean | undefined> = {},
  signal?: AbortSignal,
) => opsGet<Record<string, unknown>>(`/workspaces/${enc(assertUuid(workspaceId, 'workspaceId'))}/event-quarantine`, { params, rawEnvelope: true, signal });
export const getOpsQuarantinedEventDetail = (workspaceId: string, eventId: string, signal?: AbortSignal) =>
  opsGet<Record<string, unknown>>(`/workspaces/${enc(assertUuid(workspaceId, 'workspaceId'))}/event-quarantine/${enc(assertUuid(eventId, 'eventId'))}`, { rawEnvelope: true, signal });
export const listOpsQuarantinedEventReplays = (workspaceId: string, eventId: string, signal?: AbortSignal) =>
  opsGet<Record<string, unknown>>(`/workspaces/${enc(assertUuid(workspaceId, 'workspaceId'))}/event-quarantine/${enc(assertUuid(eventId, 'eventId'))}/replays`, { rawEnvelope: true, signal });
export const replayOpsQuarantinedEvent = (workspaceId: string, eventId: string, payload: Record<string, unknown>) =>
  opsPost<Record<string, unknown>>(`/workspaces/${enc(assertUuid(workspaceId, 'workspaceId'))}/event-quarantine/${enc(assertUuid(eventId, 'eventId'))}/replays`, payload, { rawEnvelope: true });

// ── 3. 全站概览、告警、工作空间治理、供应商/渠道/调度与审计（ops.controller.ts） ──

export const getOpsOverview = (signal?: AbortSignal) => opsGet<Record<string, unknown>>('/overview', { rawEnvelope: true, signal });
export const getOpsAlerts = (signal?: AbortSignal) => opsGet<Record<string, unknown>>('/alerts', { rawEnvelope: true, signal });
export const listOpsWorkspaces = (signal?: AbortSignal) => opsGet<{ workspaces: Array<Record<string, unknown>> }>('/workspaces', { rawEnvelope: true, signal });
export const getOpsWorkspaceDetail = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/detail`, { signal });
export const setOpsWorkspaceStatus = (workspaceId: string, status: string, note?: string) =>
  opsPost<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/status`, { status, ...(note ? { note } : {}) });
export const reconcileOpsWorkspaces = (signal?: AbortSignal) => opsGet<Record<string, unknown>>('/reconcile/workspaces', { signal });
export const getOpsWorkspaceStorageQuota = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/storage-quota`, { signal });
export const updateOpsWorkspaceStorageQuota = (workspaceId: string, payload: Record<string, unknown>) => opsPut<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/storage-quota`, payload);
export const getOpsWorkspaceFollowupClass = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/followup-class`, { signal });
export const updateOpsWorkspaceFollowupClass = (workspaceId: string, payload: Record<string, unknown>) => opsPut<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/followup-class`, payload);
export const getOpsPurgeEligibility = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/purge/eligibility`, { signal });
export const requestOpsPurgeApproval = (workspaceId: string, payload: Record<string, unknown>) => opsPost<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/purge/approvals`, payload);
export const approveOpsPurgeException = (workspaceId: string, approvalId: string) => opsPost<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/purge/approvals/${enc(approvalId)}/approve`, {});
export const purgeOpsWorkspace = (workspaceId: string, payload: Record<string, unknown>) => opsPost<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/purge`, payload);
export const getOpsPurgeReceipt = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/purge`, { signal });

export const listOpsUsers = (q?: string, signal?: AbortSignal) => opsGet<{ users: Array<Record<string, unknown>> }>('/users', { params: q ? { q } : undefined, rawEnvelope: true, signal });
export const setOpsUserStatus = (userId: string, status: string) => opsPost<Record<string, unknown>>(`/users/${enc(userId)}/status`, { status });
export const listOpsProviders = (signal?: AbortSignal) => opsGet<{ providers: Array<Record<string, unknown>> }>('/providers', { rawEnvelope: true, signal });
export const setOpsProviderStatus = (key: string, status: string) => opsPost<Record<string, unknown>>(`/providers/${enc(key)}/status`, { status });
export const listOpsChannels = (signal?: AbortSignal) => opsGet<{ channels: Array<Record<string, unknown>> }>('/channels', { rawEnvelope: true, signal });
export const testOpsChannel = (channelId: string) => opsPost<Record<string, unknown>>(`/channels/${enc(channelId)}/test`, {});
export const listOpsSources = (params: { status?: string; q?: string; limit?: number } = {}, signal?: AbortSignal) => opsGet<{ sources: Array<Record<string, unknown>> }>('/sources', { params, rawEnvelope: true, signal });
export const setOpsSourceStatus = (sourceId: string, status: string) => opsPost<Record<string, unknown>>(`/sources/${enc(sourceId)}/status`, { status });
export const listOpsAuditLogs = (params: { limit?: number; workspaceId?: string; realm?: 'ops' | 'tenant' | 'service' } = {}, signal?: AbortSignal) =>
  opsGet<{ entries: Array<Record<string, unknown>> }>('/audit', { params, rawEnvelope: true, signal });
export const listOpsSchedules = (signal?: AbortSignal) => opsGet<Record<string, unknown>>('/schedules', { rawEnvelope: true, signal });
export const pauseOpsSchedule = (id: string, note?: string) => opsPost<Record<string, unknown>>(`/schedules/${enc(id)}/pause`, note ? { note } : {});
export const unpauseOpsSchedule = (id: string) => opsPost<Record<string, unknown>>(`/schedules/${enc(id)}/unpause`, {});
export const triggerOpsSchedule = (id: string) => opsPost<Record<string, unknown>>(`/schedules/${enc(id)}/trigger`, {});
export const deleteOpsSchedule = (id: string) => opsDelete<Record<string, unknown>>(`/schedules/${enc(id)}`);
export const listOpsWorkflows = (params: { status?: string; limit?: number } = {}, signal?: AbortSignal) => opsGet<{ workflows: Array<Record<string, unknown>> }>('/workflows', { params, rawEnvelope: true, signal });
export const getOpsCampaignMetrics = (params: { from?: string; to?: string; workspaceId?: string } = {}, signal?: AbortSignal) => opsGet<{ metrics: Record<string, unknown> }>('/campaign-metrics', { params, rawEnvelope: true, signal });
export const listOpsPlannerRecoveries = (workspaceId: string, params: { jobId?: string; after?: string } = {}, signal?: AbortSignal) =>
  opsGet<{ items: Array<Record<string, unknown>>; next: string | null }>(`/workspaces/${enc(assertUuid(workspaceId, 'workspaceId'))}/campaign-plan-recoveries`, { params, rawEnvelope: true, signal });

// ── 4. 归因、平台能力、渠道诊断与合作意向（ops-attribution / capabilities / cooperation-ops / channel-runtime） ──

export const getOpsWorkspaceAttribution = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>(`/workspaces/${enc(workspaceId)}/attribution`, { rawEnvelope: true, signal });
export const getOpsProviderHealth = (workspaceId?: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>('/provider-health', { params: workspaceId ? { workspaceId } : undefined, signal });
export const refreshOpsProviderHealth = (workspaceId?: string) => opsPost<Record<string, unknown>>('/provider-health/refresh', workspaceId ? { workspaceId } : {});
export const listOpsAgents = (signal?: AbortSignal) => opsGet<{ agents: Array<Record<string, unknown>> }>('/ops-agents', { rawEnvelope: true, signal });
export const setOpsAgentStatus = (agentKey: string, payload: Record<string, unknown>) => opsPatch<Record<string, unknown>>(`/ops-agents/${enc(agentKey)}/status`, payload);
export const listOpsEvaluationSets = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>('/evaluation/sets', { params: { workspaceId }, signal });
export const getOpsChannelRuntimeSummary = (signal?: AbortSignal) => opsGet<Record<string, unknown>>('/channel-runtime/summary', { signal });
export const getOpsChannelRuntimeDiagnostics = (workspaceId: string, signal?: AbortSignal) => opsGet<Record<string, unknown>>('/channel-runtime/diagnostics', { params: { workspaceId: assertUuid(workspaceId, 'workspaceId') }, signal });

export const listOpsCooperationIntents = (params: { status?: string; limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
  opsGet<Record<string, unknown>>('/cooperation-intents', { params, rawEnvelope: true, signal });
export const updateOpsCooperationIntent = (id: string, payload: { status?: string; note?: string }) =>
  opsPatch<Record<string, unknown>>(`/cooperation-intents/${enc(assertUuid(id, 'id'))}`, payload);
export const previewOpsCooperationErasure = (email: string) => opsPost<Record<string, unknown>>('/cooperation-intents/erase/preview', { email });
export const eraseOpsCooperationIntent = (email: string, previewToken: string) => opsPost<Record<string, unknown>>('/cooperation-intents/erase', { email, previewToken });

// ── 5. 平台企业入驻/审核独立管理域（/api/admin/v1/*，物理隔离于租户与 Ops） ──

export type EnterpriseApplicationStage = 'received' | 'reviewing' | 'needs_info' | 'pending_review' | 'approved' | 'rejected' | 'disputed';
export type EnterpriseApplicationKind = 'initial' | 'transfer' | 'recovery' | 'dispute';

export const platformAdminLogin = (payload: { email: string; password: string; code: string }) =>
  isolatedRequest<Record<string, unknown>>('/api/admin/v1', '/auth/login', { method: 'POST', body: payload, rawEnvelope: true });
export const getPlatformAdminSession = (signal?: AbortSignal) =>
  isolatedRequest<Record<string, unknown>>('/api/admin/v1', '/session', { method: 'GET', rawEnvelope: true, signal });
export const platformAdminLogout = () =>
  isolatedRequest<{ ok: boolean }>('/api/admin/v1', '/auth/logout', { method: 'POST', body: {}, rawEnvelope: true });
export const listEnterpriseApplications = (
  params: { q?: string; kind?: EnterpriseApplicationKind; stage?: EnterpriseApplicationStage; page?: number } = {},
  signal?: AbortSignal,
) => isolatedRequest<Record<string, unknown>>('/api/admin/v1', '/applications', { method: 'GET', params, rawEnvelope: true, signal });
export const getEnterpriseApplication = (reference: string, signal?: AbortSignal) =>
  isolatedRequest<Record<string, unknown>>('/api/admin/v1', `/applications/${enc(reference)}`, { method: 'GET', rawEnvelope: true, signal });
export const actEnterpriseApplication = (reference: string, payload: Record<string, unknown>) =>
  isolatedRequest<Record<string, unknown>>('/api/admin/v1', `/applications/${enc(reference)}`, { method: 'POST', body: payload, rawEnvelope: true });
