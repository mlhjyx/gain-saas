import { describe, expect, it, vi } from 'vitest';
import {
  MailboxBackoffTracker,
  OutreachOperationTimeoutError,
  clampConcurrency,
  computeExponentialBackoffMs,
  resolveRuntimeTimeoutMs,
  runBoundedPool,
  runWithHardTimeout,
} from './outreach-worker-pool.js';

describe('outreach-worker-pool（Wave 3 I3 并发池 / 硬超时 / 指数退避）', () => {
  it('clampConcurrency 与 resolveRuntimeTimeoutMs 安全夹取边界值', () => {
    expect(clampConcurrency(undefined)).toBe(20);
    expect(clampConcurrency(Number.NaN)).toBe(20);
    expect(clampConcurrency(0)).toBe(1);
    expect(clampConcurrency(-5)).toBe(1);
    expect(clampConcurrency(25)).toBe(25);
    expect(clampConcurrency(999)).toBe(50);

    expect(resolveRuntimeTimeoutMs(undefined)).toBe(15_000);
    expect(resolveRuntimeTimeoutMs(5)).toBe(10);
    expect(resolveRuntimeTimeoutMs(15_000)).toBe(15_000);
    expect(resolveRuntimeTimeoutMs(999_999)).toBe(120_000);
  });

  it('runBoundedPool 严格将同时在飞任务数限制在 concurrency 以内并保持结果顺序', async () => {
    const items = Array.from({ length: 18 }, (_, i) => i);
    let inFlight = 0;
    let maxInFlight = 0;

    const results = await runBoundedPool(items, 5, async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 8 + (item % 4) * 3));
      inFlight -= 1;
      return item * 10;
    });

    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(maxInFlight).toBeGreaterThanOrEqual(3);
    expect(results).toEqual(items.map((n) => n * 10));
  });

  it('runWithHardTimeout 超时立即中止 AbortSignal、执行清理钩子并抛出 OUTREACH_MAILBOX_TIMEOUT', async () => {
    let aborted = false;
    const cleanup = vi.fn();

    const startedAt = Date.now();
    const err = await runWithHardTimeout(
      35,
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
          setTimeout(() => resolve('too-late'), 500);
        }),
      { label: 'slow-exchange', onTimeoutCleanup: cleanup },
    ).catch((e: unknown) => e);
    const elapsed = Date.now() - startedAt;

    expect(err).toBeInstanceOf(OutreachOperationTimeoutError);
    expect((err as OutreachOperationTimeoutError).code).toBe('OUTREACH_MAILBOX_TIMEOUT');
    expect(aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeLessThan(250);
  });

  it('computeExponentialBackoffMs 与 MailboxBackoffTracker 指数退避并在成功后重置', () => {
    expect(computeExponentialBackoffMs(1, 30_000, 3_600_000)).toBe(30_000);
    expect(computeExponentialBackoffMs(2, 30_000, 3_600_000)).toBe(60_000);
    expect(computeExponentialBackoffMs(3, 30_000, 3_600_000)).toBe(120_000);
    expect(computeExponentialBackoffMs(10, 30_000, 3_600_000)).toBe(3_600_000);

    const tracker = new MailboxBackoffTracker();
    const t0 = Date.parse('2026-11-29T06:00:00Z');
    const first = tracker.recordFailure('mb-1', t0, 'timeout', { baseMs: 10_000, maxMs: 60_000 });
    expect(first.consecutiveFailures).toBe(1);
    expect(first.backoffMs).toBe(10_000);
    expect(tracker.isInBackoff('mb-1', t0 + 9_999)).toBe(true);
    expect(tracker.isInBackoff('mb-1', t0 + 10_000)).toBe(false);

    const second = tracker.recordFailure('mb-1', t0 + 10_000, 'timeout', { baseMs: 10_000, maxMs: 60_000 });
    expect(second.consecutiveFailures).toBe(2);
    expect(second.backoffMs).toBe(20_000);

    tracker.recordSuccess('mb-1');
    expect(tracker.isInBackoff('mb-1', t0 + 15_000)).toBe(false);
    expect(tracker.get('mb-1')).toBeUndefined();
  });
});
