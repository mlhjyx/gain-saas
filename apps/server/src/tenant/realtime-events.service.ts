import { Inject, Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';

export const REALTIME_EVENT_TYPES = [
  'discovery.progress',
  'document.status',
  'notification.created',
  'enrichment.ready',
  'heartbeat',
] as const;

export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[number];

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
  readonly unsubscribe: () => void;
}

export type SubscribeResult =
  | { readonly ok: true; readonly handle: RealtimeClientHandle }
  | { readonly ok: false; readonly reason: 'WORKSPACE_LIMIT' | 'GLOBAL_LIMIT'; readonly limit: number };

interface ConnectedClient {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly res: Pick<Response, 'write' | 'end' | 'writableEnded' | 'destroyed'>;
  closed: boolean;
}

interface PendingCoalescedEvent {
  readonly workspaceId: string;
  readonly type: RealtimeEventType;
  readonly data: Record<string, unknown>;
  readonly timer: NodeJS.Timeout;
}

const DEFAULT_MAX_PER_WORKSPACE = 25;
const DEFAULT_MAX_TOTAL = 2000;
const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_COALESCE_MS = 250;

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
 * - 心跳定时器按需懒启停（无连接时 0 个定时器，满足启动零空转约束）；
 * - 轻量服务端事件合并（coalesce）削峰，连接关闭立即清理全部监听与桶引用。
 */
@Injectable()
export class RealtimeEventsService implements OnModuleDestroy {
  private readonly clientsByWorkspace = new Map<string, Set<ConnectedClient>>();
  private readonly coalesced = new Map<string, PendingCoalescedEvent>();
  private totalConnections = 0;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(@Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig) {}

  private maxPerWorkspace(): number {
    const raw = this.config?.SSE_MAX_CONNECTIONS_PER_WORKSPACE;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(200, Math.max(1, Math.trunc(raw)))
      : DEFAULT_MAX_PER_WORKSPACE;
  }

  private maxTotal(): number {
    const raw = this.config?.SSE_MAX_TOTAL_CONNECTIONS;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(20_000, Math.max(1, Math.trunc(raw)))
      : DEFAULT_MAX_TOTAL;
  }

  private heartbeatMs(): number {
    const raw = this.config?.SSE_HEARTBEAT_INTERVAL_MS;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(120_000, Math.max(50, Math.trunc(raw)))
      : DEFAULT_HEARTBEAT_MS;
  }

  private coalesceMs(): number {
    const raw = this.config?.SSE_COALESCE_WINDOW_MS;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(5_000, Math.max(0, Math.trunc(raw)))
      : DEFAULT_COALESCE_MS;
  }

  getConnectionStats(): {
    total: number;
    workspaces: number;
    heartbeatActive: boolean;
  } {
    return {
      total: this.totalConnections,
      workspaces: this.clientsByWorkspace.size,
      heartbeatActive: this.heartbeatTimer !== null,
    };
  }

  getWorkspaceConnectionCount(workspaceId: string): number {
    return this.clientsByWorkspace.get(workspaceId)?.size ?? 0;
  }

  subscribe(input: {
    workspaceId: string;
    userId: string;
    res: Pick<Response, 'write' | 'end' | 'writableEnded' | 'destroyed'>;
  }): SubscribeResult {
    const globalLimit = this.maxTotal();
    if (this.totalConnections >= globalLimit) {
      return { ok: false, reason: 'GLOBAL_LIMIT', limit: globalLimit };
    }

    const wsLimit = this.maxPerWorkspace();
    let bucket = this.clientsByWorkspace.get(input.workspaceId);
    if (bucket && bucket.size >= wsLimit) {
      return { ok: false, reason: 'WORKSPACE_LIMIT', limit: wsLimit };
    }

    const client: ConnectedClient = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      userId: input.userId,
      res: input.res,
      closed: false,
    };

    if (!bucket) {
      bucket = new Set<ConnectedClient>();
      this.clientsByWorkspace.set(input.workspaceId, bucket);
    }
    bucket.add(client);
    this.totalConnections += 1;
    this.ensureHeartbeat();

    const unsubscribe = () => this.removeClient(client);
    return {
      ok: true,
      handle: {
        id: client.id,
        workspaceId: client.workspaceId,
        userId: client.userId,
        unsubscribe,
      },
    };
  }

  /**
   * 仅向指定 workspaceId 的已连接客户端发送事件；支持轻量合并（coalesceKey）。
   */
  publish(
    workspaceId: string,
    type: Exclude<RealtimeEventType, 'heartbeat'>,
    data: Record<string, unknown> = {},
    options: { coalesceKey?: string; immediate?: boolean } = {},
  ): void {
    if (!workspaceId) return;
    const bucket = this.clientsByWorkspace.get(workspaceId);
    if (!bucket || bucket.size === 0) return;

    const windowMs = options.immediate ? 0 : this.coalesceMs();
    if (windowMs <= 0) {
      this.deliver(workspaceId, type, data);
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
      this.deliver(pending.workspaceId, pending.type, pending.data);
    }, windowMs);
    timer.unref?.();

    this.coalesced.set(key, {
      workspaceId,
      type,
      data,
      timer,
    });
  }

  sendHeartbeat(): void {
    const nowIso = new Date().toISOString();
    for (const [workspaceId] of this.clientsByWorkspace) {
      this.deliver(workspaceId, 'heartbeat', { serverTime: nowIso });
    }
  }

  private deliver(
    workspaceId: string,
    type: RealtimeEventType,
    data: Record<string, unknown>,
  ): void {
    const bucket = this.clientsByWorkspace.get(workspaceId);
    if (!bucket || bucket.size === 0) return;

    const frame = formatSseFrame({
      id: randomUUID(),
      type,
      workspaceId,
      occurredAt: new Date().toISOString(),
      data,
    });

    const stale: ConnectedClient[] = [];
    for (const client of bucket) {
      if (client.closed || client.res.writableEnded || client.res.destroyed) {
        stale.push(client);
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        stale.push(client);
      }
    }
    for (const dead of stale) {
      this.removeClient(dead);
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
      }
    }

    if (this.totalConnections === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== null || this.totalConnections === 0) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, this.heartbeatMs());
    this.heartbeatTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const pending of this.coalesced.values()) {
      clearTimeout(pending.timer);
    }
    this.coalesced.clear();

    for (const bucket of this.clientsByWorkspace.values()) {
      for (const client of bucket) {
        client.closed = true;
        try {
          if (!client.res.writableEnded && !client.res.destroyed) {
            client.res.end();
          }
        } catch {
          // 忽略关闭阶段 socket 异常
        }
      }
    }
    this.clientsByWorkspace.clear();
    this.totalConnections = 0;
  }
}
