/**
 * 全站单轨实时事件总线：BroadcastChannel + navigator.locks（Web Locks 选主）。
 *
 * 绝对不建 SharedWorker / Web Worker！严格对齐 00-权威口径总表 & 08-时序契约 & 11-边缘闭环：
 *  1) 按 workspaceId 竞选独占锁 `gainos-sse-leader:${workspaceId}`，同一浏览器同空间恒只有 1 个 Leader；
 *  2) 单浏览器恒占 ≤2 条 SSE：
 *     - `workbench`（GET /api/v1/events/stream）：正式工作台常驻 1 条；
 *     - `channels`（GET /api/channels/events）：仅当同浏览器内存在 Tab 停留沟通/社媒页时按需开启 1 条，
 *       离开且持续 15s 无任何活跃订阅者后自动关闭释放槽位；
 *  3) 公开壳与 `identityOnly` 受限壳强制 0 连接（直接拒绝建连并释放一切锁）；
 *  4) 故障分级：
 *     - 401/403：立即熔断停连 + 经 gainos-auth-sync 广播 SESSION_INVALIDATED；
 *     - 429 SSE_CONNECTION_LIMIT：停止暴力重连，退化为 30s 可见性轮询（document.visibilityState === 'visible'）；
 *     - 503 RECOVERY_HOLD：暂停重连（遵守 Retry-After 默认 60s）并通知维护态；
 *     - 网络断连：指数退避 2s → 4s → 8s → 16s → 30s + 0~25% Jitter；
 *  5) 250ms 批量合帧分发（按 type + coalesceKey 去重，防高频事件引发 TanStack Query 刷新风暴）。
 */

import { broadcastAuthSync, getTabId } from './auth-sync';
import { channelUpdate } from './channel-update';

export type SseStreamKind = 'workbench' | 'channels';

export type RealtimeEventType =
  | 'discovery.progress'
  | 'document.status'
  | 'notification.created'
  | 'enrichment.ready'
  | 'channel.resource.updated'
  | 'heartbeat';

export interface RealtimeEventEnvelope {
  readonly id: string;
  readonly type: RealtimeEventType;
  readonly workspaceId: string;
  readonly occurredAt: string;
  readonly data: Record<string, unknown>;
}

export type SseBusConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'degraded-polling'
  | 'recovery-hold'
  | 'auth-revoked';

export interface SseBusStartOptions {
  authenticated: boolean;
  identityOnly?: boolean;
  workspaceId: string | null | undefined;
}

export interface SseBusSnapshot {
  readonly tabId: string;
  readonly role: 'idle' | 'follower' | 'leader';
  readonly workspaceId: string | null;
  readonly state: SseBusConnectionState;
  readonly activeStreams: readonly SseStreamKind[];
  readonly channelsDemandCount: number;
  readonly degradedPolling: boolean;
}

export type SseBatchListener = (events: readonly RealtimeEventEnvelope[]) => void;
export type SseStateListener = (snapshot: SseBusSnapshot) => void;
export type SseFallbackPollListener = () => void;
export type SseRecoveryHoldListener = (retryAfterSeconds: number) => void;
export type SseSessionRevokedListener = (reason: string) => void;

const WORKBENCH_STREAM_URL = '/api/v1/events/stream';
const CHANNELS_STREAM_URL = '/api/channels/events';
const CHANNELS_IDLE_CLOSE_MS = 15_000;
const CHANNELS_DEMAND_TTL_MS = 25_000;
const CHANNELS_DEMAND_HEARTBEAT_MS = 10_000;
const COALESCE_WINDOW_MS = 250;
const DEGRADED_POLL_INTERVAL_MS = 30_000;
/**
 * Web Locks 在进程内释放（<1ms）快于旧 Leader Tab 的 TCP FIN 到达服务端（~5-10ms）；
 * 新 Leader 抢到锁后等待 80ms 接管缓冲窗再建连，避免旧连接尚未被服务端回收时瞬态叠出 >2 条连接。
 */
const LEADER_HANDOFF_GRACE_MS = 80;
const BACKOFF_STEPS_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

type BusWireMessage =
  | { type: 'SSE_EVENT'; senderId: string; stream: SseStreamKind; event: RealtimeEventEnvelope }
  | { type: 'LEADER_STATE'; senderId: string; state: SseBusConnectionState; activeStreams: SseStreamKind[]; retryAfterSeconds?: number }
  | { type: 'CHANNELS_DEMAND'; senderId: string; active: boolean; ts: number }
  | { type: 'CHANNELS_QUERY'; senderId: string }
  | { type: 'RETRY_REALTIME'; senderId: string };

function streamUrl(stream: SseStreamKind): string {
  return stream === 'workbench' ? WORKBENCH_STREAM_URL : CHANNELS_STREAM_URL;
}

function coalesceKeyOf(ev: RealtimeEventEnvelope): string {
  const d = ev.data ?? {};
  if (ev.type === 'channel.resource.updated') {
    // A publishing event must not replace a simultaneous inbox update. Batch
    // unscoped messages together and keep the task IDs used by open drawers.
    const { type, id, conversationId, publishing, legacySocial } = channelUpdate(d);
    return JSON.stringify([ev.type, type, legacySocial, conversationId, publishing ? id : '']);
  }
  const id = d.runId ?? d.documentId ?? d.conversationId ?? d.notificationId ?? d.action ?? '';
  return `${ev.type}:${String(id)}`;
}

function backoffWithJitter(attempt: number): number {
  const idx = Math.min(attempt, BACKOFF_STEPS_MS.length - 1);
  const base = BACKOFF_STEPS_MS[idx]!;
  return Math.round(base * (1 + Math.random() * 0.25));
}

function parseRetryAfterSeconds(res: Response, fallback = 60): number {
  const raw = res.headers.get('retry-after');
  const sec = raw ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : fallback;
}

function parseSseBlock(rawBlock: string): { eventName?: string; id?: string; data: string } | null {
  let eventName: string | undefined;
  let id: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of rawBlock.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'id') id = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  return { eventName, id, data: dataLines.join('\n') };
}

class GainOsSseBus {
  private readonly tabId = getTabId();
  private workspaceId: string | null = null;
  private role: 'idle' | 'follower' | 'leader' = 'idle';
  private state: SseBusConnectionState = 'idle';
  private runToken = 0;

  private channel: BroadcastChannel | null = null;
  private lockAbort: AbortController | null = null;
  private lockRelease: (() => void) | null = null;
  private handoffReady = false;
  private handoffTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly streamControllers = new Map<SseStreamKind, AbortController>();
  private readonly streamReconnectTimers = new Map<SseStreamKind, ReturnType<typeof setTimeout>>();
  private readonly streamRetries = new Map<SseStreamKind, number>();

  /** 本 Tab 本地对 channels 流的引用计数（沟通/社媒页 mount 时 +1，unmount 时 -1）。 */
  private localChannelsRefCount = 0;
  /** 跨 Tab 活跃 channels 订阅者心跳表：tabId -> 最后心跳时间戳。 */
  private readonly remoteChannelsDemands = new Map<string, number>();
  private channelsDemandHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private channelsIdleCloseTimer: ReturnType<typeof setTimeout> | null = null;

  /** 250ms 批量合帧缓冲。 */
  private readonly coalesceBuffer = new Map<string, RealtimeEventEnvelope>();
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;

  /** 429 退化 30s 可见性轮询计时器。 */
  private degradedPollTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryHoldTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly batchListeners = new Set<SseBatchListener>();
  private readonly stateListeners = new Set<SseStateListener>();
  private readonly fallbackPollListeners = new Set<SseFallbackPollListener>();
  private readonly recoveryHoldListeners = new Set<SseRecoveryHoldListener>();
  private readonly sessionRevokedListeners = new Set<SseSessionRevokedListener>();

  private lifecycleBound = false;

  constructor() {
    this.bindWindowLifecycle();
    if (import.meta.env.DEV && typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__GAINOS_SSE_BUS__ = {
        getSnapshot: () => this.getSnapshot(),
        retryRealtime: () => this.retryRealtime(),
        acquireChannelsStream: () => this.acquireChannelsStream(),
        start: (opts: SseBusStartOptions) => this.start(opts),
        stop: () => this.stop(),
      };
    }
  }

  private bindWindowLifecycle(): void {
    if (this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = true;
    const onUnload = () => {
      this.stop();
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
  }

  getSnapshot(): SseBusSnapshot {
    return {
      tabId: this.tabId,
      role: this.role,
      workspaceId: this.workspaceId,
      state: this.state,
      activeStreams: [...this.streamControllers.keys()],
      channelsDemandCount: this.totalChannelsDemandCount(),
      degradedPolling: this.state === 'degraded-polling',
    };
  }

  /** 启动或切换实时总线。公开壳与 identityOnly 壳强制 0 连接。 */
  start(options: SseBusStartOptions): void {
    if (!options.authenticated || options.identityOnly || !options.workspaceId) {
      this.stop();
      return;
    }
    if (this.workspaceId === options.workspaceId && this.role !== 'idle' && this.state !== 'auth-revoked') {
      return;
    }

    this.stop();
    this.workspaceId = options.workspaceId;
    this.role = 'follower';
    this.state = 'connecting';
    const token = ++this.runToken;

    this.openBusChannel(options.workspaceId);
    if (this.localChannelsRefCount > 0) {
      this.startChannelsDemandHeartbeat();
      this.postWire({ type: 'CHANNELS_DEMAND', senderId: this.tabId, active: true, ts: Date.now() });
    }
    this.emitState();
    this.requestLeaderLock(options.workspaceId, token);
  }

  /** 彻底停止实时总线、关闭全部在途 SSE、释放 Web Lock 与 BroadcastChannel。 */
  stop(): void {
    this.runToken += 1;
    this.clearHandoffTimer();
    this.handoffReady = false;
    this.closeAllStreams();
    this.stopDegradedPolling();
    this.clearRecoveryTimer();
    this.clearChannelsTimers();

    if (this.localChannelsRefCount > 0 && this.channel) {
      this.postWire({ type: 'CHANNELS_DEMAND', senderId: this.tabId, active: false, ts: Date.now() });
    }
    this.remoteChannelsDemands.clear();

    if (this.lockAbort) {
      try {
        this.lockAbort.abort();
      } catch {
        // ignore
      }
      this.lockAbort = null;
    }
    if (this.lockRelease) {
      const release = this.lockRelease;
      this.lockRelease = null;
      release();
    }

    if (this.channel) {
      try {
        this.channel.close();
      } catch {
        // ignore
      }
      this.channel = null;
    }

    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.coalesceBuffer.clear();

    this.workspaceId = null;
    this.role = 'idle';
    this.state = 'idle';
    this.emitState();
  }

  /**
   * 停留沟通（/inbox）或社媒（/social）页时调用，声明需要按需开启 `channels` SSE；
   * 返回释放函数（页面离开/unmount 必调；全浏览器无订阅者后 15s 自动关闭 channels 流）。
   */
  acquireChannelsStream(): () => void {
    this.localChannelsRefCount += 1;
    if (this.workspaceId) {
      this.startChannelsDemandHeartbeat();
      this.postWire({ type: 'CHANNELS_DEMAND', senderId: this.tabId, active: true, ts: Date.now() });
      if (this.role === 'leader') {
        this.reconcileChannelsStream();
      }
    }
    this.emitState();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.localChannelsRefCount = Math.max(0, this.localChannelsRefCount - 1);
      if (this.localChannelsRefCount === 0) {
        this.stopChannelsDemandHeartbeat();
        if (this.workspaceId) {
          this.postWire({ type: 'CHANNELS_DEMAND', senderId: this.tabId, active: false, ts: Date.now() });
        }
      }
      if (this.role === 'leader') {
        this.reconcileChannelsStream();
      }
      this.emitState();
    };
  }

  /** 在 429 降级或维护态后由用户显式点击恢复实时推送。 */
  retryRealtime(): void {
    if (!this.workspaceId || this.state === 'auth-revoked') return;
    if (this.role === 'leader') {
      this.clearHandoffTimer();
      this.handoffReady = true;
      this.stopDegradedPolling();
      this.clearRecoveryTimer();
      this.state = 'connecting';
      this.streamRetries.clear();
      this.openStream('workbench', this.runToken);
      this.reconcileChannelsStream();
      this.broadcastLeaderState();
      this.emitState();
    } else {
      this.postWire({ type: 'RETRY_REALTIME', senderId: this.tabId });
    }
  }

  subscribeEvents(listener: SseBatchListener): () => void {
    this.batchListeners.add(listener);
    return () => {
      this.batchListeners.delete(listener);
    };
  }

  subscribeState(listener: SseStateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onFallbackPoll(listener: SseFallbackPollListener): () => void {
    this.fallbackPollListeners.add(listener);
    return () => {
      this.fallbackPollListeners.delete(listener);
    };
  }

  onRecoveryHold(listener: SseRecoveryHoldListener): () => void {
    this.recoveryHoldListeners.add(listener);
    return () => {
      this.recoveryHoldListeners.delete(listener);
    };
  }

  onSessionRevoked(listener: SseSessionRevokedListener): () => void {
    this.sessionRevokedListeners.add(listener);
    return () => {
      this.sessionRevokedListeners.delete(listener);
    };
  }

  // ── Web Locks 选主（零 SharedWorker） ──

  private requestLeaderLock(workspaceId: string, token: number): void {
    const lockName = `gainos-sse-leader:${workspaceId}`;
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks || typeof locks.request !== 'function') {
      this.state = 'degraded-polling';
      this.startDegradedPolling();
      this.emitState();
      return;
    }

    const abort = new AbortController();
    this.lockAbort = abort;

    locks
      .request(lockName, { mode: 'exclusive', signal: abort.signal }, async () => {
        if (token !== this.runToken || this.workspaceId !== workspaceId) return;
        this.becomeLeader(token);
        await new Promise<void>((resolve) => {
          this.lockRelease = resolve;
          abort.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      })
      .catch(() => {
        if (abort.signal.aborted || token !== this.runToken) return;
        this.state = 'degraded-polling';
        this.startDegradedPolling();
        this.emitState();
      });
  }

  private clearHandoffTimer(): void {
    if (this.handoffTimer) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = null;
    }
  }

  private becomeLeader(token: number): void {
    if (token !== this.runToken || !this.workspaceId) return;
    this.clearHandoffTimer();
    this.handoffReady = false;
    this.role = 'leader';
    this.state = 'connecting';
    this.streamRetries.clear();
    this.emitState();
    this.broadcastLeaderState();

    // 主动向其他在线 Follower 询问是否停留在沟通/社媒页，在 80ms 缓冲窗内收齐需求
    this.postWire({ type: 'CHANNELS_QUERY', senderId: this.tabId });

    const lockSignal = this.lockAbort?.signal;
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = null;
      if (token !== this.runToken || this.role !== 'leader' || !this.workspaceId || lockSignal?.aborted) {
        return;
      }
      this.handoffReady = true;
      this.openStream('workbench', token);
      this.reconcileChannelsStream();
    }, LEADER_HANDOFF_GRACE_MS);
  }

  // ── BroadcastChannel 内部通信 ──

  private openBusChannel(workspaceId: string): void {
    if (typeof BroadcastChannel === 'undefined') return;
    this.channel = new BroadcastChannel(`gainos-sse-bus:${workspaceId}`);
    this.channel.onmessage = (ev: MessageEvent<BusWireMessage>) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object' || msg.senderId === this.tabId) return;

      if (msg.type === 'SSE_EVENT') {
        this.enqueueEvent(msg.event);
        return;
      }

      if (msg.type === 'LEADER_STATE' && this.role !== 'leader') {
        const prev = this.state;
        this.state = msg.state;
        if (msg.state === 'degraded-polling') {
          this.startDegradedPolling();
        } else {
          this.stopDegradedPolling();
        }
        if (msg.state === 'recovery-hold' && prev !== 'recovery-hold') {
          this.notifyRecoveryHold(msg.retryAfterSeconds ?? 60);
        }
        this.emitState();
        return;
      }

      if (msg.type === 'CHANNELS_QUERY') {
        if (this.localChannelsRefCount > 0) {
          this.postWire({ type: 'CHANNELS_DEMAND', senderId: this.tabId, active: true, ts: Date.now() });
        }
        return;
      }

      if (msg.type === 'CHANNELS_DEMAND') {
        if (msg.active) {
          this.remoteChannelsDemands.set(msg.senderId, msg.ts || Date.now());
        } else {
          this.remoteChannelsDemands.delete(msg.senderId);
        }
        if (this.role === 'leader') {
          this.reconcileChannelsStream();
        }
        this.emitState();
        return;
      }

      if (msg.type === 'RETRY_REALTIME' && this.role === 'leader') {
        this.retryRealtime();
      }
    };
  }

  private postWire(msg: BusWireMessage): void {
    if (!this.channel) return;
    try {
      this.channel.postMessage(msg);
    } catch {
      // ignore closed channel
    }
  }

  private broadcastLeaderState(retryAfterSeconds?: number): void {
    this.postWire({
      type: 'LEADER_STATE',
      senderId: this.tabId,
      state: this.state,
      activeStreams: [...this.streamControllers.keys()],
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
  }

  // ── channels 按需开关与 15s 空闲回收 ──

  private pruneExpiredRemoteDemands(): void {
    const cutoff = Date.now() - CHANNELS_DEMAND_TTL_MS;
    for (const [id, ts] of this.remoteChannelsDemands) {
      if (ts < cutoff) this.remoteChannelsDemands.delete(id);
    }
  }

  private totalChannelsDemandCount(): number {
    this.pruneExpiredRemoteDemands();
    return (this.localChannelsRefCount > 0 ? 1 : 0) + this.remoteChannelsDemands.size;
  }

  private startChannelsDemandHeartbeat(): void {
    if (this.channelsDemandHeartbeatTimer) return;
    this.channelsDemandHeartbeatTimer = setInterval(() => {
      if (this.localChannelsRefCount > 0 && this.workspaceId) {
        this.postWire({ type: 'CHANNELS_DEMAND', senderId: this.tabId, active: true, ts: Date.now() });
      }
    }, CHANNELS_DEMAND_HEARTBEAT_MS);
  }

  private stopChannelsDemandHeartbeat(): void {
    if (this.channelsDemandHeartbeatTimer) {
      clearInterval(this.channelsDemandHeartbeatTimer);
      this.channelsDemandHeartbeatTimer = null;
    }
  }

  private clearChannelsTimers(): void {
    this.stopChannelsDemandHeartbeat();
    if (this.channelsIdleCloseTimer) {
      clearTimeout(this.channelsIdleCloseTimer);
      this.channelsIdleCloseTimer = null;
    }
  }

  private reconcileChannelsStream(): void {
    if (this.role !== 'leader' || !this.workspaceId || !this.handoffReady) return;
    if (this.state === 'auth-revoked' || this.state === 'degraded-polling' || this.state === 'recovery-hold') {
      this.closeStream('channels');
      return;
    }

    const demand = this.totalChannelsDemandCount();
    if (demand > 0) {
      if (this.channelsIdleCloseTimer) {
        clearTimeout(this.channelsIdleCloseTimer);
        this.channelsIdleCloseTimer = null;
      }
      if (!this.streamControllers.has('channels') && !this.streamReconnectTimers.has('channels')) {
        this.openStream('channels', this.runToken);
      }
      return;
    }

    // 所有订阅者已离开沟通/社媒页：延迟 15s 自动关闭 channels 流
    if (this.streamControllers.has('channels') && !this.channelsIdleCloseTimer) {
      this.channelsIdleCloseTimer = setTimeout(() => {
        this.channelsIdleCloseTimer = null;
        if (this.totalChannelsDemandCount() === 0) {
          this.closeStream('channels');
          this.broadcastLeaderState();
          this.emitState();
        }
      }, CHANNELS_IDLE_CLOSE_MS);
    }
  }

  // ── 基于 fetch 流式读取的 SSE 引擎（可精准识别 401/403/429/503 状态码与头） ──

  private openStream(stream: SseStreamKind, token: number): void {
    if (token !== this.runToken || this.role !== 'leader' || !this.workspaceId) return;
    this.closeStream(stream);

    const ctrl = new AbortController();
    this.streamControllers.set(stream, ctrl);
    this.emitState();

    void this.consumeStream(stream, token, ctrl);
  }

  private async consumeStream(stream: SseStreamKind, token: number, ctrl: AbortController): Promise<void> {
    try {
      const res = await fetch(streamUrl(stream), {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'text/event-stream' },
        signal: ctrl.signal,
      });

      if (token !== this.runToken || ctrl.signal.aborted) return;

      if (!res.ok) {
        await this.handleHttpFailure(stream, token, res);
        return;
      }

      if (!res.body) {
        this.scheduleReconnect(stream, token);
        return;
      }

      // 握手成功：重置重试计数，更新已连接态
      this.streamRetries.set(stream, 0);
      if (this.state !== 'connected') {
        this.state = 'connected';
        this.stopDegradedPolling();
        this.broadcastLeaderState();
        this.emitState();
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (token === this.runToken && !ctrl.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          const sepMatch = buffer.slice(boundary).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(boundary + (sepMatch ? sepMatch[0].length : 2));
          this.handleSseBlock(stream, block);
          boundary = buffer.search(/\r?\n\r?\n/);
        }
      }

      if (token === this.runToken && !ctrl.signal.aborted && this.role === 'leader') {
        this.scheduleReconnect(stream, token);
      }
    } catch {
      if (token !== this.runToken || ctrl.signal.aborted || this.role !== 'leader') return;
      this.scheduleReconnect(stream, token);
    }
  }

  private async handleHttpFailure(stream: SseStreamKind, token: number, res: Response): Promise<void> {
    let errorCode: string | undefined;
    try {
      const parsed = (await res.json()) as { error?: { code?: string }; code?: string };
      errorCode = parsed?.error?.code ?? parsed?.code;
    } catch {
      errorCode = undefined;
    }

    if (token !== this.runToken) return;

    // 1. 401 / 403：立刻熔断停连，绝不重连，并广播 SESSION_INVALIDATED
    if (res.status === 401 || res.status === 403) {
      const reason = errorCode ?? `HTTP_${res.status}`;
      const wsId = this.workspaceId;
      this.closeAllStreams();
      this.stopDegradedPolling();
      this.clearRecoveryTimer();
      this.state = 'auth-revoked';
      this.broadcastLeaderState();
      this.emitState();
      broadcastAuthSync({ type: 'SESSION_INVALIDATED', reason, workspaceId: wsId });
      for (const listener of this.sessionRevokedListeners) {
        try {
          listener(reason);
        } catch {
          // ignore
        }
      }
      return;
    }

    // 2. 429 SSE_CONNECTION_LIMIT：停止 SSE 暴力重连，退化为 30s 可见性轮询
    if (res.status === 429 || errorCode === 'SSE_CONNECTION_LIMIT') {
      this.closeAllStreams();
      this.state = 'degraded-polling';
      this.startDegradedPolling();
      this.broadcastLeaderState();
      this.emitState();
      return;
    }

    // 3. 503 RECOVERY_HOLD：暂停重连并按 Retry-After（默认 60s）后探活
    if (res.status === 503 && errorCode === 'RECOVERY_HOLD') {
      const retryAfterSeconds = parseRetryAfterSeconds(res, 60);
      this.closeAllStreams();
      this.state = 'recovery-hold';
      this.broadcastLeaderState(retryAfterSeconds);
      this.notifyRecoveryHold(retryAfterSeconds);
      this.emitState();

      this.clearRecoveryTimer();
      this.recoveryHoldTimer = setTimeout(() => {
        this.recoveryHoldTimer = null;
        if (token === this.runToken && this.role === 'leader' && this.state === 'recovery-hold') {
          this.retryRealtime();
        }
      }, retryAfterSeconds * 1_000);
      return;
    }

    // 4. 其他瞬断/5xx：指数退避 2s → 4s → 8s → 16s → 30s + Jitter
    this.scheduleReconnect(stream, token);
  }

  private scheduleReconnect(stream: SseStreamKind, token: number): void {
    if (token !== this.runToken || this.role !== 'leader') return;
    if (stream === 'channels' && this.totalChannelsDemandCount() === 0) {
      this.closeStream('channels');
      return;
    }

    this.closeStream(stream);
    const attempt = this.streamRetries.get(stream) ?? 0;
    const delayMs = backoffWithJitter(attempt);
    this.streamRetries.set(stream, attempt + 1);

    if (this.streamControllers.size === 0) {
      this.state = 'connecting';
      this.broadcastLeaderState();
      this.emitState();
    }

    const timer = setTimeout(() => {
      this.streamReconnectTimers.delete(stream);
      if (token === this.runToken && this.role === 'leader') {
        if (stream === 'channels' && this.totalChannelsDemandCount() === 0) return;
        this.openStream(stream, token);
      }
    }, delayMs);
    this.streamReconnectTimers.set(stream, timer);
  }

  private closeStream(stream: SseStreamKind): void {
    const timer = this.streamReconnectTimers.get(stream);
    if (timer) {
      clearTimeout(timer);
      this.streamReconnectTimers.delete(stream);
    }
    const ctrl = this.streamControllers.get(stream);
    if (ctrl) {
      this.streamControllers.delete(stream);
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
  }

  private closeAllStreams(): void {
    this.closeStream('workbench');
    this.closeStream('channels');
    this.streamRetries.clear();
  }

  private handleSseBlock(stream: SseStreamKind, rawBlock: string): void {
    const frame = parseSseBlock(rawBlock);
    if (!frame) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(frame.data) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = ((payload.type as RealtimeEventType | undefined) ??
      (frame.eventName as RealtimeEventType | undefined) ??
      'heartbeat') as RealtimeEventType;

    const envelope: RealtimeEventEnvelope = {
      id: typeof payload.id === 'string' ? payload.id : frame.id ?? `${Date.now()}`,
      type,
      workspaceId: typeof payload.workspaceId === 'string' ? payload.workspaceId : this.workspaceId ?? '',
      occurredAt: typeof payload.occurredAt === 'string' ? payload.occurredAt : new Date().toISOString(),
      data:
        payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (payload.data as Record<string, unknown>)
          : payload,
    };

    if (envelope.type === 'heartbeat') return;

    this.postWire({ type: 'SSE_EVENT', senderId: this.tabId, stream, event: envelope });
    this.enqueueEvent(envelope);
  }

  // ── 250ms 批量合帧分发 ──

  private enqueueEvent(event: RealtimeEventEnvelope): void {
    this.coalesceBuffer.set(coalesceKeyOf(event), event);
    if (this.coalesceTimer) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      if (this.coalesceBuffer.size === 0) return;
      const batch = [...this.coalesceBuffer.values()];
      this.coalesceBuffer.clear();
      for (const listener of this.batchListeners) {
        try {
          listener(batch);
        } catch {
          // ignore single subscriber failure
        }
      }
    }, COALESCE_WINDOW_MS);
  }

  // ── 429 降级 30s 可见性轮询 & 503 维护盾 ──

  private startDegradedPolling(): void {
    if (this.degradedPollTimer) return;
    this.degradedPollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      for (const listener of this.fallbackPollListeners) {
        try {
          listener();
        } catch {
          // ignore
        }
      }
    }, DEGRADED_POLL_INTERVAL_MS);
  }

  private stopDegradedPolling(): void {
    if (this.degradedPollTimer) {
      clearInterval(this.degradedPollTimer);
      this.degradedPollTimer = null;
    }
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryHoldTimer) {
      clearTimeout(this.recoveryHoldTimer);
      this.recoveryHoldTimer = null;
    }
  }

  private notifyRecoveryHold(retryAfterSeconds: number): void {
    for (const listener of this.recoveryHoldListeners) {
      try {
        listener(retryAfterSeconds);
      } catch {
        // ignore
      }
    }
  }

  private emitState(): void {
    const snap = this.getSnapshot();
    for (const listener of this.stateListeners) {
      try {
        listener(snap);
      } catch {
        // ignore
      }
    }
  }
}

export const sseBus = new GainOsSseBus();
