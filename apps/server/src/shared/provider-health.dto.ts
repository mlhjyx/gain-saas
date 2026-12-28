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

export type RefreshAuditOutcome = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

export interface ProviderHealthLastRefreshAuditDto {
  requestId: string;
  actorId: string;
  requestedAt: string;
  deadlineAt: string;
  completedAt: string | null;
  outcome: RefreshAuditOutcome;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTIFIER_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const AUDIT_OUTCOMES = new Set<RefreshAuditOutcome>(['PENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN']);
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

const SECRET_KEY_NAMES =
  '(?:x-[a-z0-9-]{0,24}(?:api[_-]?key|token|secret)|[a-z0-9_-]{0,24}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|secret|password|passwd|authorization|credential|token)|key)';
const DOUBLE_QUOTED_SECRET_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(["']?${SECRET_KEY_NAMES}["']?\\s*[:=]\\s*)"((?:\\\\.|[^"\\\\\\r\\n]){0,512})"`,
  'gi',
);
const SINGLE_QUOTED_SECRET_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(["']?${SECRET_KEY_NAMES}["']?\\s*[:=]\\s*)'((?:\\\\.|[^'\\\\\\r\\n]){0,512})'`,
  'gi',
);
const UNQUOTED_SECRET_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(["']?${SECRET_KEY_NAMES}["']?\\s*[:=]\\s*)(?!["'])(?!\\[REDACTED\\])(?:(?:Bearer|Basic|Token|ApiKey|Digest)[ \\t]+)?(?:\\[REDACTED\\]|[^\\s,;'"\`}\\]\\r\\n]{1,512})`,
  'gi',
);

/**
 * Strip credentials, keyed URLs, Authorization/Bearer/Basic headers, structured quoted/escaped/numeric
 * secret fields, JWTs, API keys and email PII from free-form text before returning snapshots or writing audit records.
 */
export function redactProviderHealthText(value: string): string {
  let out = value;
  // Userinfo in URLs: https://user:pass@host -> https://[REDACTED]@host
  out = out.replace(/((?:https?|wss?|postgres(?:ql)?|redis):\/\/)([^/\s@]+)@/gi, `$1${REDACTED}@`);
  // Query params carrying secrets/keys/tokens
  out = out.replace(
    /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|key|password|passwd|signature|sig|auth)=)([^&#\s"']+)/gi,
    `$1${REDACTED}`,
  );
  // Structured double-quoted / single-quoted (supporting escaped quotes & inner quotes)
  out = out.replace(DOUBLE_QUOTED_SECRET_RE, `$1"${REDACTED}"`);
  out = out.replace(SINGLE_QUOTED_SECRET_RE, `$1'${REDACTED}'`);
  // Bearer / Basic credentials MUST run before unquoted key=value so `Authorization: Bearer <tok>`
  // does not stop at the space after `Bearer` and leave `<tok>` exposed.
  out = out.replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`);
  // Unquoted/numeric secret key=value & header scheme+value (e.g. Authorization: Bearer <short>, api_key: 12345)
  out = out.replace(UNQUOTED_SECRET_RE, `$1${REDACTED}`);
  // JWT tokens
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  // Common provider/gateway API keys (sk-..., pk_..., etc.)
  out = out.replace(/\b(?:sk|pk|rk|ak|mv|zb|em)[_-][A-Za-z0-9_-]{8,}\b/gi, REDACTED);
  // Email addresses (PII)
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, REDACTED_EMAIL);
  return out;
}

function requireOwn(obj: Record<string, unknown>, key: string, field: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    throw invalidSnapshot(`缺少必需字段: ${field}`);
  }
  return obj[key];
}

function asIdentifierKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || !IDENTIFIER_KEY_RE.test(value)) {
    throw invalidSnapshot(`无效标识字段: ${field}`);
  }
  return value;
}

function asNullableIdentifierKey(value: unknown, field: string): string | null {
  if (value === null) return null;
  return asIdentifierKey(value, field);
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
  if (value === null) return null;
  return asString(value, field, maxLen);
}

function asIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw invalidSnapshot(`无效时间戳字段: ${field}`);
  }
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) {
    throw invalidSnapshot(`无效时间戳字段: ${field}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59
  ) {
    throw invalidSnapshot(`无效时间戳字段: ${field}`);
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = Number(match[9]);
    if (tzHour > 23 || tzMin > 59) {
      throw invalidSnapshot(`无效时间戳字段: ${field}`);
    }
  }
  // Reject non-existent calendar dates (e.g. 2026-02-29, 2026-04-31) that JS Date.parse rolls over.
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() + 1 !== month ||
    calendarCheck.getUTCDate() !== day ||
    calendarCheck.getUTCHours() !== hour ||
    calendarCheck.getUTCMinutes() !== minute ||
    calendarCheck.getUTCSeconds() !== second
  ) {
    throw invalidSnapshot(`无效日历日期: ${field}`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw invalidSnapshot(`无效时间戳字段: ${field}`);
  }
  return new Date(parsed).toISOString();
}

function asNullableIsoDate(value: unknown, field: string): string | null {
  if (value === null) return null;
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
  if (value === null) return null;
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
  if (raw === null) return null;
  const obj = asObject(raw, 'failoverHint');
  return {
    fallbackProviderKey: asNullableIdentifierKey(
      requireOwn(obj, 'fallbackProviderKey', 'failoverHint.fallbackProviderKey'),
      'failoverHint.fallbackProviderKey',
    ),
    fallbackAvailable: asBoolean(requireOwn(obj, 'fallbackAvailable', 'failoverHint.fallbackAvailable'), 'failoverHint.fallbackAvailable'),
    zhHint: redactProviderHealthText(asString(requireOwn(obj, 'zhHint', 'failoverHint.zhHint'), 'failoverHint.zhHint', 500)),
  };
}

function projectProvider(raw: unknown): ProviderHealthItemDto {
  const obj = asObject(raw, 'provider');
  const rawUnit = requireOwn(obj, 'remainingUnit', 'provider.remainingUnit');
  const remainingUnit = rawUnit === null ? null : asEnum(rawUnit, REMAINING_UNITS, 'provider.remainingUnit');
  return {
    key: asIdentifierKey(requireOwn(obj, 'key', 'provider.key'), 'provider.key'),
    displayName: redactProviderHealthText(asString(requireOwn(obj, 'displayName', 'provider.displayName'), 'provider.displayName', 200)),
    category: asEnum(requireOwn(obj, 'category', 'provider.category'), CATEGORIES, 'provider.category'),
    enabled: asBoolean(requireOwn(obj, 'enabled', 'provider.enabled'), 'provider.enabled'),
    configured: asBoolean(requireOwn(obj, 'configured', 'provider.configured'), 'provider.configured'),
    severity: asEnum(requireOwn(obj, 'severity', 'provider.severity'), SEVERITIES, 'provider.severity'),
    probeStatus: asEnum(requireOwn(obj, 'probeStatus', 'provider.probeStatus'), PROBE_STATUSES, 'provider.probeStatus'),
    probeLatencyMs: asNullableFiniteNumber(requireOwn(obj, 'probeLatencyMs', 'provider.probeLatencyMs'), 'provider.probeLatencyMs', 0),
    remainingCredits: asNullableFiniteNumber(requireOwn(obj, 'remainingCredits', 'provider.remainingCredits'), 'provider.remainingCredits'),
    remainingUnit,
    estimatedRemainingCalls: asNullableFiniteNumber(
      requireOwn(obj, 'estimatedRemainingCalls', 'provider.estimatedRemainingCalls'),
      'provider.estimatedRemainingCalls',
      0,
    ),
    unitCostCny: asNullableFiniteNumber(requireOwn(obj, 'unitCostCny', 'provider.unitCostCny'), 'provider.unitCostCny', 0),
    estimatedRemainingValueCny: asNullableFiniteNumber(
      requireOwn(obj, 'estimatedRemainingValueCny', 'provider.estimatedRemainingValueCny'),
      'provider.estimatedRemainingValueCny',
      0,
    ),
    circuitStatus: asEnum(requireOwn(obj, 'circuitStatus', 'provider.circuitStatus'), CIRCUIT_STATUSES, 'provider.circuitStatus'),
    circuitOpenedAt: asNullableIsoDate(requireOwn(obj, 'circuitOpenedAt', 'provider.circuitOpenedAt'), 'provider.circuitOpenedAt'),
    telemetry24h: projectTelemetry24h(requireOwn(obj, 'telemetry24h', 'provider.telemetry24h')),
    failoverHint: projectFailoverHint(requireOwn(obj, 'failoverHint', 'provider.failoverHint')),
    zhSummary: redactProviderHealthText(asString(requireOwn(obj, 'zhSummary', 'provider.zhSummary'), 'provider.zhSummary', 1000)),
    checkedAt: asIsoDate(requireOwn(obj, 'checkedAt', 'provider.checkedAt'), 'provider.checkedAt'),
  };
}

function projectSanction(raw: unknown): SanctionsSourceHealthItemDto {
  const obj = asObject(raw, 'sanction');
  const rawLastFetch = asNullableString(requireOwn(obj, 'lastFetchStatus', 'sanction.lastFetchStatus'), 'sanction.lastFetchStatus', 128);
  const rawPublishDate = asNullableString(requireOwn(obj, 'publishDate', 'sanction.publishDate'), 'sanction.publishDate', 64);
  return {
    key: asIdentifierKey(requireOwn(obj, 'key', 'sanction.key'), 'sanction.key'),
    label: redactProviderHealthText(asString(requireOwn(obj, 'label', 'sanction.label'), 'sanction.label', 200)),
    enabled: asBoolean(requireOwn(obj, 'enabled', 'sanction.enabled'), 'sanction.enabled'),
    severity: asEnum(requireOwn(obj, 'severity', 'sanction.severity'), SEVERITIES, 'sanction.severity'),
    lastFetchStatus: rawLastFetch !== null ? redactProviderHealthText(rawLastFetch) : null,
    recordCount: asNullableFiniteNumber(requireOwn(obj, 'recordCount', 'sanction.recordCount'), 'sanction.recordCount', 0),
    publishDate: rawPublishDate !== null ? redactProviderHealthText(rawPublishDate) : null,
    lastRefreshedAt: asNullableIsoDate(requireOwn(obj, 'lastRefreshedAt', 'sanction.lastRefreshedAt'), 'sanction.lastRefreshedAt'),
    staleDays: asNullableFiniteNumber(requireOwn(obj, 'staleDays', 'sanction.staleDays'), 'sanction.staleDays', 0),
    zhSummary: redactProviderHealthText(asString(requireOwn(obj, 'zhSummary', 'sanction.zhSummary'), 'sanction.zhSummary', 1000)),
  };
}

function projectSummary(raw: unknown): ProviderHealthSummaryDto {
  const obj = asObject(raw, 'summary');
  return {
    overallSeverity: asEnum(requireOwn(obj, 'overallSeverity', 'summary.overallSeverity'), SEVERITIES, 'summary.overallSeverity'),
    totalProviders: asNonNegInt(requireOwn(obj, 'totalProviders', 'summary.totalProviders'), 'summary.totalProviders'),
    enabledProviders: asNonNegInt(requireOwn(obj, 'enabledProviders', 'summary.enabledProviders'), 'summary.enabledProviders'),
    greenCount: asNonNegInt(requireOwn(obj, 'greenCount', 'summary.greenCount'), 'summary.greenCount'),
    warnCount: asNonNegInt(requireOwn(obj, 'warnCount', 'summary.warnCount'), 'summary.warnCount'),
    redCount: asNonNegInt(requireOwn(obj, 'redCount', 'summary.redCount'), 'summary.redCount'),
    sanctionsTotal: asNonNegInt(requireOwn(obj, 'sanctionsTotal', 'summary.sanctionsTotal'), 'summary.sanctionsTotal'),
    sanctionsGreenCount: asNonNegInt(requireOwn(obj, 'sanctionsGreenCount', 'summary.sanctionsGreenCount'), 'summary.sanctionsGreenCount'),
    sanctionsWarnCount: asNonNegInt(requireOwn(obj, 'sanctionsWarnCount', 'summary.sanctionsWarnCount'), 'summary.sanctionsWarnCount'),
    sanctionsRedCount: asNonNegInt(requireOwn(obj, 'sanctionsRedCount', 'summary.sanctionsRedCount'), 'summary.sanctionsRedCount'),
    totalHttp402Last24h: asNonNegInt(requireOwn(obj, 'totalHttp402Last24h', 'summary.totalHttp402Last24h'), 'summary.totalHttp402Last24h'),
    totalHttp429Last24h: asNonNegInt(requireOwn(obj, 'totalHttp429Last24h', 'summary.totalHttp429Last24h'), 'summary.totalHttp429Last24h'),
    totalHttp5xxLast24h: asNonNegInt(requireOwn(obj, 'totalHttp5xxLast24h', 'summary.totalHttp5xxLast24h'), 'summary.totalHttp5xxLast24h'),
    totalCircuitOpenLast24h: asNonNegInt(requireOwn(obj, 'totalCircuitOpenLast24h', 'summary.totalCircuitOpenLast24h'), 'summary.totalCircuitOpenLast24h'),
    zhHeadline: redactProviderHealthText(asString(requireOwn(obj, 'zhHeadline', 'summary.zhHeadline'), 'summary.zhHeadline', 500)),
  };
}

const SEVERITY_RANK: Record<ProviderHealthSeverity, number> = { green: 0, warn: 1, red: 2 };

function assertSummaryConsistency(
  summary: ProviderHealthSummaryDto,
  providers: readonly ProviderHealthItemDto[],
  sanctions: readonly SanctionsSourceHealthItemDto[],
): void {
  let enabledProviders = 0;
  let greenCount = 0;
  let warnCount = 0;
  let redCount = 0;
  let totalHttp402 = 0;
  let totalHttp429 = 0;
  let totalHttp5xx = 0;
  let totalCircuitOpen = 0;
  let overall: ProviderHealthSeverity = 'green';

  for (const p of providers) {
    if (p.enabled) {
      enabledProviders++;
      if (SEVERITY_RANK[p.severity] > SEVERITY_RANK[overall]) overall = p.severity;
    }
    if (p.severity === 'red') redCount++;
    else if (p.severity === 'warn') warnCount++;
    else greenCount++;
    totalHttp402 += p.telemetry24h.http402Count;
    totalHttp429 += p.telemetry24h.http429Count;
    totalHttp5xx += p.telemetry24h.http5xxCount;
    totalCircuitOpen += p.telemetry24h.circuitOpenCount;
  }

  let sanctionsGreen = 0;
  let sanctionsWarn = 0;
  let sanctionsRed = 0;
  for (const s of sanctions) {
    if (s.enabled && SEVERITY_RANK[s.severity] > SEVERITY_RANK[overall]) overall = s.severity;
    if (s.severity === 'red') sanctionsRed++;
    else if (s.severity === 'warn') sanctionsWarn++;
    else sanctionsGreen++;
  }

  if (
    summary.overallSeverity !== overall ||
    summary.totalProviders !== providers.length ||
    summary.enabledProviders !== enabledProviders ||
    summary.greenCount !== greenCount ||
    summary.warnCount !== warnCount ||
    summary.redCount !== redCount ||
    summary.sanctionsTotal !== sanctions.length ||
    summary.sanctionsGreenCount !== sanctionsGreen ||
    summary.sanctionsWarnCount !== sanctionsWarn ||
    summary.sanctionsRedCount !== sanctionsRed ||
    summary.totalHttp402Last24h !== totalHttp402 ||
    summary.totalHttp429Last24h !== totalHttp429 ||
    summary.totalHttp5xxLast24h !== totalHttp5xx ||
    summary.totalCircuitOpenLast24h !== totalCircuitOpen
  ) {
    throw invalidSnapshot('快照汇总统计与明细不一致');
  }
}

export function projectLastRefreshAudit(raw: unknown): ProviderHealthLastRefreshAuditDto | null {
  if (raw === null || raw === undefined) return null;
  const obj = asObject(raw, 'lastRefreshAudit');
  const requestId = asString(requireOwn(obj, 'requestId', 'lastRefreshAudit.requestId'), 'lastRefreshAudit.requestId', 64);
  if (!UUID_RE.test(requestId)) throw invalidSnapshot('无效 lastRefreshAudit.requestId');
  const actorId = asString(requireOwn(obj, 'actorId', 'lastRefreshAudit.actorId'), 'lastRefreshAudit.actorId', 64);
  if (!UUID_RE.test(actorId)) throw invalidSnapshot('无效 lastRefreshAudit.actorId');
  return {
    requestId: requestId.toLowerCase(),
    actorId: actorId.toLowerCase(),
    requestedAt: asIsoDate(requireOwn(obj, 'requestedAt', 'lastRefreshAudit.requestedAt'), 'lastRefreshAudit.requestedAt'),
    deadlineAt: asIsoDate(requireOwn(obj, 'deadlineAt', 'lastRefreshAudit.deadlineAt'), 'lastRefreshAudit.deadlineAt'),
    completedAt: asNullableIsoDate(requireOwn(obj, 'completedAt', 'lastRefreshAudit.completedAt'), 'lastRefreshAudit.completedAt'),
    outcome: asEnum(requireOwn(obj, 'outcome', 'lastRefreshAudit.outcome'), AUDIT_OUTCOMES, 'lastRefreshAudit.outcome'),
  };
}

/**
 * Strictly validate, scope-check, whitelist-project, consistency-check and redact a ProviderHealthSnapshot.
 * Missing required fields (even nullable ones), non-ISO timestamps, contradictory summaries and unknown/nested
 * fields are rejected or dropped unconditionally.
 */
export function projectProviderHealthSnapshot(
  raw: unknown,
  expectedWorkspaceId: string | null,
): ProviderHealthSnapshotDto {
  const obj = asObject(raw, 'snapshot');
  const telemetryScope = asEnum(requireOwn(obj, 'telemetryScope', 'telemetryScope'), TELEMETRY_SCOPES, 'telemetryScope');
  const rawWorkspaceId = requireOwn(obj, 'workspaceId', 'workspaceId');
  let workspaceId: string | null = null;
  if (rawWorkspaceId !== null) {
    if (typeof rawWorkspaceId !== 'string' || !UUID_RE.test(rawWorkspaceId)) {
      throw invalidSnapshot('无效 workspaceId');
    }
    workspaceId = rawWorkspaceId.toLowerCase();
  }
  const expectedNormalized = expectedWorkspaceId ? expectedWorkspaceId.toLowerCase() : null;
  if (expectedNormalized) {
    if (workspaceId !== expectedNormalized || telemetryScope !== 'workspace') {
      throw invalidSnapshot('快照工作空间与请求作用域不匹配');
    }
  } else if (workspaceId !== null || telemetryScope !== 'platform_circuit_only') {
    throw invalidSnapshot('平台全局快照作用域不匹配');
  }
  const rawProviders = requireOwn(obj, 'providers', 'providers');
  const rawSanctions = requireOwn(obj, 'sanctions', 'sanctions');
  if (!Array.isArray(rawProviders) || !Array.isArray(rawSanctions)) {
    throw invalidSnapshot('providers/sanctions 必须为数组');
  }
  const summary = projectSummary(requireOwn(obj, 'summary', 'summary'));
  const providers = rawProviders.map(projectProvider);
  const sanctions = rawSanctions.map(projectSanction);
  assertSummaryConsistency(summary, providers, sanctions);
  return {
    checkedAt: asIsoDate(requireOwn(obj, 'checkedAt', 'checkedAt'), 'checkedAt'),
    fromCache: asBoolean(requireOwn(obj, 'fromCache', 'fromCache'), 'fromCache'),
    cacheTtlSeconds: asFiniteNumber(requireOwn(obj, 'cacheTtlSeconds', 'cacheTtlSeconds'), 'cacheTtlSeconds', 0),
    telemetryScope,
    workspaceId,
    fxRateCnyPerUsd: asFiniteNumber(requireOwn(obj, 'fxRateCnyPerUsd', 'fxRateCnyPerUsd'), 'fxRateCnyPerUsd', 0.0001),
    summary,
    providers,
    sanctions,
  };
}
