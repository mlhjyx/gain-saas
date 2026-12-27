import { PLANNER_RECOVERY_NOTIFICATION } from '../campaign/campaign-plan-recovery.js';
import {
  CONTACT_LOOKUP_DECIDED_NOTIFICATION,
  CONTACT_LOOKUP_REQUEST_NOTIFICATION,
  ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
  ONBOARDING_SUGGESTION_NOTIFICATION,
} from '../followup/member-lead-access.js';
import { JOIN_NOTIFICATION, JOIN_QUEUE_FULL_NOTIFICATION } from './join-requests.service.js';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { AppConfig } from '../config/configuration.js';
import { discoveryNotificationStatus, verifiedDiscoveryNotifications } from '../service/discovery-receipts.js';
import { PROJECTION_UUID } from '../service/event-projection-input.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';

export const REALTIME_EVENT_TYPES = [
  'discovery.progress',
  'document.status',
  'notification.created',
  'enrichment.ready',
  'channel.resource.updated',
  'heartbeat',
] as const;

export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[number];
export type RealtimeAudience = 'workbench' | 'channels';
type WorkbenchEventType = Exclude<RealtimeEventType, 'heartbeat' | 'channel.resource.updated'>;

export interface RealtimeEventEnvelope {
  readonly id: string;
  readonly type: RealtimeEventType;
  readonly workspaceId: string;
  readonly occurredAt: string;
  readonly data: Record<string, unknown>;
}

export interface RealtimeClientHandle {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly authorize: () => Promise<'valid' | 'invalid' | 'unavailable'>;
  readonly activate: () => void;
  readonly unsubscribe: () => void;
}

export type SubscribeResult =
  | { readonly ok: true; readonly handle: RealtimeClientHandle }
  | { readonly ok: false; readonly reason: 'WORKSPACE_LIMIT' | 'GLOBAL_LIMIT'; readonly limit: number };

export interface MappedRealtimeSignal {
  readonly type: WorkbenchEventType;
  readonly data: Record<string, unknown>;
  readonly coalesceKey: string;
}

export interface EventInboxRealtimeRow {
  readonly type: string;
  readonly aggregateId?: string | null;
  readonly payload?: unknown;
}

interface ConnectedClient {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly jti: string;
  readonly audience: RealtimeAudience;
  readonly res: Pick<Response, 'write' | 'end' | 'destroy' | 'writableEnded' | 'destroyed'>;
  active: boolean;
  closed: boolean;
  accessCheckFailed: boolean;
}

interface WorkbenchFrame {
  frame: string;
  recipients: ConnectedClient[];
}

interface PendingCoalescedEvent {
  readonly workspaceId: string;
  readonly type: RealtimeEventType;
  readonly data: Record<string, unknown>;
  readonly timer: NodeJS.Timeout;
}

interface WorkspaceSyncCursor {
  eventSince: Date;
  notificationSince: Date;
  notificationAfterId?: string;
  readonly seenEventIds: Set<string>;
  readonly seenNotificationIds: Set<string>;
}

const DEFAULT_MAX_PER_WORKSPACE = 25;
const DEFAULT_MAX_TOTAL = 2000;
const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_COALESCE_MS = 250;
const DEFAULT_CROSS_PROCESS_SYNC_MS = 5_000;
const ACCESS_RECHECK_MS = 30_000;
const ACCESS_RECHECK_RETRY_MS = 5_000;
const ACCESS_RECHECK_CONCURRENCY = 4;
const MAX_SEEN_IDS_PER_WORKSPACE = 500;
const MAX_SYNC_ROWS_PER_TICK = 50;

// 与 NotificationsController 的个人通知一致。缺少收件人时不能降级为空间广播。
const PERSONAL_NOTIFICATION_TYPES = new Set([
  JOIN_NOTIFICATION,
  JOIN_QUEUE_FULL_NOTIFICATION,
  PLANNER_RECOVERY_NOTIFICATION,
  CONTACT_LOOKUP_REQUEST_NOTIFICATION,
  CONTACT_LOOKUP_DECIDED_NOTIFICATION,
  ONBOARDING_SUGGESTION_NOTIFICATION,
  ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
]);

const NOTIFICATION_PRODUCING_EVENTS = new Set([
  'LeadQualified',
  'LeadsScored',
  'SanctionsListStale',
  'ClaimRevoked',
  // CampaignPlanJobFailed is signalled by its persisted notification. Late events have no notification.
]);

function extractOptionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function extractRunId(payload: Record<string, unknown>, aggregateId?: string | null): string | null {
  return (
    extractOptionalText(payload.run_id) ??
    extractOptionalText(payload.runId) ??
    extractOptionalText(payload.discovery_run_id) ??
    extractOptionalText(payload.discoveryRunId) ??
    extractOptionalText(aggregateId) ??
    null
  );
}

/**
 * 将引擎投递的 event_inbox 行映射为租户 SSE 实时事件信号（供 EventConsumerService 同进程直推与双进程 DB 增量桥接复用）。
 */
export function mapEventInboxToRealtimeSignals(event: EventInboxRealtimeRow): MappedRealtimeSignal[] {
  // APPLIED 也可能只保留了待核原件。寻源终态只能从已核实的通知发布。
  if (discoveryNotificationStatus(event.type)) return [];
  const payload =
    event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      ? (event.payload as Record<string, unknown>)
      : {};
  const refId = event.aggregateId ?? null;
  const signals: MappedRealtimeSignal[] = [];

  if (event.type.startsWith('DiscoveryRun') || event.type === 'CandidateBatchCompleted') {
    const runId = extractRunId(payload, event.aggregateId);
    signals.push({
      type: 'discovery.progress',
      data: {
        eventType: event.type,
        runId,
        status: extractOptionalText(payload.status),
      },
      coalesceKey: `run:${runId ?? event.type}`,
    });
  }

  if (
    event.type === 'LeadQualified' ||
    event.type === 'LeadQualifiedContactsRefreshed' ||
    event.type === 'LeadsScored' ||
    event.type.includes('Enrich') ||
    event.type.startsWith('Claim') ||
    event.type.startsWith('Company')
  ) {
    signals.push({
      type: 'enrichment.ready',
      data: {},
      coalesceKey: `enrich:${refId ?? event.type}`,
    });
  }

  if (event.type.includes('Document') || event.type.includes('SellerDocument')) {
    signals.push({
      type: 'document.status',
      data: { eventType: event.type, documentId: refId },
      coalesceKey: `doc:${refId ?? event.type}`,
    });
  }

  if (NOTIFICATION_PRODUCING_EVENTS.has(event.type)) {
    signals.push({
      type: 'notification.created',
      data: {},
      coalesceKey: `notif:${refId ?? event.type}`,
    });
  }

  return signals;
}

function trackBoundedId(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > MAX_SEEN_IDS_PER_WORKSPACE) {
    const overflow = set.size - MAX_SEEN_IDS_PER_WORKSPACE;
    let removed = 0;
    for (const oldest of set) {
      set.delete(oldest);
      removed += 1;
      if (removed >= overflow) break;
    }
  }
}

export function formatSseFrame(envelope: RealtimeEventEnvelope): string {
  const payload = JSON.stringify({
    id: envelope.id,
    type: envelope.type,
    occurredAt: envelope.occurredAt,
    data: envelope.data,
  });
  return `id: ${envelope.id}\nevent: ${envelope.type}\ndata: ${payload}\n\n`;
}

/**
 * 工作空间强隔离 SSE 实时事件中枢（Wave 3 I4）：
 * - 按 workspaceId 分桶投递，绝不跨租户泄漏；
 * - 单工作空间与全局连接上限防 FD/内存耗尽；
 * - 心跳、权限复核与双进程 DB 增量桥接定时器均按需启停；
 * - 双进程部署（gain-saas-web + gain-saas-worker）下通过 PgBouncer 事务池安全的 `withWorkspace` RLS 短查询
 *   将 worker 写入的新 `event_inbox` / `notification` 增量实时桥接给本进程已连接的租户客户端；
 * - 轻量服务端事件合并（coalesce）削峰，连接关闭立即清理全部监听与桶引用。
 */
@Injectable()
export class RealtimeEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(RealtimeEventsService.name);
  private readonly clientsByWorkspace = new Map<string, Set<ConnectedClient>>();
  private readonly workspaceCursors = new Map<string, WorkspaceSyncCursor>();
  private readonly pendingFrames = new Map<string, WorkbenchFrame[]>();
  private readonly coalesced = new Map<string, PendingCoalescedEvent>();
  private totalConnections = 0;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private crossProcessSyncTimer: NodeJS.Timeout | null = null;
  private accessRecheckTimer: NodeJS.Timeout | null = null;
  private nextFullAccessRecheckAt = 0;
  private syncInFlight = false;
  private accessRecheckInFlight = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  private maxPerWorkspace(): number {
    const raw = this.config.SSE_MAX_CONNECTIONS_PER_WORKSPACE;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(200, Math.max(1, Math.trunc(raw)))
      : DEFAULT_MAX_PER_WORKSPACE;
  }

  private maxTotal(): number {
    const raw = this.config.SSE_MAX_TOTAL_CONNECTIONS;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(20_000, Math.max(1, Math.trunc(raw)))
      : DEFAULT_MAX_TOTAL;
  }

  private heartbeatMs(): number {
    const raw = this.config.SSE_HEARTBEAT_INTERVAL_MS;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(120_000, Math.max(50, Math.trunc(raw)))
      : DEFAULT_HEARTBEAT_MS;
  }

  private coalesceMs(): number {
    const raw = this.config.SSE_COALESCE_WINDOW_MS;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(5_000, Math.max(0, Math.trunc(raw)))
      : DEFAULT_COALESCE_MS;
  }

  private crossProcessSyncMs(): number {
    const raw = this.config.SSE_CROSS_PROCESS_SYNC_MS;
    if (raw === 0) return 0;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(60_000, Math.max(50, Math.trunc(raw)))
      : DEFAULT_CROSS_PROCESS_SYNC_MS;
  }

  getConnectionStats(): {
    total: number;
    workspaces: number;
    heartbeatActive: boolean;
    crossProcessSyncActive: boolean;
  } {
    return {
      total: this.totalConnections,
      workspaces: this.clientsByWorkspace.size,
      heartbeatActive: this.heartbeatTimer !== null,
      crossProcessSyncActive: this.crossProcessSyncTimer !== null,
    };
  }

  getWorkspaceConnectionCount(workspaceId: string): number {
    return this.clientsByWorkspace.get(workspaceId.toLowerCase())?.size ?? 0;
  }

  subscribe(input: {
    workspaceId: string;
    userId: string;
    jti: string;
    audience?: RealtimeAudience;
    res: ConnectedClient['res'];
  }): SubscribeResult {
    const globalLimit = this.maxTotal();
    if (this.totalConnections >= globalLimit) {
      return { ok: false, reason: 'GLOBAL_LIMIT', limit: globalLimit };
    }

    const workspaceId = input.workspaceId.toLowerCase();
    const wsLimit = this.maxPerWorkspace();
    let bucket = this.clientsByWorkspace.get(workspaceId);
    if (bucket && bucket.size >= wsLimit) {
      return { ok: false, reason: 'WORKSPACE_LIMIT', limit: wsLimit };
    }

    const client: ConnectedClient = {
      id: randomUUID(),
      workspaceId,
      userId: input.userId,
      jti: input.jti,
      audience: input.audience ?? 'workbench',
      res: input.res,
      active: false,
      closed: false,
      accessCheckFailed: false,
    };

    if (!bucket) {
      bucket = new Set<ConnectedClient>();
      this.clientsByWorkspace.set(workspaceId, bucket);
      const now = new Date();
      this.workspaceCursors.set(workspaceId, {
        eventSince: now,
        notificationSince: now,
        seenEventIds: new Set<string>(),
        seenNotificationIds: new Set<string>(),
      });
    }
    bucket.add(client);
    this.totalConnections += 1;
    this.ensureHeartbeat();
    this.ensureCrossProcessSync();
    this.ensureAccessRecheck();

    const unsubscribe = () => this.removeClient(client);
    return {
      ok: true,
      handle: {
        id: client.id,
        workspaceId: client.workspaceId,
        userId: client.userId,
        authorize: async () => {
          const valid = await this.findValidClients(client.workspaceId, [client]);
          if (valid === null) return 'unavailable';
          return !client.closed && valid.has(client) ? 'valid' : 'invalid';
        },
        activate: () => { client.active = true; },
        unsubscribe,
      },
    };
  }

  // 当前部署只有一个 Web 进程持有 SSE。写路径在提交后同步断开，其他进程的变更由批量复核处理。
  disconnectWorkspaceAccess(workspaceId: string, userId?: string): void {
    const bucket = this.clientsByWorkspace.get(workspaceId.toLowerCase());
    for (const client of bucket ?? []) {
      if (userId === undefined || client.userId === userId) this.closeClient(client);
    }
  }

  disconnectSessions(sessions: readonly { jti: string }[]): void {
    if (sessions.length === 0) return;
    const revoked = new Set(sessions.map(({ jti }) => jti));
    for (const bucket of this.clientsByWorkspace.values()) {
      for (const client of bucket) {
        if (revoked.has(client.jti)) this.closeClient(client);
      }
    }
  }

  disconnectUser(userId: string): void {
    for (const workspaceId of this.clientsByWorkspace.keys()) {
      this.disconnectWorkspaceAccess(workspaceId, userId);
    }
  }

  private async findValidClients(workspaceId: string, clients: readonly ConnectedClient[]): Promise<Set<ConnectedClient> | null> {
    try {
      const [memberships, sessions] = await this.prisma.withWorkspace(workspaceId, async (tx) => {
        return Promise.all([
          tx.$queryRaw<Array<{ userId: string }>>`
            SELECT m.user_id AS "userId" FROM public.membership m
            WHERE m.workspace_id = ${workspaceId}::uuid
              AND m.user_id IN (${Prisma.join([...new Set(clients.map(c => c.userId))].map(id => Prisma.sql`${id}::uuid`))})
              AND public.app_can_login_workspace(m.user_id, m.workspace_id)`,
          tx.session.findMany({
            where: {
              jti: { in: [...new Set(clients.map(({ jti }) => jti))] },
              realm: 'tenant',
              subjectType: 'user',
              revokedAt: null,
              OR: [{ workspaceId }, { workspaceId: null }],
            },
            select: { jti: true, subjectId: true, expiresAt: true },
          }),
        ]);
      });
      const activeUsers = new Set(memberships.map(({ userId }) => userId));
      const sessionsByJti = new Map(sessions.map((session) => [session.jti, session]));
      const now = Date.now();
      return new Set(clients.filter((client) => {
        const session = sessionsByJti.get(client.jti);
        return activeUsers.has(client.userId) &&
          session?.subjectId === client.userId &&
          session.expiresAt.getTime() > now;
      }));
    } catch (err) {
      // Prisma 错误正文可能含连接信息或查询参数，只记录错误类型和诊断码。
      const error = err as { name?: string; code?: string; errorCode?: string };
      this.logger.warn(`SSE 权限复核查询失败 workspace=${workspaceId} error=${error?.name ?? 'Unknown'} code=${error?.code ?? error?.errorCode ?? 'unknown'}`);
      return null;
    }
  }

  private async recheckAccess(): Promise<void> {
    if (this.accessRecheckInFlight) return;
    const now = Date.now();
    const fullCheck = now >= this.nextFullAccessRecheckAt;
    if (fullCheck) this.nextFullAccessRecheckAt = now + ACCESS_RECHECK_MS;
    this.accessRecheckInFlight = true;
    try {
      const workspaces = [...this.clientsByWorkspace.entries()];
      for (let offset = 0; offset < workspaces.length; offset += ACCESS_RECHECK_CONCURRENCY) {
        await Promise.all(workspaces.slice(offset, offset + ACCESS_RECHECK_CONCURRENCY).map(async ([workspaceId, bucket]) => {
          const clients = [...bucket].filter((client) => !client.closed && client.active && (fullCheck || client.accessCheckFailed));
          if (clients.length === 0) return;
          const valid = await this.findValidClients(workspaceId, clients);
          for (const client of clients) {
            if (valid === null) {
              if (client.audience === 'channels' || client.accessCheckFailed) this.closeClient(client);
              else client.accessCheckFailed = true;
            } else if (valid.has(client)) {
              client.accessCheckFailed = false;
            } else {
              this.closeClient(client);
            }
          }
        }));
      }
    } finally {
      this.accessRecheckInFlight = false;
    }
  }

  /**
   * 仅向指定 workspaceId 的已连接客户端发送事件；支持轻量合并（coalesceKey）。
   */
  publish(
    inputWorkspaceId: string,
    type: WorkbenchEventType,
    data: Record<string, unknown> = {},
    options: { coalesceKey?: string; immediate?: boolean } = {},
  ): void {
    if (!inputWorkspaceId) return;
    const workspaceId = inputWorkspaceId.toLowerCase();
    const bucket = this.clientsByWorkspace.get(workspaceId);
    if (!bucket || bucket.size === 0) return;

    const windowMs = options.immediate ? 0 : this.coalesceMs();
    if (windowMs <= 0) {
      void this.deliver(workspaceId, type, data);
      return;
    }

    const key = `${workspaceId}|${type}|${options.coalesceKey ?? ''}`;
    const existing = this.coalesced.get(key);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      const pending = this.coalesced.get(key);
      if (!pending) return;
      this.coalesced.delete(key);
      void this.deliver(pending.workspaceId, pending.type, pending.data);
    }, windowMs);
    timer.unref?.();

    this.coalesced.set(key, {
      workspaceId,
      type,
      data,
      timer,
    });
  }

  /** 仅供消费者在全局通知和发布凭证一同提交后直推。 */
  publishDiscoveryNotification(workspaceId: string, row: { id: string; type: string; refId: string }): void {
    this.emitDiscoveryNotification(workspaceId.toLowerCase(), row);
  }

  private emitDiscoveryNotification(
    workspaceId: string,
    row: { id: string; type: string; refId: string | null; userId?: string | null },
  ): number {
    const status = discoveryNotificationStatus(row.type);
    if (!status || row.userId != null || !row.refId || !PROJECTION_UUID.test(row.refId)) return 0;
    const cursor = this.workspaceCursors.get(workspaceId);
    if (!cursor || cursor.seenNotificationIds.has(row.id) || !this.canDeliverBusinessEvents(workspaceId)) return 0;
    // 直推与轮询可能先后到达同一进程。先登记，再经现有工作台会话复核发送。
    trackBoundedId(cursor.seenNotificationIds, row.id);
    this.publish(workspaceId, 'discovery.progress', {
      eventType: 'DiscoveryRunCompleted',
      runId: row.refId,
      status,
    }, { immediate: true });
    this.publish(workspaceId, 'notification.created', {}, { immediate: true });
    return 2;
  }

  sendHeartbeat(): void {
    const nowIso = new Date().toISOString();
    for (const [workspaceId] of this.clientsByWorkspace) {
      void this.deliver(workspaceId, 'heartbeat', { serverTime: nowIso });
      void this.deliverChannelFrame(workspaceId, formatSseFrame({
        id: randomUUID(), type: 'heartbeat', workspaceId, occurredAt: nowIso, data: { serverTime: nowIso },
      }));
    }
  }

  /**
   * 跨进程 DB 增量桥接（PgBouncer 事务池安全，严格按 workspace RLS 隔离）：
   * 仅在存在活跃 SSE 客户端时运行，逐个对已连接工作空间短事务扫描新落库并已投影的
   * `event_inbox` 与新创建的 `notification`，避免 worker 与 web 双进程拆分时实时推送失明。
   */
  async syncConnectedWorkspaces(): Promise<number> {
    if (this.totalConnections === 0 || this.syncInFlight) {
      return 0;
    }

    this.syncInFlight = true;
    let emitted = 0;
    try {
      const activeWorkspaceIds = [...this.clientsByWorkspace.keys()];
      for (const workspaceId of activeWorkspaceIds) {
        if (!this.canDeliverBusinessEvents(workspaceId)) continue;
        const cursor = this.workspaceCursors.get(workspaceId);
        if (!cursor) continue;

        try {
          const delta = await this.prisma.withWorkspace(workspaceId, async (tx) => {
            const [events, notifications] = await Promise.all([
              tx.eventInbox.findMany({
                where: {
                  workspaceId,
                  projectionStatus: 'APPLIED',
                  createdAt: { gte: cursor.eventSince },
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                take: MAX_SYNC_ROWS_PER_TICK,
                select: {
                  id: true,
                  eventId: true,
                  type: true,
                  aggregateId: true,
                  payload: true,
                  createdAt: true,
                },
              }),
              tx.notification.findMany({
                where: {
                  workspaceId,
                  ...(cursor.notificationAfterId
                    ? { OR: [
                        { createdAt: { gt: cursor.notificationSince } },
                        { createdAt: cursor.notificationSince, id: { gt: cursor.notificationAfterId } },
                      ] }
                    : { createdAt: { gte: cursor.notificationSince } }),
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                take: MAX_SYNC_ROWS_PER_TICK,
                select: {
                  id: true,
                  type: true,
                  userId: true,
                  refId: true,
                  createdAt: true,
                },
              }),
            ]);
            const rows = Array.isArray(notifications) ? notifications : [];
            const discovery = rows.filter((row) => row.userId === null && discoveryNotificationStatus(row.type)
              && !cursor.seenNotificationIds.has(row.id));
            return {
              events: Array.isArray(events) ? events : [],
              notifications: rows,
              verifiedDiscoveryIds: discovery.length
                ? await verifiedDiscoveryNotifications(tx, workspaceId, discovery)
                : new Set<string>(),
            };
          });

          // 查库期间若所有连接都已断开或进入复核等待，保留当前游标。
          if (this.workspaceCursors.get(workspaceId) !== cursor || !this.canDeliverBusinessEvents(workspaceId)) continue;

          for (const ev of delta.events) {
            if (ev.createdAt > cursor.eventSince) {
              cursor.eventSince = ev.createdAt;
            }
            const dedupeKey = ev.eventId || ev.id;
            if (cursor.seenEventIds.has(dedupeKey)) continue;
            trackBoundedId(cursor.seenEventIds, dedupeKey);

            const signals = mapEventInboxToRealtimeSignals(ev);
            for (const signal of signals) {
              this.publish(workspaceId, signal.type, signal.data, {
                coalesceKey: signal.coalesceKey,
              });
              emitted += 1;
            }
          }

          for (const notif of delta.notifications) {
            if (notif.createdAt > cursor.notificationSince) {
              cursor.notificationSince = notif.createdAt;
              cursor.notificationAfterId = undefined;
            }
            // 满页时按时间和 ID 继续，避免同一毫秒的前 50 条永远占满下一页。
            if (delta.notifications.length === MAX_SYNC_ROWS_PER_TICK) cursor.notificationAfterId = notif.id;
            if (cursor.seenNotificationIds.has(notif.id)) continue;
            if (discoveryNotificationStatus(notif.type)) {
              if (delta.verifiedDiscoveryIds.has(notif.id)) {
                emitted += this.emitDiscoveryNotification(workspaceId, notif);
              } else {
                // 历史通知或收件人异常的行也不能退回普通通知刷新。
                trackBoundedId(cursor.seenNotificationIds, notif.id);
              }
              continue;
            }
            trackBoundedId(cursor.seenNotificationIds, notif.id);

            if (notif.userId) {
              this.refreshRecipient(workspaceId, notif.userId);
              emitted += 1;
              continue;
            }
            if (PERSONAL_NOTIFICATION_TYPES.has(notif.type)) continue;
            this.publish(
              workspaceId,
              'notification.created',
              {},
              { coalesceKey: `notif:${notif.refId ?? notif.type}` },
            );
            emitted += 1;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.warn(`SSE 跨进程增量同步跳过 workspace=${workspaceId}: ${message}`);
        }
      }
      return emitted;
    } finally {
      this.syncInFlight = false;
    }
  }

  refreshRecipient(workspaceId: string, userId: string) {
    void this.deliver(workspaceId, 'notification.created', {}, userId);
  }

  private async deliver(
    inputWorkspaceId: string,
    type: RealtimeEventType,
    data: Record<string, unknown>,
    recipient?: string,
  ): Promise<void> {
    const workspaceId = inputWorkspaceId.toLowerCase();
    const bucket = this.clientsByWorkspace.get(workspaceId);
    if (!bucket || bucket.size === 0) return;

    const frame = formatSseFrame({
      id: randomUUID(),
      type,
      workspaceId,
      occurredAt: new Date().toISOString(),
      // BFF 直推与跨进程桥接都只通知失效。详情页无标识时刷新当前线索，由 HTTP 重新鉴权。
      data: type === 'enrichment.ready' || type === 'notification.created' ? {} : data,
    });

    // The separate admin process can revoke both participants' sessions.
    // Snapshot the audience before awaiting the same batch check as channel delivery.
    const recipients = [...bucket].filter(client => client.active && client.audience === 'workbench'
      && !client.closed && (!recipient || client.userId === recipient));
    if (!recipients.length) return;
    if (type === 'heartbeat') {
      this.writeFrame({frame,recipients});
      return;
    }

    // One batch in flight per workspace. Later events require a fresh check,
    // never a decision made before the event or before a recipient subscribed.
    const queued = this.pendingFrames.get(workspaceId);
    if (queued) {
      if (queued.length >= 128) {
        // Bound memory for slow workspaces. Reconnect rather than silently
        // skipping an invalidation or using an obsolete authorization.
        for (const client of recipients) this.closeClient(client);
        return;
      }
      queued.push({frame,recipients});
      return;
    }
    const pending: WorkbenchFrame[] = [];
    this.pendingFrames.set(workspaceId,pending);
    try {
      let batch = [{frame,recipients}];
      while (batch.length) {
        const clients = [...new Set(batch.flatMap(event => event.recipients))].filter(client => !client.closed);
        if (clients.length) {
          const valid = await this.findValidClients(workspaceId,clients);
          if (valid) {
            for (const event of batch) this.writeFrame(event, valid);
          } else {
            for (const client of clients) client.accessCheckFailed = true;
          }
        }
        batch = pending.splice(0);
      }
    } finally {
      this.pendingFrames.delete(workspaceId);
    }
  }

  private writeFrame({frame,recipients}: WorkbenchFrame, valid?: Set<ConnectedClient>): void {
    for (const client of recipients) {
      if (client.closed) continue;
      if (client.res.writableEnded || client.res.destroyed || (valid && !valid.has(client))) {
        this.closeClient(client);
        continue;
      }
      if (valid) client.accessCheckFailed = false;
      try {
        // Bound the HTTP buffer as well as the pending authorization batch.
        if (!client.res.write(frame)) this.closeClient(client, true);
      } catch {
        this.closeClient(client, true);
      }
    }
  }

  publishChannel(workspaceId: string, eventId: string, change: Record<string, unknown>): void {
    const scope = workspaceId.toLowerCase();
    void this.deliverChannelFrame(scope, formatSseFrame({
      id: eventId, type: 'channel.resource.updated', workspaceId: scope,
      occurredAt: new Date().toISOString(), data: change,
    }));
  }

  private async deliverChannelFrame(workspaceId: string, frame: string): Promise<void> {
    const bucket = this.clientsByWorkspace.get(workspaceId);
    const channels = [...bucket ?? []].filter(({ audience, active, closed }) => audience === 'channels' && active && !closed);
    if (!channels.length) return;

    const valid = await this.findValidClients(workspaceId, channels);
    for (const client of channels) {
      if (!valid?.has(client) || client.res.destroyed || client.res.writableEnded) {
        this.closeClient(client);
        continue;
      }
      if (client.closed) continue;
      client.accessCheckFailed = false;
      try {
        if (!client.res.write(frame)) this.closeClient(client, true);
      } catch {
        this.closeClient(client, true);
      }
    }
  }

  private canDeliverBusinessEvents(workspaceId: string): boolean {
    for (const client of this.clientsByWorkspace.get(workspaceId) ?? []) {
      if (client.audience === 'workbench' && client.active && !client.accessCheckFailed) return true;
    }
    return false;
  }

  private closeClient(client: ConnectedClient, force = false): void {
    if (client.closed) return;
    this.removeClient(client);
    if (client.res.destroyed) return;
    try {
      if (client.audience === 'channels' && client.active && !force && !client.res.writableEnded) {
        // An orderly SSE end also reaches clients behind the HTTP proxy.
        client.res.end();
      } else {
        client.res.destroy();
      }
    } catch {
      // 连接已从推送列表移除，关闭时的 socket 异常不影响撤权操作。
    }
  }

  private removeClient(client: ConnectedClient): void {
    if (client.closed) return;
    client.closed = true;

    const bucket = this.clientsByWorkspace.get(client.workspaceId);
    if (bucket && bucket.delete(client)) {
      this.totalConnections = Math.max(0, this.totalConnections - 1);
      if (bucket.size === 0) {
        this.clientsByWorkspace.delete(client.workspaceId);
        this.workspaceCursors.delete(client.workspaceId);
      }
    }

    if (this.totalConnections === 0) {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.crossProcessSyncTimer) {
        clearInterval(this.crossProcessSyncTimer);
        this.crossProcessSyncTimer = null;
      }
      if (this.accessRecheckTimer) {
        clearInterval(this.accessRecheckTimer);
        this.accessRecheckTimer = null;
      }
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== null || this.totalConnections === 0) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, this.heartbeatMs());
    this.heartbeatTimer.unref?.();
  }

  private ensureCrossProcessSync(): void {
    if (this.crossProcessSyncTimer !== null || this.totalConnections === 0) {
      return;
    }
    const intervalMs = this.crossProcessSyncMs();
    if (intervalMs <= 0) return;
    this.crossProcessSyncTimer = setInterval(() => {
      void this.syncConnectedWorkspaces().catch(() => undefined);
    }, intervalMs);
    this.crossProcessSyncTimer.unref?.();
  }

  private ensureAccessRecheck(): void {
    if (this.accessRecheckTimer !== null || this.totalConnections === 0) return;
    this.nextFullAccessRecheckAt = Date.now() + ACCESS_RECHECK_MS;
    this.accessRecheckTimer = setInterval(() => {
      void this.recheckAccess();
    }, ACCESS_RECHECK_RETRY_MS);
    this.accessRecheckTimer.unref();
  }

  onModuleDestroy(): void {
    for (const bucket of this.clientsByWorkspace.values()) {
      for (const client of bucket) this.closeClient(client);
    }
    for (const pending of this.coalesced.values()) {
      clearTimeout(pending.timer);
    }
    this.coalesced.clear();
  }
}
