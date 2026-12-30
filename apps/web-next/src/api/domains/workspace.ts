/**
 * 工作空间上下文与 /today 首屏聚合域 API 客户端（并完整 re-export 通知/交接与受限壳子域）。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/tenant/workspace-context.controller.ts
 *  - apps/server/src/bff/acquisition-tasks.controller.ts (GET /api/tasks/summary)
 *  - apps/server/src/outreach/outreach-health.controller.ts (GET /api/outreach/health)
 *  - apps/server/src/followup/member-contacts.controller.ts (GET /api/followup/contact-lookup-requests)
 *  - apps/server/src/purchases/purchase-reminder.controller.ts (GET/PATCH /api/channels/chat/reminders)
 *
 * 关键红线：
 *  - identityOnly 壳严禁调 GET /api/workspace/context（本客户端内置运行时防呆守卫）；
 *  - GET /api/workspace/action-summary 尚未在后端落地前，/today 首屏以 ≤4 并发真实接口优雅聚合兜底并支持单组独立降级。
 */

import { ApiError, httpGet, httpPatch } from '../http';
import type { WorkspaceRole } from './auth';
import { fetchPurchaseHandovers, type PurchaseHandoverListData } from './notifications';

export * from './notifications';
export * from './restricted';

// ── 1. 工作空间上下文与用量全景 ──

export interface WorkspaceContextData {
  user: {
    id: string;
    email: string;
  };
  workspace: {
    id: string;
    name: string;
    role: WorkspaceRole;
  };
  onboarding: {
    complete: boolean;
    companyId: string | null;
  };
  allowedActions: string[];
  confirmationPreviewSupported?: boolean;
}

export interface WorkspaceUsageSummary {
  workspaceId: string;
  sellerDocuments?: {
    total?: number;
    totalBytes?: number;
  };
  saas: {
    activeMembers: number;
    campaigns: number;
    qgos: number;
    saos: number;
    outreachSent30d: number;
    outreachWindowDays: number;
    outreachWindowStart: string;
    outreachWindowEnd: string;
    outreachSentInWindow: number;
    storageQuota: {
      maxDocumentsPerWorkspace: number;
      maxDocumentsPerCompany: number;
      maxBytesPerWorkspace: string;
      maxExportsPerDay: number;
      isDefault: boolean;
    };
    alertLevel: 'ok' | 'warning' | 'critical';
  };
  [key: string]: unknown;
}

/**
 * GET /api/workspace/context
 * 硬约束：严禁在 identityOnly 壳调用（后端会拒 403 COMPANY_ACCESS_PENDING）。
 */
export function fetchWorkspaceContext(options?: {
  identityOnly?: boolean;
  signal?: AbortSignal;
}): Promise<WorkspaceContextData> {
  if (options?.identityOnly) {
    return Promise.reject(
      new ApiError({
        status: 403,
        code: 'IDENTITY_ONLY_CONTEXT_BLOCKED',
        message: 'IDENTITY_ONLY_CONTEXT_BLOCKED: /api/workspace/context is forbidden in identityOnly shell',
      }),
    );
  }
  return httpGet<WorkspaceContextData>('/workspace/context', { signal: options?.signal });
}

/** GET /api/workspace/usage-summary?windowDays=28|30 */
export function fetchWorkspaceUsageSummary(
  windowDays: 28 | 30 = 30,
  signal?: AbortSignal,
): Promise<WorkspaceUsageSummary> {
  return httpGet<WorkspaceUsageSummary>('/workspace/usage-summary', {
    params: { windowDays },
    noStore: true,
    signal,
  });
}

// ── 2. 今日待办 /today 聚合（真实接口 ≤4 并发兜底；待后端补口 P0-2 /api/workspace/action-summary 后无缝切 1 口） ──

export interface TasksSummaryData {
  totalTasks: number;
  activeTasks: number;
  totalRuns: number;
  runningRuns: number;
}

export interface OutreachBreakerItem {
  id: string;
  scope: 'mailbox' | 'domain' | 'workspace' | string;
  scopeRef: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN' | string;
  reason: string | null;
  updatedAt: string;
  [key: string]: unknown;
}

export interface OutreachHealthPanelData {
  breakers: OutreachBreakerItem[];
  events: Array<Record<string, unknown>>;
}

export interface ContactLookupRequestItem {
  id: string;
  leadId: string;
  canonicalCompanyId: string;
  companyName: string | null;
  requesterUserId: string;
  actionKind: 'discover' | 'enrich' | 'verify' | string;
  note: string | null;
  status:
    | 'REUSED_EXISTING'
    | 'PENDING_APPROVAL'
    | 'EXECUTING'
    | 'APPROVED'
    | 'EXECUTED'
    | 'EXECUTION_UNCERTAIN'
    | 'VERIFIED_CLOSED'
    | 'REJECTED'
    | string;
  reusedCount: number;
  reusedSummary: { publicRoleCount?: number; companyChannelCount?: number } | null;
  requiresPaidExecution: boolean;
  decidedByUserId: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatPersonalReminderItem {
  id: string;
  conversationId: string;
  messageId: string | null;
  messageExcerpt: string | null;
  projectId: string | null;
  quoteVersionId: string | null;
  dueAt: string;
  timeZone: string;
  originalDueAt: string;
  originalTimeZone: string;
  rescheduleHistory: Array<{
    fromVersion: number;
    toVersion: number;
    previousDueAt: string;
    previousTimeZone: string;
    newDueAt: string;
    newTimeZone: string;
    reason: string | null;
    changedAt: string;
  }>;
  note: string;
  status: 'open' | 'done' | 'cancelled' | string;
  completedAt: string | null;
  version: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateChatReminderInput {
  version: number;
  dueAt?: string;
  timeZone?: string;
  note?: string;
  status?: 'open' | 'done' | 'cancelled';
  rescheduleReason?: string;
}

/** GET /api/tasks/summary */
export function fetchTasksSummary(icpId?: string, signal?: AbortSignal): Promise<TasksSummaryData> {
  return httpGet<TasksSummaryData>('/tasks/summary', {
    params: icpId ? { icpId } : undefined,
    signal,
  });
}

/** GET /api/outreach/health */
export function fetchOutreachHealth(signal?: AbortSignal): Promise<OutreachHealthPanelData> {
  return httpGet<OutreachHealthPanelData>('/outreach/health', { signal });
}

/** GET /api/followup/contact-lookup-requests */
export function fetchContactLookupRequests(
  params?: { status?: string; leadId?: string },
  signal?: AbortSignal,
): Promise<ContactLookupRequestItem[]> {
  return httpGet<ContactLookupRequestItem[]>('/followup/contact-lookup-requests', {
    params,
    noStore: true,
    signal,
  });
}

/** GET /api/channels/chat/reminders */
export function fetchChatReminders(
  params?: { conversationId?: string; status?: 'open' | 'done' | 'cancelled' },
  signal?: AbortSignal,
): Promise<ChatPersonalReminderItem[]> {
  return httpGet<ChatPersonalReminderItem[]>('/channels/chat/reminders', {
    params,
    noStore: true,
    signal,
  });
}

/** PATCH /api/channels/chat/reminders/:reminderId */
export function updateChatReminder(
  reminderId: string,
  input: UpdateChatReminderInput,
  idempotencyKey?: string,
): Promise<ChatPersonalReminderItem> {
  return httpPatch<ChatPersonalReminderItem>(`/channels/chat/reminders/${encodeURIComponent(reminderId)}`, input, { idempotencyKey });
}

export interface BucketResult<T> {
  ok: boolean;
  data: T | null;
  error: ApiError | null;
}

function settleBucket<T>(settled: PromiseSettledResult<T>): BucketResult<T> {
  if (settled.status === 'fulfilled') {
    return { ok: true, data: settled.value, error: null };
  }
  const err =
    settled.reason instanceof ApiError
      ? settled.reason
      : new ApiError({
          status: 0,
          code: 'BUCKET_LOAD_FAILED',
          message: settled.reason instanceof Error ? settled.reason.message : 'BUCKET_LOAD_FAILED',
        });
  return { ok: false, data: null, error: err };
}

export interface TodayAdminSummaryData {
  /** 标注当前为客户端 ≤4 并发兜底聚合（后端 P0-2 /api/workspace/action-summary 尚未建）。 */
  source: 'fallback-4-concurrent';
  health: BucketResult<OutreachHealthPanelData>;
  tasksSummary: BucketResult<TasksSummaryData>;
  pendingLookups: BucketResult<ContactLookupRequestItem[]>;
  handovers: BucketResult<PurchaseHandoverListData>;
}

/**
 * Admin 视角 `/today` 首屏聚合：严格并发 4 个真实后端接口，单组容错互不拖垮。
 *  1) GET /api/outreach/health
 *  2) GET /api/tasks/summary
 *  3) GET /api/followup/contact-lookup-requests?status=PENDING_APPROVAL
 *  4) GET /api/purchase-handovers（404 静默折叠）
 */
export async function fetchTodayAdminSummary(signal?: AbortSignal): Promise<TodayAdminSummaryData> {
  const [health, tasksSummary, pendingLookups, handovers] = await Promise.allSettled([
    fetchOutreachHealth(signal),
    fetchTasksSummary(undefined, signal),
    fetchContactLookupRequests({ status: 'PENDING_APPROVAL' }, signal),
    fetchPurchaseHandovers(undefined, signal),
  ]);
  return {
    source: 'fallback-4-concurrent',
    health: settleBucket(health),
    tasksSummary: settleBucket(tasksSummary),
    pendingLookups: settleBucket(pendingLookups),
    handovers: settleBucket(handovers),
  };
}

export interface TodayMemberSummaryData {
  source: 'fallback-3-concurrent';
  reminders: BucketResult<ChatPersonalReminderItem[]>;
  handovers: BucketResult<PurchaseHandoverListData>;
  myLookups: BucketResult<ContactLookupRequestItem[]>;
}

/**
 * Member 视角 `/today` 首屏聚合：严格并发 3 个零 403 真实接口，单组容错互不拖垮。
 *  1) GET /api/channels/chat/reminders?status=open
 *  2) GET /api/purchase-handovers（404 静默折叠，兼容 title: null / formerOwnerName: null）
 *  3) GET /api/followup/contact-lookup-requests（后端自动过滤本人发起）
 */
export async function fetchTodayMemberSummary(signal?: AbortSignal): Promise<TodayMemberSummaryData> {
  const [reminders, handovers, myLookups] = await Promise.allSettled([
    fetchChatReminders({ status: 'open' }, signal),
    fetchPurchaseHandovers(undefined, signal),
    fetchContactLookupRequests(undefined, signal),
  ]);
  return {
    source: 'fallback-3-concurrent',
    reminders: settleBucket(reminders),
    handovers: settleBucket(handovers),
    myLookups: settleBucket(myLookups),
  };
}
