import { useResourceApi } from './resources';

export interface ProviderAttribution {
  provider_key: string;
  raw_records: number;
  companies: number;
  in_pipeline: number;
  quick_judged: number;
  deep_positive: number;
  recommended: number;
  cost_cents?: number;
}

export interface CandidateBatch {
  event_id: string;
  occurred_at: string;
  run_ref: string | null;
  batch_no: number;
  batch_ref: string | null;
  scored: number;
  queue_recommended: number;
  queue_needs_review: number;
  queue_rejected: number;
  queue_suppressed: number;
  queue_sanctions_hold: number;
}

export interface ChannelDiagnostics {
  checkedAt: string;
  schema: { state: string };
  worker: { state: string; lastHeartbeatAt: string | null };
  publishing: { enabled: boolean | null; ready: boolean; degradedReasons: string[] };
  personalWhatsApp: { enabled: boolean; ready: boolean; degradedReasons: string[] };
  overallOldestPendingAt: string | null;
  degradedReasons: string[];
}

export interface ChannelCleanup {
  workspaceId: string;
  requestId: string;
  receipts: {
    scope: string;
    status: string;
    errorCode?: string | null;
    requestedAt: string;
    updatedAt?: string;
    completedAt?: string | null;
  }[];
}

export interface ChannelPublishTask {
  workspaceId: string;
  taskId: string;
  batchId: string;
  status: string;
  errorCode: string | null;
  resourceVersion: number;
  updatedAt: string;
  activeLease: boolean;
  attemptCount: number;
  latestAttemptStatus: string | null;
  retryReasonCode: string | null;
  availableAt: string | null;
  submissionStartedAt: string | null;
}

export type DispatchView = 'open' | 'abandoned' | 'receipts';
export interface DispatchReview {
  taskRunId: string;
  reason: string;
  openedAt: string;
  closedAt: string | null;
  abandonedAt: string | null;
  lateAcceptedAt: string | null;
  lateEngineStatus: string | null;
  claimedBy: string | null;
  authorizedAt: string | null;
  memberLeft: boolean;
  canAbandon: boolean;
  abandonAfter: string | null;
  run: {
    dispatchVersion: number;
    effectiveAttemptId: string;
    dispatchState: string;
    engineRunId: string | null;
    engineRequestSha256: string | null;
    dispatchError: string | null;
    misses: number;
  };
}

export interface DispatchReceipt {
  id: string;
  createdAt: string;
  reason: string;
  runId: string | null;
  taskId: string | null;
  taskRunId: string | null;
  eventId: string | null;
  status: string | null;
  priorStatus: string | null;
}

export type DispatchAction =
  | { action: 'claim'; expectedVersion: number }
  | { action: 'recheck'; expectedVersion: number; senderStoppedVerified?: true }
  | { action: 'authorize-resume'; expectedVersion: number; originalBindingVerified: true; v4KeyRetained: true; noDeletionOrPurge: true }
  | { action: 'abandon'; expectedVersion: number; reason: string };

interface DispatchPage<T> {
  data: T[];
  nextCursor: string | null;
}

function dispatchListPath(view: DispatchView, after: string | null) {
  const query = new URLSearchParams({ view });
  if (after) query.set('after', after);
  return '/dispatch-reviews?' + query.toString();
}

export function useWorkspaceResourceApi(workspaceId: string) {
  const { request, active } = useResourceApi(workspaceId);
  return {
    active,
    attribution: () => request<ProviderAttribution[]>('/provider-attribution'),
    batches: () => request<CandidateBatch[]>('/candidate-batches?limit=50'),
    diagnostics: () => request<ChannelDiagnostics>('/channel-runtime/diagnostics'),
    cleanup: (id: string) => request<ChannelCleanup>('/channel-runtime/cleanup/' + encodeURIComponent(id)),
    publishTask: (id: string) => request<ChannelPublishTask>('/channel-runtime/publish-tasks/' + encodeURIComponent(id)),
    reviews: (view: 'open' | 'abandoned', after: string | null) =>
      request<DispatchPage<DispatchReview>>(dispatchListPath(view, after)),
    receipts: (after: string | null) => request<DispatchPage<DispatchReceipt>>(dispatchListPath('receipts', after)),
    act: (id: string, body: DispatchAction) =>
      request<{ taskRunId: string; dispatchVersion: number }>('/dispatch-reviews/' + encodeURIComponent(id) + '/actions', body),
  };
}
