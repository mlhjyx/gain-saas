import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  OpsEngineClient,
  OpsEngineInvalidResponseError,
  OpsEngineTimeoutError,
  OpsEngineUnavailableError,
  type OpsEngineResult,
} from '../ops/ops-engine.client.js';
import { OPS_ENGINE_WORKSPACE } from '../service/engine-token.signer.js';
import type { VerifiedBridgeClaims } from '../shared/admin-bridge-protocol.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  projectProviderHealthSnapshot,
  type ProviderHealthLastRefreshAuditDto,
  type ProviderHealthSnapshotDto,
  type RefreshAuditOutcome,
} from '../shared/provider-health.dto.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_CODE_RE = /^[A-Z0-9_]{2,64}$/;
export const RESERVED_LOCAL_ERROR_CODES = new Set([
  'ADMIN_BRIDGE_TIMEOUT',
  'ADMIN_BRIDGE_UNAVAILABLE',
  'ADMIN_BRIDGE_INVALID_RESPONSE',
  'ADMIN_BRIDGE_NOT_CONFIGURED',
  'ADMIN_BRIDGE_AUTH_REQUIRED',
  'ADMIN_BRIDGE_AUTH_INVALID',
  'ADMIN_BRIDGE_TOKEN_REPLAYED',
  'ADMIN_BRIDGE_BUSY',
  'ADMIN_BRIDGE_ACTION_DENIED',
  'ADMIN_BRIDGE_LOOPBACK_ONLY',
  'ADMIN_BRIDGE_PATH_DENIED',
  'ADMIN_BRIDGE_UPSTREAM_ERROR',
  'ADMIN_ACCESS_DENIED',
  'ADMIN_AUTH_REQUIRED',
  'ADMIN_BAD_CREDENTIALS',
  'ADMIN_INVALID_INPUT',
  'ADMIN_SESSION_INVALID',
  'ADMIN_NOT_ENABLED',
  'ADMIN_NOT_READY',
  'ADMIN_ORIGIN_DENIED',
  'RECOVERY_HOLD',
  'RECOVERY_UNVERIFIED',
  'PROVIDER_HEALTH_TIMEOUT',
  'PROVIDER_HEALTH_REFRESH_TIMEOUT',
  'PROVIDER_HEALTH_AUDIT_UNAVAILABLE',
  'PROVIDER_HEALTH_AUDIT_INCOMPLETE',
  'PROVIDER_HEALTH_INVALID_SNAPSHOT',
  'ENGINE_UPSTREAM_FORBIDDEN',
  'ENGINE_UNAVAILABLE',
  'VALIDATION_FAILED',
  'WORKSPACE_NOT_FOUND',
  'COOPERATION_ERASURE_UNAVAILABLE',
  'COOPERATION_ERASE_INVALID_EMAIL',
  'COOPERATION_ERASE_PREVIEW_REQUIRED',
  'HIGH_RISK_CONFIRMATION_REQUIRED',
  'ENTITLEMENT_REQUIRED',
  'APPROVAL_EXPIRED',
  'OPERATION_MISMATCH',
  'PREVIEW_CHANGED',
  'RECONCILE_REQUIRED',
  'REQUESTER_AUTHORIZATION_CHANGED',
  'INTAKE_DATA_UNAVAILABLE',
]);

export const ADMIN_BRIDGE_PROVIDER_HEALTH_TIMEOUTS = Symbol('ADMIN_BRIDGE_PROVIDER_HEALTH_TIMEOUTS');
export interface AdminBridgeProviderHealthTimeouts {
  readMs?: number;
  refreshMs?: number;
}

/**
 * Derive authoritative refresh audit outcome from paired requested/completed rows:
 * if no completed row exists and the requested deadlineAt has elapsed, the outcome is UNKNOWN.
 */
export function resolveRefreshAuditState(
  requested: { detail?: { deadlineAt?: unknown } | null } | null | undefined,
  completed: { detail?: { outcome?: unknown } | null } | null | undefined,
  nowMs = Date.now(),
): RefreshAuditOutcome {
  const recorded = completed?.detail?.outcome;
  if (recorded === 'SUCCEEDED' || recorded === 'FAILED' || recorded === 'UNKNOWN') {
    return recorded;
  }
  const deadlineRaw = requested?.detail?.deadlineAt;
  if (typeof deadlineRaw === 'string') {
    const deadlineMs = Date.parse(deadlineRaw);
    if (Number.isFinite(deadlineMs) && nowMs > deadlineMs) {
      return 'UNKNOWN';
    }
    if (Number.isFinite(deadlineMs)) {
      return 'PENDING';
    }
  }
  return 'UNKNOWN';
}

const DEFAULT_READ_TIMEOUT_MS = 15_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 25_000;

function extractEngineData(result: OpsEngineResult): unknown {
  const body = result.body as { data?: unknown } | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return 'data' in body ? body.data : body;
}

function extractSafeEngineCode(result: OpsEngineResult): string {
  const err = result.body as { error?: { code?: unknown }; code?: unknown } | null;
  const candidate =
    typeof err?.error?.code === 'string'
      ? err.error.code
      : typeof err?.code === 'string'
        ? err.code
        : '';
  const safe = SAFE_CODE_RE.test(candidate) ? candidate : 'ENGINE_ERROR';
  if (
    RESERVED_LOCAL_ERROR_CODES.has(safe) ||
    safe.startsWith('ADMIN_') ||
    safe.startsWith('PROVIDER_HEALTH_') ||
    safe.startsWith('ENGINE_UPSTREAM_')
  ) {
    return result.status === 504 ? 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT' : 'ENGINE_UPSTREAM_ERROR';
  }
  if (result.status === 504 && safe === 'ENGINE_ERROR') {
    return 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT';
  }
  return safe;
}

@Injectable()
export class AdminBridgeProviderHealthService {
  private readonly readTimeoutMs: number;
  private readonly refreshTimeoutMs: number;

  constructor(
    private readonly engine: OpsEngineClient,
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(ADMIN_BRIDGE_PROVIDER_HEALTH_TIMEOUTS)
    timeouts?: AdminBridgeProviderHealthTimeouts,
  ) {
    this.readTimeoutMs = timeouts?.readMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.refreshTimeoutMs = timeouts?.refreshMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
  }

  /**
   * Parse optional workspaceId query parameter.
   * Only complete omission selects platform global scope. Empty string, duplicate params,
   * invalid UUIDs, or the OPS_ENGINE_WORKSPACE sentinel are strictly rejected with 400.
   */
  parseOptionalWorkspaceId(query: Record<string, unknown>): string | null {
    if (!Object.prototype.hasOwnProperty.call(query, 'workspaceId')) {
      return null;
    }
    const raw = query.workspaceId;
    if (typeof raw !== 'string') {
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: 'workspaceId 必须是单个合法 UUID' },
      });
    }
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || !UUID_RE.test(trimmed) || trimmed === OPS_ENGINE_WORKSPACE) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: 'workspaceId 必须是有效的非哨兵 UUID' },
      });
    }
    return trimmed;
  }

  private async assertWorkspaceExists(workspaceId: string): Promise<string> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!ws) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: '指定的工作空间不存在' },
      });
    }
    return ws.id.toLowerCase();
  }

  private async loadLatestRefreshAudit(
    workspaceId: string | null,
  ): Promise<ProviderHealthLastRefreshAuditDto | null> {
    try {
      const target = workspaceId ?? 'platform';
      const requested = await this.prisma.auditLog.findFirst({
        where: {
          realm: 'ops',
          action: 'admin.provider_health.refresh.requested',
          target,
          workspaceId: workspaceId ?? null,
        },
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        select: { id: true, actorId: true, at: true, detail: true },
      });
      if (!requested) return null;
      const reqDetail =
        requested.detail && typeof requested.detail === 'object' && !Array.isArray(requested.detail)
          ? (requested.detail as Record<string, unknown>)
          : {};
      const requestedAt =
        typeof reqDetail.requestedAt === 'string' ? reqDetail.requestedAt : requested.at.toISOString();
      const deadlineAt =
        typeof reqDetail.deadlineAt === 'string'
          ? reqDetail.deadlineAt
          : new Date(requested.at.getTime() + this.refreshTimeoutMs).toISOString();
      const completed = await this.prisma.auditLog.findFirst({
        where: {
          realm: 'ops',
          action: 'admin.provider_health.refresh.completed',
          target,
          workspaceId: workspaceId ?? null,
          detail: { path: ['requestId'], equals: requested.id },
        },
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        select: { at: true, detail: true },
      });
      const compDetail =
        completed?.detail && typeof completed.detail === 'object' && !Array.isArray(completed.detail)
          ? (completed.detail as Record<string, unknown>)
          : null;
      const outcome = resolveRefreshAuditState(
        { detail: { deadlineAt } },
        compDetail ? { detail: compDetail } : null,
      );
      const completedAt =
        completed && typeof compDetail?.completedAt === 'string'
          ? compDetail.completedAt
          : completed
            ? completed.at.toISOString()
            : null;
      return {
        requestId: requested.id,
        actorId: requested.actorId,
        requestedAt,
        deadlineAt,
        completedAt,
        outcome,
      };
    } catch {
      return null;
    }
  }

  async getSnapshot(
    claims: VerifiedBridgeClaims,
    workspaceIdRaw: string | null,
  ): Promise<{ data: ProviderHealthSnapshotDto; lastRefreshAudit: ProviderHealthLastRefreshAuditDto | null }> {
    const requestId = claims.jti;
    const workspaceId = workspaceIdRaw ? await this.assertWorkspaceExists(workspaceIdRaw) : null;
    const path = workspaceId
      ? `/ops/provider-health?workspaceId=${encodeURIComponent(workspaceId)}`
      : '/ops/provider-health';
    let result: OpsEngineResult;
    try {
      result = await this.engine.callStrict(claims.actorId, 'GET', path, {
        timeoutMs: this.readTimeoutMs,
      });
    } catch (error) {
      if (error instanceof OpsEngineTimeoutError) {
        throw new GatewayTimeoutException({
          error: { code: 'PROVIDER_HEALTH_TIMEOUT', message: '读取服务商健康快照超时' },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineInvalidResponseError) {
        throw new BadGatewayException({
          error: { code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT', message: '引擎返回了无效的健康快照' },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineUnavailableError) {
        throw new ServiceUnavailableException({
          error: { code: 'ENGINE_UNAVAILABLE', message: '无法连接引擎健康接口' },
          meta: { requestId },
        });
      }
      throw error;
    }
    if (result.status >= 300) {
      // Never leak upstream engine 401/403 as admin-console authorization failure; preserve requestId for tracing.
      if (result.status === 401 || result.status === 403) {
        throw new BadGatewayException({
          error: { code: 'ENGINE_UPSTREAM_FORBIDDEN', message: `引擎健康接口拒绝服务调用（HTTP ${result.status}）` },
          meta: { requestId },
        });
      }
      const code = extractSafeEngineCode(result);
      throw new HttpException(
        { error: { code, message: `引擎健康接口返回 HTTP ${result.status}` }, meta: { requestId } },
        result.status >= 400 ? result.status : 502,
      );
    }
    let snapshot: ProviderHealthSnapshotDto;
    try {
      snapshot = projectProviderHealthSnapshot(extractEngineData(result), workspaceId);
    } catch (error) {
      if (error instanceof BadGatewayException) {
        throw new BadGatewayException({
          error: { code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT', message: '引擎返回了无效的健康快照' },
          meta: { requestId },
        });
      }
      throw error;
    }
    const lastRefreshAudit = await this.loadLatestRefreshAudit(workspaceId);
    return { data: snapshot, lastRefreshAudit };
  }

  /**
   * Two-phase strictly persisted refresh:
   * 1. Commit `admin.provider_health.refresh.requested` (id = verified bridge jti) BEFORE calling engine.
   *    If audit write fails, abort immediately with 503 and ZERO engine calls.
   * 2. Call engine strictly (never swallowing body timeout or truncated JSON).
   * 3. Append `admin.provider_health.refresh.completed` linked by `detail.requestId` recording
   *    SUCCEEDED (full valid snapshot, even when an individual provider probe timed out),
   *    FAILED (explicit engine HTTP error / invalid snapshot / unavailable), or
   *    UNKNOWN (headers/body timeout, returning 504 with requestId).
   */
  async refreshSnapshot(
    claims: VerifiedBridgeClaims,
    workspaceIdRaw: string | null,
  ): Promise<{ data: ProviderHealthSnapshotDto; requestId: string }> {
    const workspaceId = workspaceIdRaw ? await this.assertWorkspaceExists(workspaceIdRaw) : null;
    const requestId = claims.jti;
    const scope = workspaceId ? 'workspace' : 'platform';
    const target = workspaceId ?? 'platform';
    const requestedAt = new Date();
    const deadlineAt = new Date(requestedAt.getTime() + this.refreshTimeoutMs);

    try {
      await this.prisma.auditLog.create({
        data: {
          id: requestId,
          realm: 'ops',
          actorId: claims.actorId,
          ...(workspaceId ? { workspaceId } : {}),
          action: 'admin.provider_health.refresh.requested',
          target,
          detail: {
            requestId,
            scope,
            requestedAt: requestedAt.toISOString(),
            deadlineAt: deadlineAt.toISOString(),
          },
        },
      });
    } catch {
      throw new ServiceUnavailableException({
        error: {
          code: 'PROVIDER_HEALTH_AUDIT_UNAVAILABLE',
          message: '刷新请求审计落库失败，未触发上游巡检',
        },
        meta: { requestId },
      });
    }

    const path = workspaceId
      ? `/ops/provider-health/refresh?workspaceId=${encodeURIComponent(workspaceId)}`
      : '/ops/provider-health/refresh';

    let result: OpsEngineResult;
    try {
      result = await this.engine.callStrict(claims.actorId, 'POST', path, {
        body: {},
        timeoutMs: this.refreshTimeoutMs,
      });
    } catch (error) {
      const completedAt = new Date().toISOString();
      if (error instanceof OpsEngineTimeoutError) {
        const persisted = await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
          requestId,
          scope,
          outcome: 'UNKNOWN',
          reason: 'ENGINE_TIMEOUT',
          phase: error.phase,
          completedAt,
        });
        if (!persisted) this.throwAuditIncomplete(requestId);
        throw new GatewayTimeoutException({
          error: {
            code: 'PROVIDER_HEALTH_REFRESH_TIMEOUT',
            message: '服务商主动巡检超时，结果未知',
          },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineInvalidResponseError) {
        const persisted = await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
          requestId,
          scope,
          outcome: 'FAILED',
          reason: 'ENGINE_INVALID_RESPONSE',
          completedAt,
        });
        if (!persisted) this.throwAuditIncomplete(requestId);
        throw new BadGatewayException({
          error: {
            code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT',
            message: '引擎返回了无效或截断的刷新响应',
          },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineUnavailableError) {
        const persisted = await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
          requestId,
          scope,
          outcome: 'FAILED',
          reason: 'ENGINE_UNAVAILABLE',
          completedAt,
        });
        if (!persisted) this.throwAuditIncomplete(requestId);
        throw new ServiceUnavailableException({
          error: {
            code: 'ENGINE_UNAVAILABLE',
            message: '无法连接引擎刷新接口',
          },
          meta: { requestId },
        });
      }
      const persisted = await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
        requestId,
        scope,
        outcome: 'FAILED',
        reason: 'UNEXPECTED_ERROR',
        completedAt,
      });
      if (!persisted) this.throwAuditIncomplete(requestId);
      throw error;
    }

    if (result.status >= 300) {
      const code = extractSafeEngineCode(result);
      const persisted = await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
        requestId,
        scope,
        outcome: 'FAILED',
        engineStatus: result.status,
        errorCode: code,
        completedAt: new Date().toISOString(),
      });
      if (!persisted) this.throwAuditIncomplete(requestId);
      // Never leak upstream engine 401/403 as admin-console authorization failure;
      // preserve requestId under 502 so operator retains snapshot and audit reference.
      if (result.status === 401 || result.status === 403) {
        throw new BadGatewayException({
          error: {
            code: 'ENGINE_UPSTREAM_FORBIDDEN',
            message: `引擎刷新接口拒绝服务调用（HTTP ${result.status}）`,
          },
          meta: { requestId },
        });
      }
      throw new HttpException(
        { error: { code, message: `引擎刷新接口返回 HTTP ${result.status}` }, meta: { requestId } },
        result.status >= 400 ? result.status : 502,
      );
    }

    let snapshot: ProviderHealthSnapshotDto;
    try {
      snapshot = projectProviderHealthSnapshot(extractEngineData(result), workspaceId);
    } catch {
      const persisted = await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
        requestId,
        scope,
        outcome: 'FAILED',
        engineStatus: result.status,
        errorCode: 'PROVIDER_HEALTH_INVALID_SNAPSHOT',
        completedAt: new Date().toISOString(),
      });
      if (!persisted) this.throwAuditIncomplete(requestId);
      throw new BadGatewayException({
        error: {
          code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT',
          message: '引擎返回的服务商健康快照未通过结构或作用域校验',
        },
        meta: { requestId },
      });
    }

    const auditPersisted = await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
      requestId,
      scope,
      outcome: 'SUCCEEDED',
      engineStatus: result.status,
      completedAt: new Date().toISOString(),
      checkedAt: snapshot.checkedAt,
      fromCache: snapshot.fromCache,
      overallSeverity: snapshot.summary.overallSeverity,
      greenCount: snapshot.summary.greenCount,
      warnCount: snapshot.summary.warnCount,
      redCount: snapshot.summary.redCount,
      sanctionsRedCount: snapshot.summary.sanctionsRedCount,
    });
    if (!auditPersisted) {
      this.throwAuditIncomplete(requestId);
    }

    return { data: snapshot, requestId };
  }

  private throwAuditIncomplete(requestId: string): never {
    throw new ServiceUnavailableException({
      error: {
        code: 'PROVIDER_HEALTH_AUDIT_INCOMPLETE',
        message: '服务商巡检已结束但完成审计落库失败，请以请求号核对审计，不要自动重发',
      },
      meta: { requestId },
    });
  }

  private async recordCompletionAudit(
    actorId: string,
    workspaceId: string | null,
    target: string,
    detail: Record<string, string | number | boolean | null>,
  ): Promise<boolean> {
    try {
      await this.prisma.auditLog.create({
        data: {
          realm: 'ops',
          actorId,
          ...(workspaceId ? { workspaceId } : {}),
          action: 'admin.provider_health.refresh.completed',
          target,
          detail,
        },
      });
      return true;
    } catch {
      // Request audit is already committed with id=requestId and deadlineAt;
      // caller must surface incomplete completion audit instead of signing off as 200 success.
      return false;
    }
  }
}
