import { BadGatewayException } from '@nestjs/common';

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

export interface ProviderTelemetry24hDto {
  http402Count: number;
  http429Count: number;
  http5xxCount: number;
  circuitOpenCount: number;
  totalErrors: number;
  totalCalls: number;
}

export interface ProviderFailoverHintDto {
  fallbackProviderKey: string | null;
  fallbackAvailable: boolean;
  zhHint: string;
}

export interface ProviderHealthItemDto {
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
  telemetry24h: ProviderTelemetry24hDto;
  failoverHint: ProviderFailoverHintDto | null;
  zhSummary: string;
  checkedAt: string;
}

export interface SanctionsSourceHealthItemDto {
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

export interface ProviderHealthSummaryDto {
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

export interface ProviderHealthSnapshotDto {
  checkedAt: string;
  fromCache: boolean;
  cacheTtlSeconds: number;
  telemetryScope: 'workspace' | 'platform_circuit_only';
  workspaceId: string | null;
  fxRateCnyPerUsd: number;
  summary: ProviderHealthSummaryDto;
  providers: ProviderHealthItemDto[];
  sanctions: SanctionsSourceHealthItemDto[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEVERITIES = new Set<ProviderHealthSeverity>(['green', 'warn', 'red']);
const PROBE_STATUSES = new Set<ProviderProbeStatus>([
  'ok',
  'degraded',
  'error',
  'skipped_disabled',
  'skipped_unconfigured',
  'unsupported',
]);
const CATEGORIES = new Set<ProviderCategory>([
  'email_verifier',
  'email_finder',
  'search',
  'model_gateway',
  'crawler',
  'registry',
  'other',
]);
const CIRCUIT_STATUSES = new Set<'CLOSED' | 'HALF_OPEN' | 'OPEN'>(['CLOSED', 'HALF_OPEN', 'OPEN']);
const REMAINING_UNITS = new Set<'credits' | 'calls'>(['credits', 'calls']);
const TELEMETRY_SCOPES = new Set<'workspace' | 'platform_circuit_only'>([
  'workspace',
  'platform_circuit_only',
]);

const REDACTED = '[REDACTED]';
const REDACTED_EMAIL = '[REDACTED_EMAIL]';

/**
 * Strip credentials, keyed URLs, JWTs, auth headers and email PII from free-form text fields
 * before returning snapshots or writing audit records.
 */
export function redactProviderHealthText(value: string): string {
  let out = value;
  // Userinfo in URLs: https://user:pass@host -> https://[REDACTED]@host
  out = out.replace(/((?:https?|wss?|postgres(?:ql)?|redis):\/\/)([^/\s@]+)@/gi, `$1${REDACTED}@`);
  // Query params carrying secrets/keys/tokens
  out = out.replace(
    /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|key|password|passwd|signature|sig|auth)=)([^&#\s]+)/gi,
    `$1${REDACTED}`,
  );
  // Bearer / Basic credentials
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`);
  // JWT tokens
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  // Common provider/gateway API keys (sk-..., pk_..., etc.)
  out = out.replace(/\b(?:sk|pk|rk|ak|mv|zb|em)[_-][A-Za-z0-9_-]{8,}\b/gi, REDACTED);
  // Inline key=value secret assignments (including immediately after CJK characters)
  out = out.replace(
    /(?<![A-Za-z0-9_-])((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|authorization|credential|token|key)\s*[:=]\s*)([^\s,;'"`]+)/gi,
    `$1${REDACTED}`,
  );
  // Email addresses (PII)
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, REDACTED_EMAIL);
  return out;
}

function invalidSnapshot(detail?: string): BadGatewayException {
  return new BadGatewayException({
    code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT',
    error: {
      code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT',
      ...(detail ? { message: detail } : {}),
    },
    ...(detail ? { message: detail } : {}),
  });
}

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidSnapshot(`无效快照字段: ${field}`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, field: string, maxLen = 1000): string {
  if (typeof value !== 'string') throw invalidSnapshot(`无效字符串字段: ${field}`);
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function asNullableString(value: unknown, field: string, maxLen = 1000): string | null {
  if (value === null || value === undefined) return null;
  return asString(value, field, maxLen);
}

function asIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || Number.isNaN(Date.parse(value))) {
    throw invalidSnapshot(`无效时间戳字段: ${field}`);
  }
  return new Date(value).toISOString();
}

function asNullableIsoDate(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return asIsoDate(value, field);
}

function asBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw invalidSnapshot(`无效布尔字段: ${field}`);
  return value;
}

function asFiniteNumber(value: unknown, field: string, min = -Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw invalidSnapshot(`无效数字字段: ${field}`);
  }
  return value;
}

function asNonNegInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidSnapshot(`无效计数字段: ${field}`);
  }
  return value;
}

function asNullableFiniteNumber(value: unknown, field: string, min = -Infinity): number | null {
  if (value === null || value === undefined) return null;
  return asFiniteNumber(value, field, min);
}

function asEnum<T extends string>(value: unknown, allowed: Set<T>, field: string): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw invalidSnapshot(`无效枚举字段: ${field}`);
  }
  return value as T;
}

function projectTelemetry24h(raw: unknown): ProviderTelemetry24hDto {
  const obj = asObject(raw, 'telemetry24h');
  return {
    http402Count: asNonNegInt(obj.http402Count, 'telemetry24h.http402Count'),
    http429Count: asNonNegInt(obj.http429Count, 'telemetry24h.http429Count'),
    http5xxCount: asNonNegInt(obj.http5xxCount, 'telemetry24h.http5xxCount'),
    circuitOpenCount: asNonNegInt(obj.circuitOpenCount, 'telemetry24h.circuitOpenCount'),
    totalErrors: asNonNegInt(obj.totalErrors, 'telemetry24h.totalErrors'),
    totalCalls: asNonNegInt(obj.totalCalls, 'telemetry24h.totalCalls'),
  };
}

function projectFailoverHint(raw: unknown): ProviderFailoverHintDto | null {
  if (raw === null || raw === undefined) return null;
  const obj = asObject(raw, 'failoverHint');
  return {
    fallbackProviderKey: asNullableString(obj.fallbackProviderKey, 'failoverHint.fallbackProviderKey', 128),
    fallbackAvailable: asBoolean(obj.fallbackAvailable, 'failoverHint.fallbackAvailable'),
    zhHint: redactProviderHealthText(asString(obj.zhHint, 'failoverHint.zhHint', 500)),
  };
}

function projectProvider(raw: unknown): ProviderHealthItemDto {
  const obj = asObject(raw, 'provider');
  const remainingUnit =
    obj.remainingUnit === null || obj.remainingUnit === undefined
      ? null
      : asEnum(obj.remainingUnit, REMAINING_UNITS, 'provider.remainingUnit');
  return {
    key: asString(obj.key, 'provider.key', 128),
    displayName: redactProviderHealthText(asString(obj.displayName, 'provider.displayName', 200)),
    category: asEnum(obj.category, CATEGORIES, 'provider.category'),
    enabled: asBoolean(obj.enabled, 'provider.enabled'),
    configured: asBoolean(obj.configured, 'provider.configured'),
    severity: asEnum(obj.severity, SEVERITIES, 'provider.severity'),
    probeStatus: asEnum(obj.probeStatus, PROBE_STATUSES, 'provider.probeStatus'),
    probeLatencyMs: asNullableFiniteNumber(obj.probeLatencyMs, 'provider.probeLatencyMs', 0),
    remainingCredits: asNullableFiniteNumber(obj.remainingCredits, 'provider.remainingCredits'),
    remainingUnit,
    estimatedRemainingCalls: asNullableFiniteNumber(obj.estimatedRemainingCalls, 'provider.estimatedRemainingCalls', 0),
    unitCostCny: asNullableFiniteNumber(obj.unitCostCny, 'provider.unitCostCny', 0),
    estimatedRemainingValueCny: asNullableFiniteNumber(
      obj.estimatedRemainingValueCny,
      'provider.estimatedRemainingValueCny',
      0,
    ),
    circuitStatus: asEnum(obj.circuitStatus, CIRCUIT_STATUSES, 'provider.circuitStatus'),
    circuitOpenedAt: asNullableIsoDate(obj.circuitOpenedAt, 'provider.circuitOpenedAt'),
    telemetry24h: projectTelemetry24h(obj.telemetry24h),
    failoverHint: projectFailoverHint(obj.failoverHint),
    zhSummary: redactProviderHealthText(asString(obj.zhSummary, 'provider.zhSummary', 1000)),
    checkedAt: asIsoDate(obj.checkedAt, 'provider.checkedAt'),
  };
}

function projectSanction(raw: unknown): SanctionsSourceHealthItemDto {
  const obj = asObject(raw, 'sanction');
  const rawLastFetch = asNullableString(obj.lastFetchStatus, 'sanction.lastFetchStatus', 128);
  const rawPublishDate = asNullableString(obj.publishDate, 'sanction.publishDate', 64);
  return {
    key: asString(obj.key, 'sanction.key', 128),
    label: redactProviderHealthText(asString(obj.label, 'sanction.label', 200)),
    enabled: asBoolean(obj.enabled, 'sanction.enabled'),
    severity: asEnum(obj.severity, SEVERITIES, 'sanction.severity'),
    lastFetchStatus: rawLastFetch !== null ? redactProviderHealthText(rawLastFetch) : null,
    recordCount: asNullableFiniteNumber(obj.recordCount, 'sanction.recordCount', 0),
    publishDate: rawPublishDate !== null ? redactProviderHealthText(rawPublishDate) : null,
    lastRefreshedAt: asNullableIsoDate(obj.lastRefreshedAt, 'sanction.lastRefreshedAt'),
    staleDays: asNullableFiniteNumber(obj.staleDays, 'sanction.staleDays', 0),
    zhSummary: redactProviderHealthText(asString(obj.zhSummary, 'sanction.zhSummary', 1000)),
  };
}

function projectSummary(raw: unknown): ProviderHealthSummaryDto {
  const obj = asObject(raw, 'summary');
  return {
    overallSeverity: asEnum(obj.overallSeverity, SEVERITIES, 'summary.overallSeverity'),
    totalProviders: asNonNegInt(obj.totalProviders, 'summary.totalProviders'),
    enabledProviders: asNonNegInt(obj.enabledProviders, 'summary.enabledProviders'),
    greenCount: asNonNegInt(obj.greenCount, 'summary.greenCount'),
    warnCount: asNonNegInt(obj.warnCount, 'summary.warnCount'),
    redCount: asNonNegInt(obj.redCount, 'summary.redCount'),
    sanctionsTotal: asNonNegInt(obj.sanctionsTotal, 'summary.sanctionsTotal'),
    sanctionsGreenCount: asNonNegInt(obj.sanctionsGreenCount, 'summary.sanctionsGreenCount'),
    sanctionsWarnCount: asNonNegInt(obj.sanctionsWarnCount, 'summary.sanctionsWarnCount'),
    sanctionsRedCount: asNonNegInt(obj.sanctionsRedCount, 'summary.sanctionsRedCount'),
    totalHttp402Last24h: asNonNegInt(obj.totalHttp402Last24h, 'summary.totalHttp402Last24h'),
    totalHttp429Last24h: asNonNegInt(obj.totalHttp429Last24h, 'summary.totalHttp429Last24h'),
    totalHttp5xxLast24h: asNonNegInt(obj.totalHttp5xxLast24h, 'summary.totalHttp5xxLast24h'),
    totalCircuitOpenLast24h: asNonNegInt(obj.totalCircuitOpenLast24h, 'summary.totalCircuitOpenLast24h'),
    zhHeadline: redactProviderHealthText(asString(obj.zhHeadline, 'summary.zhHeadline', 500)),
  };
}

/**
 * Strictly validate, scope-check, whitelist-project and redact a ProviderHealthSnapshot.
 * Unknown/nested fields are dropped unconditionally; scope mismatches are rejected with 502.
 */
export function projectProviderHealthSnapshot(
  raw: unknown,
  expectedWorkspaceId: string | null,
): ProviderHealthSnapshotDto {
  const obj = asObject(raw, 'snapshot');
  const telemetryScope = asEnum(obj.telemetryScope, TELEMETRY_SCOPES, 'telemetryScope');
  let workspaceId: string | null = null;
  if (obj.workspaceId !== null && obj.workspaceId !== undefined) {
    if (typeof obj.workspaceId !== 'string' || !UUID_RE.test(obj.workspaceId)) {
      throw invalidSnapshot('无效 workspaceId');
    }
    workspaceId = obj.workspaceId.toLowerCase();
  }
  const expectedNormalized = expectedWorkspaceId ? expectedWorkspaceId.toLowerCase() : null;
  if (expectedNormalized) {
    if (workspaceId !== expectedNormalized || telemetryScope !== 'workspace') {
      throw invalidSnapshot('快照工作空间与请求作用域不匹配');
    }
  } else if (workspaceId !== null || telemetryScope !== 'platform_circuit_only') {
    throw invalidSnapshot('平台全局快照作用域不匹配');
  }
  if (!Array.isArray(obj.providers) || !Array.isArray(obj.sanctions)) {
    throw invalidSnapshot('providers/sanctions 必须为数组');
  }
  return {
    checkedAt: asIsoDate(obj.checkedAt, 'checkedAt'),
    fromCache: asBoolean(obj.fromCache, 'fromCache'),
    cacheTtlSeconds: asFiniteNumber(obj.cacheTtlSeconds, 'cacheTtlSeconds', 0),
    telemetryScope,
    workspaceId,
    fxRateCnyPerUsd: asFiniteNumber(obj.fxRateCnyPerUsd, 'fxRateCnyPerUsd', 0.0001),
    summary: projectSummary(obj.summary),
    providers: obj.providers.map(projectProvider),
    sanctions: obj.sanctions.map(projectSanction),
  };
}
