import { adminRequest } from './desk';

export type ProviderHealthSeverity = 'green' | 'warn' | 'red';
export type ProviderProbeStatus =
  | 'ok'
  | 'degraded'
  | 'error'
  | 'skipped_disabled'
  | 'skipped_unconfigured'
  | 'unsupported';
export type ProviderCategory =
  | 'email_verifier'
  | 'email_finder'
  | 'search'
  | 'model_gateway'
  | 'crawler'
  | 'registry'
  | 'other';

export interface ProviderTelemetry24h {
  http402Count: number;
  http429Count: number;
  http5xxCount: number;
  circuitOpenCount: number;
  totalErrors: number;
  totalCalls: number;
}

export interface ProviderFailoverHint {
  fallbackProviderKey: string | null;
  fallbackAvailable: boolean;
  zhHint: string;
}

export interface ProviderHealthItem {
  key: string;
  displayName: string;
  category: ProviderCategory;
  enabled: boolean;
  configured: boolean;
  severity: ProviderHealthSeverity;
  probeStatus: ProviderProbeStatus;
  probeLatencyMs: number | null;
  remainingCredits: number | null;
  remainingUnit: 'credits' | 'calls' | null;
  estimatedRemainingCalls: number | null;
  unitCostCny: number | null;
  estimatedRemainingValueCny: number | null;
  circuitStatus: 'CLOSED' | 'HALF_OPEN' | 'OPEN';
  circuitOpenedAt: string | null;
  telemetry24h: ProviderTelemetry24h;
  failoverHint: ProviderFailoverHint | null;
  zhSummary: string;
  checkedAt: string;
}

export interface SanctionsSourceHealthItem {
  key: string;
  label: string;
  enabled: boolean;
  severity: ProviderHealthSeverity;
  lastFetchStatus: string | null;
  recordCount: number | null;
  publishDate: string | null;
  lastRefreshedAt: string | null;
  staleDays: number | null;
  zhSummary: string;
}

export interface ProviderHealthSummary {
  overallSeverity: ProviderHealthSeverity;
  totalProviders: number;
  enabledProviders: number;
  greenCount: number;
  warnCount: number;
  redCount: number;
  sanctionsTotal: number;
  sanctionsGreenCount: number;
  sanctionsWarnCount: number;
  sanctionsRedCount: number;
  totalHttp402Last24h: number;
  totalHttp429Last24h: number;
  totalHttp5xxLast24h: number;
  totalCircuitOpenLast24h: number;
  zhHeadline: string;
}

export interface ProviderHealthSnapshot {
  checkedAt: string;
  fromCache: boolean;
  cacheTtlSeconds: number;
  telemetryScope: 'workspace' | 'platform_circuit_only';
  workspaceId: string | null;
  fxRateCnyPerUsd: number;
  summary: ProviderHealthSummary;
  providers: ProviderHealthItem[];
  sanctions: SanctionsSourceHealthItem[];
}

export type RefreshAuditOutcome = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

export type ProviderHealthLastRefreshAudit = {
  requestId: string;
  actorId: string;
  requestedAt: string;
  deadlineAt: string;
  completedAt: string | null;
  outcome: RefreshAuditOutcome;
};

export type ProviderHealthReadResponse = {
  snapshot: ProviderHealthSnapshot;
  lastRefreshAudit: ProviderHealthLastRefreshAudit | null;
};

export interface ProviderHealthRefreshResponse {
  data: ProviderHealthSnapshot;
  requestId: string;
}

function workspaceQuery(workspaceId: string | null): string {
  return workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
}

function validateSnapshot(data: unknown, workspaceId: string | null): ProviderHealthSnapshot {
  const snapshot = data as Partial<ProviderHealthSnapshot> | null | undefined;
  const summary = snapshot?.summary;
  const validScope = workspaceId
    ? snapshot?.workspaceId === workspaceId.toLowerCase() && snapshot.telemetryScope === 'workspace'
    : snapshot?.workspaceId === null && snapshot.telemetryScope === 'platform_circuit_only';
  if (
    !snapshot || !validScope ||
    typeof snapshot.checkedAt !== 'string' || !Number.isFinite(Date.parse(snapshot.checkedAt)) ||
    typeof snapshot.cacheTtlSeconds !== 'number' || !Number.isFinite(snapshot.cacheTtlSeconds) || snapshot.cacheTtlSeconds < 0 ||
    typeof snapshot.fromCache !== 'boolean' ||
    typeof snapshot.fxRateCnyPerUsd !== 'number' || !Number.isFinite(snapshot.fxRateCnyPerUsd) || snapshot.fxRateCnyPerUsd <= 0 ||
    !summary || typeof summary !== 'object' || Object.getPrototypeOf(summary) !== Object.prototype ||
    !Object.prototype.hasOwnProperty.call(summary, 'overallSeverity') ||
    (summary.overallSeverity !== 'green' && summary.overallSeverity !== 'warn' && summary.overallSeverity !== 'red') ||
    !Array.isArray(snapshot.providers) || !Array.isArray(snapshot.sanctions)
  ) {
    throw new Error('INVALID_PROVIDER_HEALTH_SNAPSHOT');
  }
  return snapshot as ProviderHealthSnapshot;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validateLastRefreshAudit(data: unknown): ProviderHealthLastRefreshAudit | null {
  if (data === null || data === undefined) return null;
  const audit = data as Partial<ProviderHealthLastRefreshAudit>;
  if (
    typeof data !== 'object' || Array.isArray(data) ||
    typeof audit.requestId !== 'string' || typeof audit.actorId !== 'string' ||
    !audit.requestId.trim() || !audit.actorId.trim() ||
    !isTimestamp(audit.requestedAt) || !isTimestamp(audit.deadlineAt) ||
    (audit.completedAt !== null && !isTimestamp(audit.completedAt)) ||
    (audit.outcome !== 'PENDING' && audit.outcome !== 'SUCCEEDED' &&
      audit.outcome !== 'FAILED' && audit.outcome !== 'UNKNOWN')
  ) {
    throw new Error('INVALID_PROVIDER_HEALTH_SNAPSHOT');
  }
  return audit as ProviderHealthLastRefreshAudit;
}

export async function getProviderHealthWithAudit(
  workspaceId: string | null,
  signal: AbortSignal,
): Promise<ProviderHealthReadResponse> {
  const response = await adminRequest<{ data?: unknown; lastRefreshAudit?: unknown } | null>(
    '/ops/provider-health' + workspaceQuery(workspaceId),
    signal,
  );
  return {
    snapshot: validateSnapshot(response?.data, workspaceId),
    lastRefreshAudit: validateLastRefreshAudit(response?.lastRefreshAudit),
  };
}

export async function getProviderHealth(
  workspaceId: string | null,
  signal: AbortSignal,
): Promise<ProviderHealthSnapshot> {
  return (await getProviderHealthWithAudit(workspaceId, signal)).snapshot;
}

export async function refreshProviderHealth(
  workspaceId: string | null,
  signal: AbortSignal,
): Promise<{ snapshot: ProviderHealthSnapshot; requestId: string }> {
  const response = await adminRequest<Partial<ProviderHealthRefreshResponse> | null>(
    '/ops/provider-health/refresh' + workspaceQuery(workspaceId),
    signal,
    {},
  );
  if (typeof response?.requestId !== 'string' || !response.requestId.trim()) {
    throw new Error('INVALID_PROVIDER_HEALTH_SNAPSHOT');
  }
  return { snapshot: validateSnapshot(response.data, workspaceId), requestId: response.requestId };
}

export function isSnapshotStale(snapshot: ProviderHealthSnapshot, nowMs = Date.now()): boolean {
  return Date.parse(snapshot.checkedAt) + snapshot.cacheTtlSeconds * 1000 < nowMs;
}
