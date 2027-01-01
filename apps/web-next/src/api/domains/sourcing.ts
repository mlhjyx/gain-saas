import { uuidValidator } from '@/utils/id';
/**
 * 找客（/sourcing）业务域 API 客户端（100% 对齐 apps/server 真实源码）。
 *
 * 后端路由源码对照：
 *  - apps/server/src/bff/routes.ts:95-140（ICP/买家画像、查询计划、4字段+seenScopeDigest确认、发现运行、线索池、制裁复核）
 *  - apps/server/src/bff/acquisition-tasks.controller.ts:154-465（任务 CRUD、202 幂等运行触发、续跑、费用预估、再要更多）
 *  - apps/server/src/tenant/discovery-runs.controller.ts:23-107（GET /api/runs 寻源历史引用）
 *
 * 硬红线：
 *  - 术语仅用「买家画像（buyerProfile / icp）」「联系人」；
 *  - startTaskRun 强制接收用户意图粒度 UUID idempotencyKey，绝不内部换 key 自动重试；
 *  - 线索采纳前置守卫：pending / excluded / rejected / suppressed / sanctions_hold 不可采纳；
 *  - Admin 专属：deleteBuyerProfileRule、reviewLeadSanctions（Member 严禁调用，防 403）。
 */

import {
  ApiError, httpDelete, httpGet, httpPagedGet, httpPatch, httpPost, LONG_TASK_TIMEOUT_MS, type PagedEnvelope,
} from '../http';
import { acceptBody, canAcceptLead as eligibleForAcceptance, type LeadEvidence } from '@/domains/customers/lead-eligibility';
import type { LeadListItem } from './customers';
import {
  parseVerticalPackSnapshotEcho,
  sameVerticalPackSnapshot,
  toVerticalPackSnapshot,
  type VerticalPackSnapshot,
} from './vertical-packs';

import {
  isDiscoveryDeliveryTarget,
  validDeliveryOptions,
  type DiscoveryDeliveryMode,
  type DiscoveryDeliveryTarget,
  type StoredDiscoveryDeliveryTarget,
} from '../../../../../packages/shared/src/discovery-delivery';
import type { components } from '../../../../../packages/engine-client/src/schema';

export { DISCOVERY_DELIVERY_TARGETS } from '../../../../../packages/shared/src/discovery-delivery';
export type { DiscoveryDeliveryTarget, StoredDiscoveryDeliveryTarget } from '../../../../../packages/shared/src/discovery-delivery';

const enc = encodeURIComponent;

export type ManufacturerNetworkRevision = 'manufacturer-network/v1' | 'manufacturer-network/v2';
export type AcquisitionTaskStatus = 'active' | 'paused' | 'archived';

// ── 1. 买家画像（ICP）与规则类型 ──

export interface BuyerProfileRule {
  id: string; kind: string; field: string; operator: string; value: unknown; weight: number; rationale?: string | null;
}

export interface BuyerProfile {
  id: string; companyId: string; name: string; status: string; version: number; createdAt: string;
  companyAttributes: Record<string, unknown>; painPoints: string[]; triggerSignals: string[];
  exclusions: string[]; valueProps: string[]; targetMarkets: string[];
  personas: Array<{ title: string; goals: string[]; painPoints: string[] }>;
  buyingCommittee: Array<{ role: string; title?: string | null; concerns: string[] }>;
  rules: BuyerProfileRule[]; ruleLint: string[];
}

export interface CreateBuyerProfileInput {
  attemptId?: string; confirmedTargetMarkets?: string[]; name?: string; productLines?: string[];
  productRequirements?: Array<Record<string, unknown>>; buyerRoles?: string[]; strictBuyerRoles?: boolean;
  procurementScenario?: 'distribution' | 'equipment_integration' | 'factory_direct'; peerExclusionNotes?: string[];
}

export interface UpdateBuyerProfileInput {
  name?: string; companyAttributes?: Record<string, unknown>; painPoints?: string[];
  triggerSignals?: string[]; exclusions?: string[]; valueProps?: string[]; targetMarkets?: string[];
  expectedVersion: number;
}

export type BuyerProfileRuleInput = components['schemas']['CreateRuleDto'];

export interface BuyerProfileFeedbackReport {
  rows: Array<{ dimension: string; dimensionKey: string; accepted: number; rejected: number; reasonCounts: Record<string, number> }>;
  families: Array<{ queryFamily: string; samples: number; accepted: number; qualityEma: number }>;
  suggestions: Array<{ type: string; dimension: string; key: string; sampleSize: number; acceptanceRate: number; message: string }>;
}

// ── 2. 查询计划与 4 字段 + seenScopeDigest 确认契约 ──

export interface QueryPlanItem {
  id: string; icpId: string; status: string; queries: Array<Record<string, unknown>>;
  estimatedVolume?: number | null; estimatedCostCents?: number | null; version: number; createdAt: string;
  verticalPackSnapshot?: VerticalPackSnapshot | null;
}

export interface CreateQueryPlanOptions {
  verticalPackSnapshot?: VerticalPackSnapshot | null;
  signal?: AbortSignal;
}

export interface ConfirmationSummary {
  sellerCompanyId: string; confirmedProducts: string[]; markets: string[]; sources: string[];
  buyerRoleLimit: string[] | null; queryCount: number; ruleCount: number; exclusionCount: number;
  estimatedVolume: number | null; estimatedCostCents: number | null; productRequirements?: Array<Record<string, unknown>>;
  verticalPackSnapshot?: VerticalPackSnapshot | null;
}

export interface ConfirmationPreview {
  planId: string; status: string; planVersion: number; seenScopeDigest: string;
  canConfirm: boolean; canExecute: boolean; summary: ConfirmationSummary;
  currentConfirmation?: {
    state: 'NONE' | 'REDACTED' | 'LEGACY_V1' | 'STALE' | 'VALID' | string;
    confirmationId?: string; confirmedVersion?: number; confirmedAt?: string; summary?: ConfirmationSummary;
    invalidationReason?: string; availability?: 'READY' | 'DEGRADED' | 'UNAVAILABLE' | 'INVENTORY_UNKNOWN' | string;
    sourceDegradations?: string[]; missingMarkets?: string[]; missingSources?: string[];
  };
}

/** 严格 4 字段 + seenScopeDigest 确认体（对齐 engine-client ConfirmScopeDto）。 */
export interface ConfirmScopeInput {
  action: 'confirm' | 'reconfirm'; expectedVersion: number; seenScopeDigest: string; confirmationAttemptId: string;
}

export interface ConfirmationReceipt {
  confirmationId: string; planId: string; confirmationAttemptId: string; expectedVersion: number;
  confirmedVersion: number; status: string; confirmedAt: string; seenScopeDigest: string; summary: ConfirmationSummary;
}

// ── 3. 寻源任务、202 幂等运行与运行历史类型 ──

export interface DispatchProblem {
  dispatchError?: string | null;
  details?: { category: string; currentVersion?: number; missingMarkets?: string[]; missingSources?: string[] };
}

export interface DispatchResult extends DispatchProblem {
  taskRunId: string; runId: string | null; status: string; dispatchState?: string | null;
  attempt?: number; rerunOf?: string | null; replayed?: boolean;
}

export const UNRESOLVED_DISPATCH_STATES = new Set(['DISPATCHING', 'VERIFYING', 'REVIEW']);
export function dispatchOutcome(result: DispatchResult) {
  const state = result.dispatchState;
  if (state && UNRESOLVED_DISPATCH_STATES.has(state)) return 'pending';
  if (state === 'REJECTED' || state === 'ABANDONED' || state === 'ABANDONED_UNVERIFIED' ||
      state === 'LATE_ACCEPTED' || result.status === 'FAILED' || result.status === 'CANCELLED') return 'failed';
  return state === 'CONFIRMED' || (!state && result.runId) ? 'started' : 'pending';
}

export interface PendingRun {
  more?: { run: string; input: DiscoveryMoreInput };
  key: string;
  confirmationAttemptId?: string;
  confirmationId?: string;
  target?: DiscoveryDeliveryTarget;
  digest?: string;
  resume?: { operationKey: string; expectedVersion: number };
}

export interface DispatchHandle extends DispatchResult {
  taskId: string; dispatchVersion: number; canResume: boolean;
}

export interface TaskRunItem extends DispatchProblem {
  id: string; runId: string | null; planId?: string | null; attempt?: number; rerunOf?: string | null;
  ownRun?: boolean; deliveryTarget?: StoredDiscoveryDeliveryTarget; intentId?: string | null;
  dispatchState?: string | null; historicalUnverified?: boolean; trigger: string;
  status: 'RUNNING' | 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED' | string;
  startedAt: string; finishedAt: string | null;
}

export interface SourcingTask {
  selectedPlanId?: string;
  id: string; icpId: string | null; name: string; status: AcquisitionTaskStatus | string;
  createdBy: string; lastRunAt: string | null; createdAt: string; updatedAt: string;
  runCount?: number; runs: TaskRunItem[];
  pendingIntent?: (DispatchResult & { planId: string; intentId: string }) | null;
}

export interface StartTaskRunInput {
  planId: string;
  /** 用户意图粒度 UUID 幂等键（同一次触发/重试复用原键，绝不自动换新键）。 */
  idempotencyKey: string;
  confirmationId?: string;
  deliveryTarget?: DiscoveryDeliveryTarget;
  deliveryMode?: DiscoveryDeliveryMode;
  mandateVersion?: number;
  manufacturerNetworkRevision?: ManufacturerNetworkRevision;
}

export interface DiscoveryRunEstimate {
  sourceTarget: StoredDiscoveryDeliveryTarget; target: DiscoveryDeliveryTarget; kind: 'estimate'; currency: 'USD';
  estimatedCostCents: number | null; estimatedDurationSeconds: { lower: number; upper: number } | null;
  actualCostCents: number | null; actualDurationSeconds: number | null;
  source: 'engine_quote' | 'historical_run' | 'unavailable'; assumptions: string[];
  sourceRunId: string; resultVersion: string;
}

export interface DiscoveryMoreInput {
  actionId: string; resultVersion: string; deliveryTarget: DiscoveryDeliveryTarget; resumeRunId: string;
}

export interface DiscoveryRunDetail {
  id: string; planId: string; icpId: string; status: string; stats: Record<string, unknown>;
  taskRef?: { taskId: string; taskRunId: string } | null; phases?: Record<string, unknown> | null;
  mode?: string; createdAt: string; completedAt?: string | null;
  verticalPackSnapshot?: VerticalPackSnapshot | null;
}

export type RunCandidate = Pick<DiscoveryRunJobItem,
  'companyId' | 'name' | 'domain' | 'country' | 'stage' | 'verdictQuick' | 'verdictDeep' | 'lastErrorCode'>;
export interface RunScore {
  companyId: string; leadId: string | null; totalScore: number | null; queue: string | null;
  fitVerdict: string | null; scoredAt: string | null;
}
export interface DiscoveryRunResultView {
  runId: string; icpId: string; status: string; completedAt: string | null;
  candidates: { total: number; truncated: boolean; items: RunCandidate[] };
  scoring: {
    thisRun: {
      available: boolean; label: 'this_run' | 'not_scored_in_run'; batches: number;
      scoredCompanies: number; truncated: boolean; items: RunScore[];
    };
    latest: {
      label: 'latest_not_necessarily_this_run';
      items: Array<RunScore & { leadId: string; status: string; queue: string }>;
    };
  };
}

export interface DiscoveryRunLinkItem { runId: string; planId: string; icpId: string; startedAt: string }

export interface DiscoveryRunTrace {
  id: string; decisionType: string; createdAt: string; reasonCode: string | null;
  chosenOption: { sources?: string[]; batchSize?: number; judged?: number;
    verdicts?: { match?: number; weak?: number; mismatch?: number } } | null;
  rejectedCandidates: Array<{ candidateRef?: string; rejectReason?: string }>;
  evidence: Array<{ url?: string }>;
}

export interface DiscoveryRunEventsPage {
  status: string; nextAfter: number;
  events: Array<{ seq: number; at: string; level: string; type: string; payload: Record<string, unknown> | null }>;
}

export interface DiscoveryRunJobItem {
  id: string; companyId: string; name: string | null; domain: string | null; country: string | null;
  stage: string; verdictQuick: string | null; verdictDeep: string | null; lastErrorCode: string | null;
  costCents: number; startedAt: string | null; finishedAt: string | null;
}

// ── 4. 线索池与红线守卫 ──

export interface SourcingLeadsQuery {
  icpId?: string; queue?: string; status?: string; buyerRoleStatus?: 'unknown' | 'other';
  cursor?: string; limit?: number;
}

export interface LeadQueueCounts {
  recommended: number; needs_review: number; rejected: number; suppressed: number; sanctions_hold: number;
  scored: boolean; queueBasis: { fit_gate_preset: number; score: number; human_accept: number; human_reject: number };
}

export interface RejudgeReceipt {
  icpId: string; rejudgeId: string; status: 'ACCEPTED'; candidateCount: number;
  batchCount: number; estimatedCostMicros: string;
}
export type ReviewVerdict = 'FIT' | 'NOT_FIT' | 'UNKNOWN';
export type ReviewStatus = 'queued' | 'in_review' | 'resolved' | 'expired';
export interface ReviewTask {
  id: string; judgmentRecordId: string; status: ReviewStatus; companyName: string | null;
  verdictAtJudge: ReviewVerdict; priority: number; reason: string; dueAt: string | null;
}
export interface ReviewDetail {
  id: string; verdict: ReviewVerdict; createdAt: string;
  criteria: Array<{ id: string; score: number | null; rationale: string;
    evidence: Array<{ url: string; span: string }> }>;
}

export interface SourcingLeadDecisionInput { buyerRevision?: string; reasonCode?: string; reason?: string }
export type SourcingRejectReason = 'WRONG_PRODUCT' | 'NOT_TARGET_ROLE' | 'WRONG_COUNTRY' | 'TOO_SMALL' | 'ALREADY_KNOWN' | 'OTHER';
export function isCustomerStatus(status?: string) {
  return ['QUALIFIED', 'CONTACTED', 'CONVERTED', 'ACCEPTED'].includes(status?.trim().toUpperCase() ?? '');
}
export interface SanctionsReviewInput { decision: 'cleared_false_positive' | 'confirmed_true_hit'; note?: string }

export function canAcceptLead(lead?: LeadEvidence | null) {
  return !isCustomerStatus(lead?.status) && eligibleForAcceptance(lead);
}

const assertUuid = uuidValidator(field => new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: `${field} must be a valid UUID` }));

// Older ICP rows can have SQL NULL in optional JSON lists. Project empty
// lists for display without writing them back to the seller's profile.
function profileForDisplay(profile: BuyerProfile): BuyerProfile {
  return {
    ...profile,
    painPoints: profile.painPoints ?? [],
    triggerSignals: profile.triggerSignals ?? [],
    exclusions: profile.exclusions ?? [],
    valueProps: profile.valueProps ?? [],
    targetMarkets: profile.targetMarkets ?? [],
  };
}

// ── 5. 找客域 API 客户端 ──

export const sourcingApi = {
  // 买家画像（后端无 DELETE /api/icps/:icpId，删除粒度为规则级 DELETE /api/icp-rules/:ruleId）
  listBuyerProfiles: (companyId?: string, signal?: AbortSignal): Promise<BuyerProfile[]> =>
    httpGet<BuyerProfile[]>('/icps', { params: companyId ? { companyId } : undefined, signal }).then(rows => rows.map(profileForDisplay)),
  getBuyerProfile: (icpId: string, signal?: AbortSignal): Promise<BuyerProfile> =>
    httpGet<BuyerProfile>(`/icps/${enc(icpId)}`, { signal }).then(profileForDisplay),
  createBuyerProfile: (companyId: string, input: CreateBuyerProfileInput = {}, signal?: AbortSignal): Promise<BuyerProfile> =>
    httpPost<BuyerProfile>(`/companies/${enc(companyId)}/icps`, input, { timeoutMs: LONG_TASK_TIMEOUT_MS, signal }),
  updateBuyerProfile: (icpId: string, input: UpdateBuyerProfileInput): Promise<BuyerProfile> =>
    httpPatch<BuyerProfile>(`/icps/${enc(icpId)}`, input),
  activateBuyerProfile: (
    icpId: string,
    input: { expectedVersion: number; keepExistingActive?: boolean; replaceScope?: 'all' | 'none' | 'same_product' },
  ): Promise<BuyerProfile> => httpPost<BuyerProfile>(`/icps/${enc(icpId)}/activate`, input),
  createBuyerProfileRule: (icpId: string, input: BuyerProfileRuleInput): Promise<BuyerProfileRule> =>
    httpPost<BuyerProfileRule>(`/icps/${enc(icpId)}/rules`, input),
  updateBuyerProfileRule: (ruleId: string, input: Partial<BuyerProfileRuleInput>): Promise<BuyerProfileRule> =>
    httpPatch<BuyerProfileRule>(`/icp-rules/${enc(ruleId)}`, input),
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  deleteBuyerProfileRule: (ruleId: string): Promise<void> =>
    httpDelete<void>(`/icp-rules/${enc(ruleId)}`, { allowEmptyResponse: true }),
  getBuyerProfileFeedback: (icpId: string, signal?: AbortSignal): Promise<BuyerProfileFeedbackReport> =>
    httpGet<BuyerProfileFeedbackReport>(`/icps/${enc(icpId)}/feedback`, { signal }),
  getMarketRecommendations: (companyId: string, params?: { hsCodes?: string; limit?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> =>
    httpGet<Record<string, unknown>>(`/companies/${enc(companyId)}/market-recommendations`, { params, signal }),

  // 查询计划与 4 字段 + seenScopeDigest 确认
  listQueryPlans: (icpId: string, signal?: AbortSignal): Promise<QueryPlanItem[]> =>
    httpGet<QueryPlanItem[]>(`/icps/${enc(icpId)}/query-plans`, { signal }).then((plans) =>
      plans.map((plan) => ({
        ...plan,
        verticalPackSnapshot: parseVerticalPackSnapshotEcho(plan.verticalPackSnapshot),
      })),
    ),
  createQueryPlan: (
    icpId: string,
    attemptId: string,
    signalOrOptions?: AbortSignal | CreateQueryPlanOptions,
  ): Promise<QueryPlanItem> => {
    const opts: CreateQueryPlanOptions =
      signalOrOptions && typeof signalOrOptions === 'object' && !('aborted' in signalOrOptions)
        ? signalOrOptions
        : { signal: signalOrOptions as AbortSignal | undefined };
    const snapshot = opts.verticalPackSnapshot
      ? toVerticalPackSnapshot(opts.verticalPackSnapshot)
      : undefined;
    return httpPost<QueryPlanItem>(
      `/icps/${enc(icpId)}/query-plans`,
      {
        attemptId,
        ...(snapshot ? { verticalPackSnapshot: snapshot } : {}),
      },
      {
        idempotencyKey: attemptId,
        requiredReceiptId: 'id',
        timeoutMs: LONG_TASK_TIMEOUT_MS,
        signal: opts.signal,
      },
    ).then((plan) => {
      // Reject inconsistent results before the enclosing write intent releases its key.
      const echoed = parseVerticalPackSnapshotEcho(plan.verticalPackSnapshot);
      if (plan.icpId !== icpId || !sameVerticalPackSnapshot(echoed, snapshot)) {
        throw new ApiError({ status: 502, code: 'RESULT_UNKNOWN', message: 'Query plan scope mismatch' });
      }
      return { ...plan, verticalPackSnapshot: echoed };
    });
  },
  previewQueryPlanConfirmation: (planId: string, signal?: AbortSignal): Promise<ConfirmationPreview> =>
    httpGet<ConfirmationPreview>(`/query-plans/${enc(planId)}/confirmation-preview`, { noStore: true, signal }),
  confirmQueryPlanScope: (planId: string, input: ConfirmScopeInput): Promise<ConfirmationReceipt> => {
    assertUuid(input.confirmationAttemptId, 'confirmationAttemptId');
    return httpPost<ConfirmationReceipt>(`/query-plans/${enc(planId)}/confirmations`, input, { requiredReceiptId: 'confirmationId', noStore: true });
  },
  getQueryPlanConfirmationAttempt: (planId: string, attemptId: string, signal?: AbortSignal): Promise<ConfirmationReceipt> =>
    httpGet<ConfirmationReceipt>(`/query-plans/${enc(planId)}/confirmation-attempts/${enc(attemptId)}`, { noStore: true, signal }),

  // 寻源任务与 202 幂等运行触发（严禁自动换 key 重试）
  listTasks: (icpId?: string, signal?: AbortSignal): Promise<SourcingTask[]> =>
    httpGet<SourcingTask[]>('/tasks', { params: icpId ? { icpId } : undefined, signal }),
  getTask: (taskId: string, planId?: string, signal?: AbortSignal): Promise<SourcingTask> =>
    httpGet<SourcingTask>(`/tasks/${enc(taskId)}`, { params: planId ? { planId } : undefined, noStore: true, signal }),
  createTask: (input: { name: string; icpId?: string | null }, idempotencyKey: string): Promise<SourcingTask> =>
    httpPost<SourcingTask>('/tasks', input, { idempotencyKey, requiredReceiptId: 'id' }),
  updateTask: (taskId: string, input: { name?: string; status?: AcquisitionTaskStatus }): Promise<SourcingTask> =>
    httpPatch<SourcingTask>(`/tasks/${enc(taskId)}`, input),
  startTaskRun: (taskId: string, input: StartTaskRunInput): Promise<DispatchResult> => {
    const attemptId = assertUuid(input.idempotencyKey, 'idempotencyKey');
    const planId = assertUuid(input.planId, 'planId');
    if (input.confirmationId !== undefined) assertUuid(input.confirmationId, 'confirmationId');
    if (input.deliveryTarget !== undefined && !isDiscoveryDeliveryTarget(input.deliveryTarget)) {
      throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'Invalid discovery target' });
    }
    if (!validDeliveryOptions(input)) {
      throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'Invalid discovery delivery options' });
    }
    return httpPost<DispatchResult>(`/tasks/${enc(taskId)}/runs`, {
      planId, attemptId,
      ...(input.confirmationId ? { confirmationId: input.confirmationId } : {}),
      ...(input.deliveryTarget !== undefined ? { deliveryTarget: input.deliveryTarget } : {}),
      ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
      ...(input.mandateVersion !== undefined ? { mandateVersion: input.mandateVersion } : {}),
      ...(input.manufacturerNetworkRevision ? { manufacturerNetworkRevision: input.manufacturerNetworkRevision } : {}),
    }, { idempotencyKey: attemptId, requiredReceiptId: 'taskRunId', noStore: true });
  },
  getTaskDispatchIntent: (taskId: string, attemptId: string, signal?: AbortSignal): Promise<DispatchResult | null> =>
    httpGet<DispatchResult | null>(`/tasks/${enc(taskId)}/dispatch-intents/${enc(attemptId)}`, { noStore: true, signal }),
  getTaskRun: (taskId: string, taskRunId: string, signal?: AbortSignal): Promise<DispatchHandle> =>
    httpGet<DispatchHandle>(`/tasks/${enc(taskId)}/runs/${enc(taskRunId)}`, { noStore: true, signal }),
  resumeTaskRun: (taskId: string, taskRunId: string, input: { operationKey: string; expectedVersion: number }): Promise<DispatchHandle> => {
    const operationKey = assertUuid(input.operationKey, 'operationKey');
    return httpPost<DispatchHandle>(`/tasks/${enc(taskId)}/runs/${enc(taskRunId)}/resume`, {
      operationKey, expectedVersion: input.expectedVersion,
    }, { idempotencyKey: operationKey, noStore: true });
  },
  estimateMoreDiscovery: (taskId: string, taskRunId: string, deliveryTarget?: DiscoveryDeliveryTarget, signal?: AbortSignal): Promise<DiscoveryRunEstimate> =>
    httpGet<DiscoveryRunEstimate>(`/tasks/${enc(taskId)}/runs/${enc(taskRunId)}/estimate`, {
      params: deliveryTarget !== undefined ? { deliveryTarget } : undefined, noStore: true, signal,
    }),
  requestMoreDiscovery: (taskId: string, taskRunId: string, input: DiscoveryMoreInput): Promise<DispatchResult> => {
    const actionId = assertUuid(input.actionId, 'actionId');
    return httpPost<DispatchResult>(`/tasks/${enc(taskId)}/runs/${enc(taskRunId)}/more`, { ...input, actionId }, {
      idempotencyKey: actionId, requiredReceiptId: 'taskRunId', noStore: true,
    });
  },

  // 运行历史与实时进度
  listDiscoveryRunLinks: (params: { icpId?: string; planId?: string }, signal?: AbortSignal): Promise<DiscoveryRunLinkItem[]> =>
    httpGet<DiscoveryRunLinkItem[]>('/runs', { params, signal }),
  getDiscoveryRun: (runId: string, signal?: AbortSignal): Promise<DiscoveryRunDetail> =>
    httpGet<DiscoveryRunDetail>(`/discovery-runs/${enc(runId)}`, { signal }).then((run) => ({
      ...run,
      verticalPackSnapshot: parseVerticalPackSnapshotEcho(run.verticalPackSnapshot),
    })),
  cancelDiscoveryRun: (runId: string): Promise<{ runId: string; status: string }> =>
    httpPost<{ runId: string; status: string }>(`/discovery-runs/${enc(runId)}/cancel`, {}),
  getDiscoveryRunProgress: (runId: string, signal?: AbortSignal): Promise<Record<string, unknown>> =>
    httpGet<Record<string, unknown>>(`/discovery-runs/${enc(runId)}/streaming-progress`, { signal }),
  getDiscoveryRunResultView: (runId: string, signal?: AbortSignal): Promise<DiscoveryRunResultView> =>
    httpGet<DiscoveryRunResultView>(`/discovery-runs/${enc(runId)}/result-view`, { signal, noStore: true }),
  getDiscoveryRunTrace: (runId: string, cursor?: string, signal?: AbortSignal) =>
    httpPagedGet<DiscoveryRunTrace>(`/runs/${enc(runId)}/trace`, { params: { cursor, limit: 50 }, signal, noStore: true }),
  getDiscoveryRunEvents: (runId: string, params: { after?: number; limit?: number } = {}, signal?: AbortSignal): Promise<DiscoveryRunEventsPage> =>
    httpGet<DiscoveryRunEventsPage>(`/discovery-runs/${enc(runId)}/events`, { params, signal }),
  getDiscoveryRunJobs: (runId: string, params: { cursor?: string; limit?: number } = {}, signal?: AbortSignal): Promise<PagedEnvelope<DiscoveryRunJobItem>> =>
    httpPagedGet<DiscoveryRunJobItem>(`/discovery-runs/${enc(runId)}/jobs`, { params, signal }),

  rejudgeProfile: async (icpId: string, attemptId: string): Promise<RejudgeReceipt> => {
    const result = await httpPost<RejudgeReceipt>(`/icps/${enc(icpId)}/rejudge`, {
      attemptId, maxCompanies: 25, refreshCorroboration: false, refreshWebsiteProfile: false,
    }, { idempotencyKey: attemptId, requiredReceiptId: 'rejudgeId', noStore: true });
    if (result.icpId !== icpId || result.status !== 'ACCEPTED' || !Number.isSafeInteger(result.candidateCount)
      || result.candidateCount < 1 || result.candidateCount > 25) {
      throw new ApiError({ status: 202, code: 'RESULT_UNKNOWN', message: 'Missing rejudge receipt' });
    }
    return result;
  },
  listReviews: (status: ReviewStatus, cursor?: string, signal?: AbortSignal) =>
    httpGet<{ items: ReviewTask[]; nextCursor: string | null }>('/judgment-reviews', {
      params: { status, cursor, limit: 20 }, signal, noStore: true,
    }),
  reviewDetail: (id: string, signal?: AbortSignal) =>
    httpGet<ReviewDetail>(`/judgments/${enc(id)}`, { signal, noStore: true }),
  claimReview: (id: string, idempotencyKey: string) =>
    httpPost<{ status: ReviewStatus }>(`/judgment-reviews/${enc(id)}/claim`, {}, { idempotencyKey, noStore: true }),
  resolveReview: (id: string, body: { verdict: ReviewVerdict; note?: string }, idempotencyKey: string) =>
    httpPost<{ recordId: string; goldenLabelId: string }>(`/judgment-reviews/${enc(id)}/resolve`, body,
      { idempotencyKey, requiredReceiptId: 'recordId', noStore: true }),

  // 线索池、单条详情与裁决（Admin / Member 权限分明）
  listLeads: (params: SourcingLeadsQuery = {}, signal?: AbortSignal): Promise<PagedEnvelope<LeadListItem>> =>
    httpPagedGet<LeadListItem>('/leads', { params: { ...params }, signal }),
  getLeadQueues: (icpId: string, signal?: AbortSignal): Promise<LeadQueueCounts> =>
    httpGet<LeadQueueCounts>(`/icps/${enc(icpId)}/lead-queues`, { signal }),
  getLeadPackage: (leadId: string, signal?: AbortSignal): Promise<Record<string, unknown>> =>
    httpGet<Record<string, unknown>>(`/leads/${enc(leadId)}/package`, { signal, noStore: true }),
  acceptLead: (
    leadId: string,
    input: SourcingLeadDecisionInput,
    options: { idempotencyKey: string; leadSnapshot: LeadEvidence },
  ): Promise<LeadListItem> => {
    if (!canAcceptLead(options.leadSnapshot)) {
      return Promise.reject(new ApiError({
        status: 409, code: 'LEAD_NOT_ACCEPTABLE',
        message: 'Leads in pending, excluded, suppressed, or sanctions_hold state cannot be accepted',
      }));
    }
    return httpPost<LeadListItem | { lead: LeadListItem }>(`/leads/${enc(leadId)}/accept`, { ...input, ...acceptBody(options.leadSnapshot) }, {
      idempotencyKey: options.idempotencyKey,
    }).then(receipt => {
      const lead = receipt && 'lead' in receipt ? receipt.lead : receipt;
      if (lead?.id !== leadId || !isCustomerStatus(lead.status)) {
        // Keep the same intent key until the write can be reconciled.
        throw new ApiError({ status: 200, code: 'RESULT_UNKNOWN', message: 'Unconfirmed lead acceptance' });
      }
      return lead;
    });
  },
  rejectLead: (leadId: string, input: { reasonCode: SourcingRejectReason; reason?: string }, idempotencyKey?: string): Promise<LeadListItem> =>
    httpPost<LeadListItem>(`/leads/${enc(leadId)}/reject`, input, { idempotencyKey }),
  /** 仅 Admin 可调（BFF access: 'admin'）；Member 严禁调用。 */
  reviewLeadSanctions: (leadId: string, input: SanctionsReviewInput): Promise<{ leadId: string; reviewState: string }> =>
    httpPost<{ leadId: string; reviewState: string }>(`/leads/${enc(leadId)}/sanctions-review`, input),
};
