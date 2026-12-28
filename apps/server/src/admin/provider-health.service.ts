import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { OPS_ENGINE_WORKSPACE } from '../service/engine-token.signer.js';
import {
  projectLastRefreshAudit,
  projectProviderHealthSnapshot,
  type ProviderHealthLastRefreshAuditDto,
  type ProviderHealthSnapshotDto,
} from '../shared/provider-health.dto.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminBridgeClient } from './admin-bridge.client.js';
import { AdminDatabase } from './admin-database.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const ADMIN_PROVIDER_HEALTH_TIMEOUTS = Symbol('ADMIN_PROVIDER_HEALTH_TIMEOUTS');
export interface AdminProviderHealthTimeouts {
  readMs?: number;
  refreshMs?: number;
}

const DEFAULT_BRIDGE_READ_TIMEOUT_MS = 20_000;
const DEFAULT_BRIDGE_REFRESH_TIMEOUT_MS = 35_000;

@Injectable()
export class AdminProviderHealthService {
  private readonly readTimeoutMs: number;
  private readonly refreshTimeoutMs: number;

  constructor(
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
    private readonly bridge: AdminBridgeClient,
    @Optional()
    @Inject(ADMIN_PROVIDER_HEALTH_TIMEOUTS)
    timeouts?: AdminProviderHealthTimeouts,
  ) {
    this.readTimeoutMs = timeouts?.readMs ?? DEFAULT_BRIDGE_READ_TIMEOUT_MS;
    this.refreshTimeoutMs = timeouts?.refreshMs ?? DEFAULT_BRIDGE_REFRESH_TIMEOUT_MS;
  }

  private async authorizeAndResolveScope(
    actor: AdminActor,
    query: Record<string, unknown>,
    platformAction: 'platform.provider_health.read' | 'platform.provider_health.refresh',
    bodyCheck?: { rejectBodyWorkspaceId: boolean; rawBody: unknown },
  ): Promise<string | null> {
    const hasWorkspaceQuery = Object.prototype.hasOwnProperty.call(query, 'workspaceId');
    let workspaceId: string | null = null;
    let validationMessage: string | null = null;

    if (bodyCheck?.rejectBodyWorkspaceId && bodyCheck.rawBody !== undefined) {
      if (!bodyCheck.rawBody || typeof bodyCheck.rawBody !== 'object' || Array.isArray(bodyCheck.rawBody)) {
        validationMessage = '请求体必须为空对象';
      } else if (Object.prototype.hasOwnProperty.call(bodyCheck.rawBody, 'workspaceId')) {
        validationMessage = 'workspaceId 只能通过 query 传入';
      }
    }

    if (!validationMessage && hasWorkspaceQuery) {
      const raw = query.workspaceId;
      if (typeof raw !== 'string') {
        validationMessage = 'workspaceId 必须是单个合法 UUID';
      } else {
        const trimmed = raw.trim().toLowerCase();
        if (!trimmed || !UUID_RE.test(trimmed) || trimmed === OPS_ENGINE_WORKSPACE) {
          validationMessage = 'workspaceId 必须是有效的非哨兵 UUID';
        } else {
          workspaceId = trimmed;
        }
      }
    }

    if (validationMessage) {
      // Ensure revoked/stale sessions always receive 401 before returning 400.
      await this.db.$transaction(tx => this.access.session(tx, actor));
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: validationMessage });
    }

    if (workspaceId) {
      await this.db.$transaction(tx => this.access.require(tx, actor, workspaceId!, 'diagnose'));
      return workspaceId;
    }

    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, platformAction));
    return null;
  }

  async getSnapshot(
    actor: AdminActor,
    query: Record<string, unknown>,
  ): Promise<{ data: ProviderHealthSnapshotDto; lastRefreshAudit: ProviderHealthLastRefreshAuditDto | null }> {
    const workspaceId = await this.authorizeAndResolveScope(
      actor,
      query,
      'platform.provider_health.read',
    );
    const path = workspaceId
      ? `/api/internal/admin-bridge/ops/provider-health?workspaceId=${encodeURIComponent(workspaceId)}`
      : '/api/internal/admin-bridge/ops/provider-health';
    const upstream = await this.bridge.request<{ data?: unknown; lastRefreshAudit?: unknown }>({
      actorId: actor.opsUserId,
      action: 'provider_health.read',
      method: 'GET',
      path,
      timeoutMs: this.readTimeoutMs,
    });
    return {
      data: projectProviderHealthSnapshot(upstream.data, workspaceId),
      lastRefreshAudit: projectLastRefreshAudit(upstream.lastRefreshAudit ?? null),
    };
  }

  async refreshSnapshot(
    actor: AdminActor,
    query: Record<string, unknown>,
    rawBody: unknown,
  ): Promise<{ data: ProviderHealthSnapshotDto; requestId: string }> {
    const workspaceId = await this.authorizeAndResolveScope(
      actor,
      query,
      'platform.provider_health.refresh',
      { rejectBodyWorkspaceId: true, rawBody },
    );
    const path = workspaceId
      ? `/api/internal/admin-bridge/ops/provider-health/refresh?workspaceId=${encodeURIComponent(workspaceId)}`
      : '/api/internal/admin-bridge/ops/provider-health/refresh';
    const upstream = await this.bridge.request<{ data?: unknown; requestId?: unknown }>({
      actorId: actor.opsUserId,
      action: 'provider_health.refresh',
      method: 'POST',
      path,
      body: {},
      timeoutMs: this.refreshTimeoutMs,
    });
    if (typeof upstream.requestId !== 'string' || !UUID_RE.test(upstream.requestId)) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    return {
      data: projectProviderHealthSnapshot(upstream.data, workspaceId),
      requestId: upstream.requestId,
    };
  }
}
