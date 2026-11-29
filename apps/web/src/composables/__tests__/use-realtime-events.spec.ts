import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRealtimeEventBus,
  type DocumentVisibilityLike,
  type EventSourceLike,
} from '../use-realtime-events';

class FakeEventSource implements EventSourceLike {
  onopen: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  closed = false;
  readonly listeners = new Map<string, Set<(ev: MessageEvent) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (ev: MessageEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (ev: MessageEvent) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  emitOpen(): void {
    this.onopen?.(new Event('open'));
  }

  emitError(): void {
    this.onerror?.(new Event('error'));
  }

  emitNamed(type: string, data: Record<string, unknown>): void {
    const payload = JSON.stringify({
      id: 'evt-1',
      type,
      occurredAt: '2026-11-29T06:00:00.000Z',
      data,
    });
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: payload } as MessageEvent);
    }
  }
}

class FakeVisibilityDoc implements DocumentVisibilityLike {
  visibilityState: DocumentVisibilityState = 'visible';
  readonly listeners = new Set<() => void>();

  addEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.delete(listener);
  }

  setState(next: DocumentVisibilityState): void {
    this.visibilityState = next;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

describe('useRealtimeEvents / createRealtimeEventBus（Wave 3 I4）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('多个订阅方共享单条 SSE 连接，按事件类型分发，全部退订后自动关闭连接', () => {
    const created: FakeEventSource[] = [];
    const doc = new FakeVisibilityDoc();
    const bus = createRealtimeEventBus({
      documentRef: doc,
      eventSourceFactory: (url) => {
        const es = new FakeEventSource(url);
        created.push(es);
        return es;
      },
    });

    const onNotif = vi.fn();
    const onDiscovery = vi.fn();

    const unsub1 = bus.subscribe('notification.created', onNotif);
    const unsub2 = bus.subscribe('discovery.progress', onDiscovery);

    expect(created).toHaveLength(1);
    expect(created[0]!.url).toBe('/api/v1/events/stream');

    created[0]!.emitOpen();
    expect(bus.connected.value).toBe(true);

    created[0]!.emitNamed('notification.created', { refId: 'n1' });
    created[0]!.emitNamed('discovery.progress', { runId: 'r1', status: 'RUNNING' });

    expect(onNotif).toHaveBeenCalledTimes(1);
    expect(onNotif.mock.calls[0]![0].data).toEqual({ refId: 'n1' });
    expect(onDiscovery).toHaveBeenCalledTimes(1);
    expect(onDiscovery.mock.calls[0]![0].data).toEqual({ runId: 'r1', status: 'RUNNING' });

    unsub1();
    expect(created[0]!.closed).toBe(false);
    unsub2();
    expect(created[0]!.closed).toBe(true);
    expect(bus.state.value).toBe('idle');
    expect(doc.listeners.size).toBe(0);
  });

  it('Page Visibility API：标签切入后台立即断开 SSE 并暂停兜底轮询，切回前台立刻重连并触发一次干脆同步', () => {
    const created: FakeEventSource[] = [];
    const doc = new FakeVisibilityDoc();
    const bus = createRealtimeEventBus({
      documentRef: doc,
      eventSourceFactory: (url) => {
        const es = new FakeEventSource(url);
        created.push(es);
        return es;
      },
    });

    const onReturn = vi.fn();
    const tick = vi.fn();
    const unsub = bus.onVisibilityReturn(onReturn);
    const task = bus.registerVisibilityTask({
      intervalMs: 10_000,
      disconnectedIntervalMs: 5_000,
      tick,
    });

    created[0]!.emitOpen();
    expect(bus.connected.value).toBe(true);

    // 切入后台：立即关闭 SSE，暂停全部兜底定时器
    doc.setState('hidden');
    expect(created[0]!.closed).toBe(true);
    expect(bus.paused.value).toBe(true);

    // 后台停留 2 分钟：期间零重连、零轮询
    vi.advanceTimersByTime(120_000);
    expect(created).toHaveLength(1);
    expect(tick).not.toHaveBeenCalled();

    // 切回前台：立即新建 SSE 连接 + 触发一次干脆同步
    doc.setState('visible');
    expect(created).toHaveLength(2);
    expect(onReturn).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledTimes(1);

    task.stop();
    unsub();
  });

  it('断连指数退避重连：1s -> 2s -> 4s，且仅在断连期间激活慢速兜底轮询，连接恢复后停止兜底轮询', () => {
    const created: FakeEventSource[] = [];
    const doc = new FakeVisibilityDoc();
    const bus = createRealtimeEventBus({
      documentRef: doc,
      baseReconnectMs: 1_000,
      maxReconnectMs: 8_000,
      eventSourceFactory: (url) => {
        const es = new FakeEventSource(url);
        created.push(es);
        return es;
      },
    });

    const fallbackTick = vi.fn();
    const task = bus.registerVisibilityTask({
      intervalMs: null, // SSE 正常连接期间不轮询
      disconnectedIntervalMs: 15_000,
      tick: fallbackTick,
    });

    // SSE 首次连上：停留 60s 零兜底轮询
    created[0]!.emitOpen();
    vi.advanceTimersByTime(60_000);
    expect(fallbackTick).not.toHaveBeenCalled();

    // 第 1 次断连：1s 后重连
    created[0]!.emitError();
    expect(bus.state.value).toBe('reconnecting');
    vi.advanceTimersByTime(999);
    expect(created).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(created).toHaveLength(2);

    // 第 2 次断连：2s 后重连
    created[1]!.emitError();
    vi.advanceTimersByTime(1_999);
    expect(created).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(created).toHaveLength(3);

    // 断连持续 15s：低频兜底触发 1 次
    created[2]!.emitError(); // 第 3 次断连：4s 后重连
    vi.advanceTimersByTime(4_000);
    expect(created).toHaveLength(4);
    vi.advanceTimersByTime(11_000);
    expect(fallbackTick).toHaveBeenCalledTimes(1);

    // 恢复连接后：重置退避计数并停止兜底轮询
    created[3]!.emitOpen();
    expect(bus.reconnectAttempts.value).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(fallbackTick).toHaveBeenCalledTimes(1);

    task.stop();
  });

  it('SSE 瞬断抖动（建连后立即断开）下仍按指数退避且绝不饿死可见性轮询任务', () => {
    const created: FakeEventSource[] = [];
    const doc = new FakeVisibilityDoc();
    const bus = createRealtimeEventBus({
      documentRef: doc,
      baseReconnectMs: 1_000,
      maxReconnectMs: 8_000,
      eventSourceFactory: (url) => {
        const es = new FakeEventSource(url);
        created.push(es);
        return es;
      },
    });

    const tick = vi.fn();
    const task = bus.registerVisibilityTask({
      intervalMs: 5_000,
      disconnectedIntervalMs: 3_000,
      tick,
    });

    // 模拟代理/mock 流：open 后 5ms 立即 EOF error
    created[0]!.emitOpen();
    vi.advanceTimersByTime(5);
    created[0]!.emitError();
    expect(bus.reconnectAttempts.value).toBe(1);

    // 1s 后重连再次瞬断：退避应递增到 2（2s），而非被 onopen 归零后死循环 1s
    vi.advanceTimersByTime(1_000);
    expect(created).toHaveLength(2);
    created[1]!.emitOpen();
    vi.advanceTimersByTime(5);
    created[1]!.emitError();
    expect(bus.reconnectAttempts.value).toBe(2);

    // 累计推进至 3s 处：尽管期间在 5s / 3s 间隔间多次切换，任务仍按 windowAnchorAt 准时触发，绝不饿死
    vi.advanceTimersByTime(1_990);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(bus.getDebugStats().tasks).toBe(1);

    task.stop();
    expect(bus.getDebugStats().tasks).toBe(0);
  });
});
