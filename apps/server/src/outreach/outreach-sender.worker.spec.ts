import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/configuration.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type { OutreachBatchLock } from './outreach-batch-lock.js';
import type { ClaimedSendJob } from './outreach-send-jobs.service.js';
import { OutreachSenderWorker } from './outreach-sender.worker.js';

const WS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BATCH = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-11-11T09:00:00Z');

function job(id: string, draftId: string, attempts = 1, batchId = BATCH, workspaceId = WS): ClaimedSendJob {
  return { id, workspaceId, batchId, draftId, attempts, claimToken: `claim-${id}` };
}

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    OUTREACH_SENDER_ENABLED: true,
    OUTREACH_SEND_ENABLED: true,
    CAMPAIGN_EXECUTION_SHADOW: false,
    OUTREACH_SENDER_INTERVAL_MS: 15_000,
    OUTREACH_SENDER_CLAIM_LIMIT: 20,
    OUTREACH_SENDER_CONCURRENCY: 20,
    OUTREACH_MAILBOX_TIMEOUT_MS: 15_000,
    OUTREACH_IMAP_BACKOFF_BASE_MS: 30_000,
    OUTREACH_IMAP_BACKOFF_MAX_MS: 3_600_000,
    OUTREACH_SEND_JOB_MAX_ATTEMPTS: 3,
    OUTREACH_SEND_JOB_RETRY_BACKOFF_SECONDS: '30,120,600',
    OUTREACH_SEND_JOB_DEFER_SECONDS: 1800,
    ...overrides,
  } as AppConfig;
}

function build(options: {
  claimed: ClaimedSendJob[];
  drafts: Array<{ id: string; status: string }>;
  results?: Array<{ draftId: string; status: string; error: string }>;
  sendError?: { response: { error: { code: string } } };
  sendBatchImpl?: (tenant: unknown, batchId: string, signal: AbortSignal) => Promise<unknown>;
  locked?: boolean;
  configOverrides?: Partial<AppConfig>;
}) {
  const jobs = {
    claim: vi.fn(async () => options.claimed),
    markDone: vi.fn(async (_workspaceId: string, claims: ClaimedSendJob[]) => claims.length),
    markFailed: vi.fn(async (_workspaceId: string, claims: ClaimedSendJob[]) => claims.length),
    markCancelled: vi.fn(async (_workspaceId: string, claims: ClaimedSendJob[]) => claims.length),
    reschedule: vi.fn(async (_workspaceId: string, claims: ClaimedSendJob[]) => claims.length),
  };
  const lock: OutreachBatchLock & { withLock: ReturnType<typeof vi.fn> } = {
    withLock: vi.fn(async (_batchId: string, fn: () => Promise<unknown>) => {
      if (options.locked) return { acquired: false };
      return { acquired: true, result: await fn() };
    }),
  } as never;
  const sends = {
    sendBatch: vi.fn(async (
      tenant: unknown, batchId: string, _claims: readonly ClaimedSendJob[], signal: AbortSignal,
    ) => {
      if (options.sendBatchImpl) return options.sendBatchImpl(tenant, batchId, signal);
      if (options.sendError) throw options.sendError;
      return { batchId, status: 'QUEUED', sent: 0, failed: 0, skipped: 0, deferred: 0, shadowed: 0, results: options.results ?? [] };
    }),
  };
  const prisma: Record<string, unknown> = {
    outreachDraft: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        options.drafts.filter((draft) => where.id.in.includes(draft.id)),
      ),
    },
  };
  prisma.withWorkspace = vi.fn(async (_wid: string, fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
  const worker = new OutreachSenderWorker(
    prisma as unknown as PrismaService,
    jobs as never,
    sends as never,
    lock,
    config(options.configOverrides),
  );
  return { worker, jobs, lock, sends };
}

describe('OutreachSenderWorker（P4-04 + Wave 3 I3 并发池/超时/退避）', () => {
  it('按批次分组 + 租约锁：SENT/SKIPPED job 完成，顺延草稿重排到下一窗口', async () => {
    const { worker, jobs, lock, sends } = build({
      claimed: [job('j1', 'd1'), job('j2', 'd2')],
      drafts: [
        { id: 'd1', status: 'SENT' },
        { id: 'd2', status: 'APPROVED' },
      ],
    });

    const summary = await worker.runOnce(NOW);

    expect(lock.withLock).toHaveBeenCalledTimes(1);
    expect(sends.sendBatch).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WS }), BATCH, [job('j1', 'd1'), job('j2', 'd2')], expect.any(AbortSignal),
    );
    expect(summary).toMatchObject({ claimed: 2, done: 1, deferred: 1 });
    expect(jobs.markDone).toHaveBeenCalledWith(WS, [job('j1', 'd1')]);
    expect(jobs.reschedule).toHaveBeenCalledWith(
      WS,
      [job('j2', 'd2')],
      new Date(NOW.getTime() + 1800_000),
      'DEFERRED',
    );
  });

  it('交接失败的草稿停在核对或重新审批，不按领取次数自动重发', async () => {
    const { worker, jobs } = build({
      claimed: [job('j1', 'd1', 1), job('j2', 'd2', 3)],
      drafts: [
        { id: 'd1', status: 'FAILED' },
        { id: 'd2', status: 'FAILED' },
      ],
      results: [
        { draftId: 'd1', status: 'FAILED', error: 'OUTREACH_HANDOFF_UNCONFIRMED' },
        { draftId: 'd2', status: 'FAILED', error: 'OUTREACH_REAPPROVAL_REQUIRED' },
      ],
    });

    expect(await worker.runOnce(NOW)).toMatchObject({ retried: 0, failed: 2 });
    expect(jobs.reschedule).not.toHaveBeenCalled();
  });

  it('门拒绝（授权过期）：attempts 未满重试，attempts 已满失败', async () => {
    const { worker, jobs } = build({
      claimed: [job('j1', 'd1', 2)],
      drafts: [],
      sendError: { response: { error: { code: 'CAMPAIGN_AUTHORIZATION_EXPIRED' } } },
    });

    const summary = await worker.runOnce(NOW);
    expect(summary.retried).toBe(1);
    expect(jobs.reschedule).toHaveBeenCalledWith(
      WS,
      [job('j1', 'd1', 2)],
      new Date(NOW.getTime() + 120_000),
      'CAMPAIGN_AUTHORIZATION_EXPIRED',
    );
  });

  it('发信交接后作业已停住时，回执异常不会被统计为重新入队', async () => {
    const { worker, jobs } = build({
      claimed: [job('j1', 'd1')],
      drafts: [],
      sendError: { response: { error: { code: 'OUTREACH_SEND_FAILED' } } },
    });
    jobs.reschedule.mockResolvedValueOnce(0);
    expect(await worker.runOnce(NOW)).toMatchObject({ claimed: 1, retried: 0 });
  });

  it('批次不存在：job 置 CANCELLED，不再重试', async () => {
    const { worker, jobs } = build({
      claimed: [job('j1', 'd1')],
      drafts: [],
      sendError: { response: { error: { code: 'OUTREACH_BATCH_NOT_FOUND' } } },
    });
    const summary = await worker.runOnce(NOW);
    expect(summary.cancelled).toBe(1);
    expect(jobs.markCancelled).toHaveBeenCalledWith(WS, [job('j1', 'd1')]);
    expect(jobs.reschedule).not.toHaveBeenCalled();
  });

  it('锁被占用：整组推迟 60s（BATCH_LOCK_BUSY），不调用发送', async () => {
    const { worker, jobs, sends } = build({
      claimed: [job('j1', 'd1')],
      drafts: [],
      locked: true,
    });
    const summary = await worker.runOnce(NOW);
    expect(summary.locked).toBe(1);
    expect(sends.sendBatch).not.toHaveBeenCalled();
    expect(jobs.reschedule).toHaveBeenCalledWith(
      WS,
      [job('j1', 'd1')],
      new Date(NOW.getTime() + 60_000),
      'BATCH_LOCK_BUSY',
    );
  });

  it('启动守卫：SENDER_ENABLED 打开但发送开关关闭或影子开启时不启动定时器', () => {
    const disabledSend = build({
      claimed: [],
      drafts: [],
      configOverrides: { OUTREACH_SEND_ENABLED: false },
    }).worker;
    disabledSend.onModuleInit();
    expect((disabledSend as unknown as { timer: unknown }).timer).toBeNull();

    const shadow = build({
      claimed: [],
      drafts: [],
      configOverrides: { CAMPAIGN_EXECUTION_SHADOW: true },
    }).worker;
    shadow.onModuleInit();
    expect((shadow as unknown as { timer: unknown }).timer).toBeNull();

    const enabled = build({ claimed: [], drafts: [] }).worker;
    enabled.onModuleInit();
    expect((enabled as unknown as { timer: unknown }).timer).not.toBeNull();
    enabled.onModuleDestroy();
  });

  it('有界并发池：OUTREACH_SENDER_CONCURRENCY=4 时并行处理 10 个租户批次且并发不超限', async () => {
    const claimed = Array.from({ length: 10 }, (_, idx) =>
      job(`j-${idx}`, `d-${idx}`, 1, `11111111-1111-4111-8111-${String(idx + 1).padStart(12, '0')}`),
    );
    const drafts = claimed.map((c) => ({ id: c.draftId, status: 'SENT' }));

    let inFlight = 0;
    let maxInFlight = 0;
    const { worker } = build({
      claimed,
      drafts,
      configOverrides: { OUTREACH_SENDER_CONCURRENCY: 4 },
      sendBatchImpl: async (_tenant, batchId) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return { batchId, status: 'SENT', sent: 1, failed: 0, skipped: 0, deferred: 0, shadowed: 0, results: [] };
      },
    });

    const summary = await worker.runOnce(NOW);
    expect(summary).toMatchObject({ claimed: 10, done: 10, retried: 0, failed: 0 });
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  it('单批硬超时隔离 + 指数退避：1 个挂死 SMTP 批次触发 OUTREACH_MAILBOX_TIMEOUT 并进入退避，不拖垮其他租户批次', async () => {
    const slowBatch = '22222222-2222-4222-8222-000000000001';
    const fastBatch = '22222222-2222-4222-8222-000000000002';

    const { worker, jobs, sends } = build({
      claimed: [
        job('j-slow', 'd-slow', 1, slowBatch),
        job('j-fast', 'd-fast', 1, fastBatch),
      ],
      drafts: [{ id: 'd-fast', status: 'SENT' }],
      configOverrides: {
        OUTREACH_SENDER_CONCURRENCY: 2,
        OUTREACH_MAILBOX_TIMEOUT_MS: 40,
        OUTREACH_IMAP_BACKOFF_BASE_MS: 30_000,
      },
      sendBatchImpl: async (_tenant, batchId, signal) => {
        if (batchId === slowBatch) {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return { batchId, status: 'SENT', sent: 1, failed: 0, skipped: 0, deferred: 0, shadowed: 0, results: [] };
      },
    });

    const startedAt = Date.now();
    const s1 = await worker.runOnce(NOW);
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeLessThan(500);
    expect(s1).toMatchObject({ claimed: 2, done: 1, retried: 1, failed: 0 });
    expect(jobs.markDone).toHaveBeenCalledWith(WS, [job('j-fast', 'd-fast', 1, fastBatch)]);
    expect(jobs.reschedule).toHaveBeenCalledWith(
      WS,
      [job('j-slow', 'd-slow', 1, slowBatch)],
      new Date(NOW.getTime() + 30_000),
      'OUTREACH_MAILBOX_TIMEOUT',
    );
    expect(worker.getBatchBackoffState(slowBatch)?.consecutiveFailures).toBe(1);

    // 10s 后仍在冷却期内：slowBatch 直接被退避短路，不再调用 sends.sendBatch
    sends.sendBatch.mockClear();
    jobs.reschedule.mockClear();
    const s2 = await worker.runOnce(new Date(NOW.getTime() + 10_000));
    expect(s2).toMatchObject({ claimed: 2, done: 1, retried: 1 });
    expect(sends.sendBatch).toHaveBeenCalledTimes(1);
    expect(sends.sendBatch).toHaveBeenCalledWith(
      expect.anything(), fastBatch, [job('j-fast', 'd-fast', 1, fastBatch)], expect.any(AbortSignal),
    );
    expect(jobs.reschedule).toHaveBeenCalledWith(
      WS,
      [job('j-slow', 'd-slow', 1, slowBatch)],
      new Date(NOW.getTime() + 30_000),
      'OUTREACH_MAILBOX_BACKOFF',
    );
  });
});
