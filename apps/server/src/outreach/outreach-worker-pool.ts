/**
 * Wave 3 I3：外联高并发弹性 Worker 公共原语
 * - 有界并发池（默认 20，安全夹取 1..50）
 * - 单信箱 / 单连接硬超时（默认 15s）+ AbortController 清理钩子
 * - 单信箱 / 批次指数退避追踪（防止单个慢/故障海外信箱拖垮其余租户）
 */

export const DEFAULT_OUTREACH_CONCURRENCY = 20;
export const MIN_OUTREACH_CONCURRENCY = 1;
export const MAX_OUTREACH_CONCURRENCY = 50;

export const DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS = 15_000;
export const MIN_RUNTIME_TIMEOUT_MS = 10;
export const MAX_RUNTIME_TIMEOUT_MS = 120_000;

export const DEFAULT_OUTREACH_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_OUTREACH_BACKOFF_MAX_MS = 3_600_000;

export function clampConcurrency(
  raw: number | undefined,
  fallback = DEFAULT_OUTREACH_CONCURRENCY,
  min = MIN_OUTREACH_CONCURRENCY,
  max = MAX_OUTREACH_CONCURRENCY,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

export function resolveRuntimeTimeoutMs(
  raw: number | undefined,
  fallback = DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS,
  min = MIN_RUNTIME_TIMEOUT_MS,
  max = MAX_RUNTIME_TIMEOUT_MS,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

/**
 * 指数退避计算：第 1 次失败 = baseMs，第 2 次 = 2*baseMs，第 3 次 = 4*baseMs，封顶 maxMs。
 */
export function computeExponentialBackoffMs(
  consecutiveFailures: number,
  baseMs = DEFAULT_OUTREACH_BACKOFF_BASE_MS,
  maxMs = DEFAULT_OUTREACH_BACKOFF_MAX_MS,
): number {
  const safeBase = Math.max(100, Math.trunc(baseMs));
  const safeMax = Math.max(safeBase, Math.trunc(maxMs));
  const attempt = Math.max(1, Math.trunc(consecutiveFailures));
  const exponent = Math.min(attempt - 1, 20);
  const raw = safeBase * 2 ** exponent;
  return Math.min(safeMax, raw);
}

export class OutreachOperationTimeoutError extends Error {
  readonly code = 'OUTREACH_MAILBOX_TIMEOUT';
  readonly timeoutMs: number;

  constructor(timeoutMs: number, label = 'outreach operation') {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'OutreachOperationTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * 带 AbortController 与强制清理钩子的硬超时执行器：
 * - 超时后立即触发 signal.abort() 并调用 onTimeoutCleanup()（例如销毁挂死 TCP/IMAP socket）；
 * - 若底层 Promise 在超时后才延迟 settle，安全吞掉迟到结果避免 UnhandledPromiseRejection；
 * - 正常完成或提前抛错时立刻 clearTimeout，杜绝定时器泄漏。
 */
export async function runWithHardTimeout<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  options: { label?: string; onTimeoutCleanup?: () => void | Promise<void> } = {},
): Promise<T> {
  const effectiveTimeoutMs = resolveRuntimeTimeoutMs(timeoutMs);
  const controller = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  let settled = false;

  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new OutreachOperationTimeoutError(effectiveTimeoutMs, options.label);
      controller.abort(err);
      if (options.onTimeoutCleanup) {
        void Promise.resolve()
          .then(() => options.onTimeoutCleanup?.())
          .catch(() => undefined);
      }
      reject(err);
    }, effectiveTimeoutMs);
    timer.unref?.();

    Promise.resolve()
      .then(() => fn(controller.signal))
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          reject(err);
        },
      );
  });
}

/**
 * 有界并发执行池：最多同时运行 clampConcurrency(concurrency) 个协程，
 * 按输入顺序返回结果；每个元素由调用方决定错误处理策略。
 */
export async function runBoundedPool<TItem, TResult>(
  items: readonly TItem[],
  concurrency: number,
  worker: (item: TItem, index: number) => Promise<TResult>,
): Promise<TResult[]> {
  if (items.length === 0) return [];
  const limit = Math.min(clampConcurrency(concurrency), items.length);
  const results = new Array<TResult>(items.length);
  let cursor = 0;

  const runner = async (): Promise<void> => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

export interface BackoffEntry {
  consecutiveFailures: number;
  backoffUntilMs: number;
  lastError: string;
}

/**
 * 内存级单信箱/批次指数退避追踪器（与 DB imap_backoff_until 双重协同）：
 * 既可作为跨实例 DB 退避的快速本地短路，也可在单测/兼容无 DB 退避列时保证隔离。
 */
export class MailboxBackoffTracker {
  private readonly entries = new Map<string, BackoffEntry>();

  isInBackoff(key: string, nowMs: number): boolean {
    const entry = this.entries.get(key);
    return entry !== undefined && entry.backoffUntilMs > nowMs;
  }

  get(key: string): BackoffEntry | undefined {
    return this.entries.get(key);
  }

  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  recordFailure(
    key: string,
    nowMs: number,
    error: string,
    options: {
      previousFailures?: number;
      baseMs?: number;
      maxMs?: number;
    } = {},
  ): { consecutiveFailures: number; backoffMs: number; backoffUntil: Date } {
    const existing = this.entries.get(key);
    const prev = Math.max(existing?.consecutiveFailures ?? 0, options.previousFailures ?? 0);
    const consecutiveFailures = prev + 1;
    const backoffMs = computeExponentialBackoffMs(
      consecutiveFailures,
      options.baseMs ?? DEFAULT_OUTREACH_BACKOFF_BASE_MS,
      options.maxMs ?? DEFAULT_OUTREACH_BACKOFF_MAX_MS,
    );
    const backoffUntilMs = nowMs + backoffMs;
    this.entries.set(key, {
      consecutiveFailures,
      backoffUntilMs,
      lastError: error.slice(0, 500),
    });
    return {
      consecutiveFailures,
      backoffMs,
      backoffUntil: new Date(backoffUntilMs),
    };
  }

  clear(): void {
    this.entries.clear();
  }
}
