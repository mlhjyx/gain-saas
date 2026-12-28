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
  type ProviderHealthSnapshotDto,
} from '../shared/provider-health.dto.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_CODE_RE = /^[A-Z0-9_]{2,64}$/;

export const ADMIN_BRIDGE_PROVIDER_HEALTH_TIMEOUTS = Symbol('ADMIN_BRIDGE_PROVIDER_HEALTH_TIMEOUTS');
export interface AdminBridgeProviderHealthTimeouts {
  readMs?: number;
  refreshMs?: number;
}

export type RefreshAuditOutcome = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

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
  return SAFE_CODE_RE.test(candidate) ? candidate : 'ENGINE_ERROR';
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

  async getSnapshot(
    claims: VerifiedBridgeClaims,
    workspaceIdRaw: string | null,
  ): Promise<{ data: ProviderHealthSnapshotDto }> {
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
        });
      }
      if (error instanceof OpsEngineInvalidResponseError) {
        throw new BadGatewayException({
          error: { code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT', message: '引擎返回了无效的健康快照' },
        });
      }
      if (error instanceof OpsEngineUnavailableError) {
        throw new ServiceUnavailableException({
          error: { code: 'ENGINE_UNAVAILABLE', message: '无法连接引擎健康接口' },
        });
      }
      throw error;
    }
    if (result.status >= 300) {
      const code = extractSafeEngineCode(result);
      throw new HttpException(
        { error: { code, message: `引擎健康接口返回 HTTP ${result.status}` } },
        result.status >= 400 ? result.status : 502,
      );
    }
    const snapshot = projectProviderHealthSnapshot(extractEngineData(result), workspaceId);
    return { data: snapshot };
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
        await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
          requestId,
          scope,
          outcome: 'UNKNOWN',
          reason: 'ENGINE_TIMEOUT',
          phase: error.phase,
          completedAt,
        });
        throw new GatewayTimeoutException({
          error: {
            code: 'PROVIDER_HEALTH_REFRESH_TIMEOUT',
            message: '服务商主动巡检超时，结果未知',
          },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineInvalidResponseError) {
        await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
          requestId,
          scope,
          outcome: 'FAILED',
          reason: 'ENGINE_INVALID_RESPONSE',
          completedAt,
        });
        throw new BadGatewayException({
          error: {
            code: 'PROVIDER_HEALTH_INVALID_SNAPSHOT',
            message: '引擎返回了无效或截断的刷新响应',
          },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineUnavailableError) {
        await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
          requestId,
          scope,
          outcome: 'FAILED',
          reason: 'ENGINE_UNAVAILABLE',
          completedAt,
        });
        throw new ServiceUnavailableException({
          error: {
            code: 'ENGINE_UNAVAILABLE',
            message: '无法连接引擎刷新接口',
          },
          meta: { requestId },
        });
      }
      await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
        requestId,
        scope,
        outcome: 'FAILED',
        reason: 'UNEXPECTED_ERROR',
        completedAt,
      });
      throw error;
    }

    if (result.status >= 300) {
      const rawCode = extractSafeEngineCode(result);
      // Never collide explicit engine HTTP 504 error responses with transport-timeout codes.
      const code =
        result.status === 504 &&
        (rawCode === 'ENGINE_ERROR' || rawCode === 'PROVIDER_HEALTH_REFRESH_TIMEOUT' || rawCode === 'ADMIN_BRIDGE_TIMEOUT')
          ? 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT'
          : rawCode;
      await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
        requestId,
        scope,
        outcome: 'FAILED',
        engineStatus: result.status,
        errorCode: code,
        completedAt: new Date().toISOString(),
      });
      throw new HttpException(
        { error: { code, message: `引擎刷新接口返回 HTTP ${result.status}` }, meta: { requestId } },
        result.status >= 400 ? result.status : 502,
      );
    }

    let snapshot: ProviderHealthSnapshotDto;
    try {
      snapshot = projectProviderHealthSnapshot(extractEngineData(result), workspaceId);
    } catch {
      await this.recordCompletionAudit(claims.actorId, workspaceId, target, {
        requestId,
        scope,
        outcome: 'FAILED',
        engineStatus: result.status,
        errorCode: 'PROVIDER_HEALTH_INVALID_SNAPSHOT',
        completedAt: new Date().toISOString(),
      });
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
      throw new ServiceUnavailableException({
        error: {
          code: 'PROVIDER_HEALTH_AUDIT_INCOMPLETE',
          message: '服务商巡检已返回但完成审计落库失败，请以请求号核对审计，不要自动重发',
        },
        meta: { requestId },
      });
    }

    return { data: snapshot, requestId };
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
