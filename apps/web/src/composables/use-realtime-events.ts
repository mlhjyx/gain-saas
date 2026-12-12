import { computed, ref, type ComputedRef, type Ref } from 'vue';

export const REALTIME_STREAM_URL = '/api/v1/events/stream';

export const REALTIME_EVENT_TYPES = [
  'discovery.progress',
  'document.status',
  'notification.created',
  'enrichment.ready',
  'channel.resource.updated',
  'heartbeat',
] as const;

export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[number];

export type RealtimeConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'paused'
  | 'reconnecting'
  | 'disconnected';

export interface RealtimeEventPayload {
  readonly id: string;
  readonly type: RealtimeEventType;
  readonly occurredAt: string;
  readonly data: Record<string, unknown>;
}

export type RealtimeEventHandler = (event: RealtimeEventPayload) => void;
export type VisibilityReturnHandler = () => void;

export interface VisibilityTaskOptions {
  /**
   * SSE 已连接时的兜底刷新间隔（ms）；传 null 或 0 表示 SSE 正常连接期间完全不轮询。
   */
  readonly intervalMs: number | null;
  /**
   * SSE 断连/重连中时的低频兜底间隔（ms）；仅页面可见且 enabled() 为 true 时运行。
   */
  readonly disconnectedIntervalMs?: number | null;
  /** 动态启用判断（例如仅当任务运行中/文档解析中才需要兜底同步）。默认 true。 */
  readonly enabled?: () => boolean;
  /** 标签页从隐藏切回可见时，是否立即触发一次增量同步。默认 true。 */
  /** 可选任务名，用于调试与 E2E 精确断言（不影响运行时逻辑）。 */
  readonly name?: string;
  /** 切回前台时是否立刻触发一次同步；默认 true。 */
  readonly syncOnVisible?: boolean;
  /** 实际刷新回调。 */
  readonly tick: () => void | Promise<void>;
}

export interface VisibilityTaskHandle {
  /** 条件变化后主动重新计算调度（例如刚启动了一个新任务或解析已结束）。 */
  refreshSchedule(): void;
  /** 停止并注销该任务。 */
  stop(): void;
}

export interface EventSourceLike {
  onopen: ((ev: Event) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  addEventListener(type: string, listener: (ev: MessageEvent) => void): void;
  removeEventListener(type: string, listener: (ev: MessageEvent) => void): void;
  close(): void;
}

export interface DocumentVisibilityLike {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface RealtimeBusOptions {
  readonly url?: string;
  readonly baseReconnectMs?: number;
  readonly maxReconnectMs?: number;
  readonly eventSourceFactory?: (url: string) => EventSourceLike | null;
  readonly documentRef?: DocumentVisibilityLike | null;
}

interface EventSubscription {
  readonly types: ReadonlySet<RealtimeEventType>;
  readonly handler: RealtimeEventHandler;
}

interface ManagedVisibilityTask {
  readonly options: VisibilityTaskOptions;
  timer: ReturnType<typeof setTimeout> | null;
  currentIntervalMs: number | null;
  windowAnchorAt: number | null;
  stopped: boolean;
  inFlight: boolean;
}

const DEFAULT_BASE_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;
const RAPID_FLAP_WINDOW_MS = 2_000;

function defaultEventSourceFactory(url: string): EventSourceLike | null {
  if (typeof globalThis.EventSource !== 'function') return null;
  return new globalThis.EventSource(url, { withCredentials: true }) as unknown as EventSourceLike;
}

function defaultDocumentRef(): DocumentVisibilityLike | null {
  if (typeof document === 'undefined') return null;
  return document;
}

function computeReconnectDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(Math.max(attempt - 1, 0), 10);
  const cappedDelay = Math.min(maxMs, baseMs * 2 ** exp);
  return Math.round(cappedDelay * (0.5 + Math.random() * 0.5));
}

function parseEnvelope(fallbackType: RealtimeEventType, raw: unknown): RealtimeEventPayload {
  const fallback: RealtimeEventPayload = {
    id: '',
    type: fallbackType,
    occurredAt: new Date().toISOString(),
    data: {},
  };
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const type =
      typeof parsed.type === 'string' &&
      (REALTIME_EVENT_TYPES as readonly string[]).includes(parsed.type)
        ? (parsed.type as RealtimeEventType)
        : fallbackType;
    return {
      id: typeof parsed.id === 'string' ? parsed.id : '',
      type,
      occurredAt:
        typeof parsed.occurredAt === 'string' ? parsed.occurredAt : fallback.occurredAt,
      data:
        parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : {},
    };
  } catch {
    return fallback;
  }
}

export interface RealtimeEventBusDebugStats {
  readonly subscriptions: number;
  readonly tasks: number;
  readonly tasksByName: Record<string, number>;
  readonly state: RealtimeConnectionState;
  readonly paused: boolean;
}

export interface RealtimeEventBus {
  readonly state: Ref<RealtimeConnectionState>;
  readonly connected: ComputedRef<boolean>;
  readonly paused: ComputedRef<boolean>;
  readonly reconnectAttempts: Ref<number>;
  subscribe(
    types: RealtimeEventType | readonly RealtimeEventType[],
    handler: RealtimeEventHandler,
  ): () => void;
  onVisibilityReturn(handler: VisibilityReturnHandler): () => void;
  registerVisibilityTask(options: VisibilityTaskOptions): VisibilityTaskHandle;
  disconnect(): void;
  isHidden(): boolean;
  getDebugStats(): RealtimeEventBusDebugStats;
}

/**
 * 租户级单连接 SSE 实时事件总线 + Page Visibility API 后台暂停/前台瞬时同步（Wave 3 I4）：
 * - 全站共享唯一一条 `/api/v1/events/stream` 连接（引用计数自动启停）；
 * - 指数退避重连（1s → 2s → 4s → … → 30s）；
 * - 页面切入后台（visibilityState === 'hidden'）立刻断开 SSE 并暂停全部兜底定时器；
 * - 页面回到前台（visibilityState === 'visible'）立刻重连 SSE 并触发一次干脆的增量同步。
 */
export function createRealtimeEventBus(options: RealtimeBusOptions = {}): RealtimeEventBus {
  const url = options.url ?? REALTIME_STREAM_URL;
  const baseReconnectMs = options.baseReconnectMs ?? DEFAULT_BASE_RECONNECT_MS;
  const maxReconnectMs = options.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS;
  const makeEventSource = options.eventSourceFactory ?? defaultEventSourceFactory;
  const docRef = options.documentRef !== undefined ? options.documentRef : defaultDocumentRef();

  const state = ref<RealtimeConnectionState>('idle');
  const connected = computed(() => state.value === 'connected');
  const paused = computed(() => state.value === 'paused');
  const reconnectAttempts = ref(0);

  const subscriptions = new Set<EventSubscription>();
  const visibilityReturnHandlers = new Set<VisibilityReturnHandler>();
  const tasks = new Set<ManagedVisibilityTask>();

  let source: EventSourceLike | null = null;
  let sourceCleanup: (() => void) | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let visibilityListening = false;
  let lastOpenedAt = 0;
  let priorReconnectAttempts = 0;

  function isHidden(): boolean {
    return docRef?.visibilityState === 'hidden';
  }

  function hasActiveDemand(): boolean {
    return subscriptions.size > 0 || visibilityReturnHandlers.size > 0 || tasks.size > 0;
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSource(): void {
    if (sourceCleanup) {
      sourceCleanup();
      sourceCleanup = null;
    }
    if (source) {
      try {
        source.close();
      } catch {
        // 忽略关闭阶段浏览器异常
      }
      source = null;
    }
  }

  function clearTaskTimer(task: ManagedVisibilityTask, resetAnchor = true): void {
    if (task.timer !== null) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    task.currentIntervalMs = null;
    if (resetAnchor) {
      task.windowAnchorAt = null;
    }
  }

  function invokeTaskTick(task: ManagedVisibilityTask): void {
    if (task.stopped || task.inFlight) return;
    task.inFlight = true;
    try {
      const result = task.options.tick();
      Promise.resolve(result)
        .catch(() => undefined)
        .finally(() => {
          task.inFlight = false;
          if (!task.stopped) {
            scheduleTask(task, true);
          }
        });
    } catch {
      task.inFlight = false;
      if (!task.stopped) {
        scheduleTask(task, true);
      }
    }
  }

  function effectiveTaskIntervalMs(task: ManagedVisibilityTask): number | null {
    if (task.stopped || isHidden()) return null;
    if (task.options.enabled && !task.options.enabled()) return null;
    if (state.value === 'connected') {
      const interval = task.options.intervalMs;
      return typeof interval === 'number' && interval > 0 ? interval : null;
    }
    const fallback =
      task.options.disconnectedIntervalMs !== undefined
        ? task.options.disconnectedIntervalMs
        : task.options.intervalMs;
    return typeof fallback === 'number' && fallback > 0 ? fallback : null;
  }

  function scheduleTask(task: ManagedVisibilityTask, forceReset = false): void {
    const intervalMs = effectiveTaskIntervalMs(task);
    if (intervalMs === null) {
      clearTaskTimer(task, true);
      return;
    }
    // 保留已有同间隔倒计时，避免 SSE 指数退避重连时反复把兜底定时器清零导致饿死。
    if (!forceReset && task.timer !== null && task.currentIntervalMs === intervalMs) {
      return;
    }
    const now = Date.now();
    // 仅在首次进入活跃窗口或单次 tick 完成后重置锚点；SSE 在 connected <-> reconnecting 抖动切换不同间隔时，
    // 沿用同一 windowAnchorAt 计算剩余倒计时，确保绝不会因连接抖动反复重置计时器导致任务饿死。
    if (forceReset || task.windowAnchorAt === null) {
      task.windowAnchorAt = now;
    }
    const delayMs = forceReset ? intervalMs : Math.max(0, intervalMs - Math.max(0, now - task.windowAnchorAt));
    clearTaskTimer(task, false);
    task.currentIntervalMs = intervalMs;
    task.timer = setTimeout(() => {
      task.timer = null;
      task.currentIntervalMs = null;
      if (task.stopped || isHidden()) return;
      if (task.options.enabled && !task.options.enabled()) return;
      if (task.inFlight) {
        scheduleTask(task, true);
        return;
      }
      invokeTaskTick(task);
    }, delayMs);
  }

  function rescheduleAllTasks(): void {
    for (const task of tasks) {
      scheduleTask(task);
    }
  }

  function pauseAllTasks(): void {
    for (const task of tasks) {
      clearTaskTimer(task);
    }
  }

  function dispatchEvent(envelope: RealtimeEventPayload): void {
    for (const sub of subscriptions) {
      if (!sub.types.has(envelope.type)) continue;
      try {
        sub.handler(envelope);
      } catch {
        // 单个订阅方异常不影响总线其他订阅方
      }
    }
  }

  function scheduleReconnect(): void {
    clearReconnectTimer();
    if (!hasActiveDemand() || isHidden()) return;
    reconnectAttempts.value += 1;
    state.value = 'reconnecting';
    rescheduleAllTasks();
    const delayMs = computeReconnectDelayMs(reconnectAttempts.value, baseReconnectMs, maxReconnectMs);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!hasActiveDemand() || isHidden()) return;
      connect();
    }, delayMs);
  }

  function connect(): void {
    clearReconnectTimer();
    if (!hasActiveDemand()) {
      closeSource();
      state.value = 'idle';
      return;
    }
    if (isHidden()) {
      closeSource();
      state.value = 'paused';
      pauseAllTasks();
      return;
    }
    if (source) return;

    const es = makeEventSource(url);
    if (!es) {
      state.value = 'disconnected';
      rescheduleAllTasks();
      return;
    }

    source = es;
    state.value = reconnectAttempts.value > 0 ? 'reconnecting' : 'connecting';

    const listeners: Array<{ type: string; fn: (ev: MessageEvent) => void }> = [];
    for (const eventType of REALTIME_EVENT_TYPES) {
      const fn = (ev: MessageEvent) => {
        if (source !== es) return;
        if (state.value !== 'connected') {
          reconnectAttempts.value = 0;
          state.value = 'connected';
          rescheduleAllTasks();
        }
        const payload = parseEnvelope(eventType, ev.data);
        dispatchEvent(payload);
      };
      es.addEventListener(eventType, fn);
      listeners.push({ type: eventType, fn });
    }

    es.onopen = () => {
      if (source !== es) return;
      priorReconnectAttempts = reconnectAttempts.value;
      lastOpenedAt = Date.now();
      reconnectAttempts.value = 0;
      state.value = 'connected';
      rescheduleAllTasks();
    };

    es.onerror = () => {
      if (source !== es) return;
      const elapsedSinceOpen = lastOpenedAt > 0 ? Date.now() - lastOpenedAt : Number.POSITIVE_INFINITY;
      closeSource();
      if (isHidden()) {
        state.value = 'paused';
        pauseAllTasks();
        return;
      }
      // 建连后极短时间内（< 2s）即断开视为瞬断抖动，恢复退避计数以触发指数退避，避免每秒空转重连风暴。
      if (elapsedSinceOpen < RAPID_FLAP_WINDOW_MS) {
        reconnectAttempts.value = Math.max(reconnectAttempts.value, priorReconnectAttempts);
      }
      scheduleReconnect();
    };

    sourceCleanup = () => {
      es.onopen = null;
      es.onerror = null;
      es.onmessage = null;
      for (const item of listeners) {
        es.removeEventListener(item.type, item.fn);
      }
    };
  }

  function onVisibilityChange(): void {
    if (!hasActiveDemand()) return;
    if (isHidden()) {
      clearReconnectTimer();
      closeSource();
      state.value = 'paused';
      pauseAllTasks();
      return;
    }
    // 回到前台：重置退避立刻重连 SSE，并对全部订阅方/任务执行一次干脆同步。
    reconnectAttempts.value = 0;
    connect();
    for (const handler of visibilityReturnHandlers) {
      try {
        handler();
      } catch {
        // 隔离单个回调异常
      }
    }
    for (const task of tasks) {
      if (task.stopped) continue;
      const syncOnVisible = task.options.syncOnVisible !== false;
      const enabled = task.options.enabled ? task.options.enabled() : true;
      if (syncOnVisible && enabled && !task.inFlight) {
        invokeTaskTick(task);
      } else {
        scheduleTask(task);
      }
    }
  }

  function ensureVisibilityListener(): void {
    if (visibilityListening || !docRef) return;
    docRef.addEventListener('visibilitychange', onVisibilityChange);
    visibilityListening = true;
  }

  function teardownIfIdle(): void {
    if (hasActiveDemand()) return;
    clearReconnectTimer();
    closeSource();
    if (visibilityListening && docRef) {
      docRef.removeEventListener('visibilitychange', onVisibilityChange);
      visibilityListening = false;
    }
    reconnectAttempts.value = 0;
    state.value = 'idle';
  }

  function subscribe(
    types: RealtimeEventType | readonly RealtimeEventType[],
    handler: RealtimeEventHandler,
  ): () => void {
    const typeList = Array.isArray(types) ? types : [types];
    const sub: EventSubscription = {
      types: new Set(typeList),
      handler,
    };
    subscriptions.add(sub);
    ensureVisibilityListener();
    connect();

    return () => {
      subscriptions.delete(sub);
      teardownIfIdle();
    };
  }

  function onVisibilityReturn(handler: VisibilityReturnHandler): () => void {
    visibilityReturnHandlers.add(handler);
    ensureVisibilityListener();
    connect();

    return () => {
      visibilityReturnHandlers.delete(handler);
      teardownIfIdle();
    };
  }

  function registerVisibilityTask(taskOptions: VisibilityTaskOptions): VisibilityTaskHandle {
    const managed: ManagedVisibilityTask = {
      options: taskOptions,
      timer: null,
      currentIntervalMs: null,
      windowAnchorAt: null,
      stopped: false,
      inFlight: false,
    };
    tasks.add(managed);
    ensureVisibilityListener();
    connect();
    scheduleTask(managed);

    return {
      refreshSchedule() {
        if (managed.stopped) return;
        scheduleTask(managed);
      },
      stop() {
        if (managed.stopped) return;
        managed.stopped = true;
        clearTaskTimer(managed, true);
        tasks.delete(managed);
        teardownIfIdle();
      },
    };
  }

  function disconnect(): void {
    clearReconnectTimer();
    closeSource();
    pauseAllTasks();
    reconnectAttempts.value = 0;
    priorReconnectAttempts = 0;
    lastOpenedAt = 0;
    state.value = 'disconnected';
  }

  function getDebugStats(): RealtimeEventBusDebugStats {
    const tasksByName: Record<string, number> = {};
    for (const task of tasks) {
      const key = task.options.name || 'anonymous';
      tasksByName[key] = (tasksByName[key] ?? 0) + 1;
    }
    return {
      subscriptions: subscriptions.size,
      tasks: tasks.size,
      tasksByName,
      state: state.value,
      paused: paused.value,
    };
  }

  return {
    state,
    connected,
    paused,
    reconnectAttempts,
    subscribe,
    onVisibilityReturn,
    registerVisibilityTask,
    disconnect,
    isHidden,
    getDebugStats,
  };
}

export const realtimeEventBus: RealtimeEventBus = createRealtimeEventBus();

if (typeof window !== 'undefined') {
  (
    window as unknown as {
      __gainosRealtimeStats?: () => RealtimeEventBusDebugStats;
    }
  ).__gainosRealtimeStats = () => realtimeEventBus.getDebugStats();
}

export function useRealtimeEvents(): RealtimeEventBus {
  return realtimeEventBus;
}
