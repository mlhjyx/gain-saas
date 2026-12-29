import { hasClassifiedMailboxes, mailboxOwnershipEnabled } from './mailbox-ownership.js';
import { recoveryConfigured } from '../shared/recovery-hold.js';
import { observeJob } from '../shared/job-observation.js';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  OUTREACH_BATCH_LOCK,
  type OutreachBatchLock,
} from './outreach-batch-lock.js';
import { FollowupServicePrincipals, type FollowupServiceActor } from '../followup/service-principals.service.js';
import {
  failDeniedClaim,
  OutreachSendJobsService,
  type ClaimedSendJob,
} from './outreach-send-jobs.service.js';
import { OutreachSendService, type OutreachSendSummary } from './outreach-send.service.js';
import {
  DEFAULT_OUTREACH_BACKOFF_BASE_MS,
  DEFAULT_OUTREACH_BACKOFF_MAX_MS,
  DEFAULT_OUTREACH_CONCURRENCY,
  DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS,
  MailboxBackoffTracker,
  OutreachOperationTimeoutError,
  clampConcurrency,
  resolveRuntimeTimeoutMs,
  runBoundedPool,
  runWithHardTimeout,
} from './outreach-worker-pool.js';

export interface SenderRunSummary {
  claimed: number;
  done: number;
  retried: number;
  failed: number;
  deferred: number;
  cancelled: number;
  locked: number;
}

function noop(): SenderRunSummary {
  return { claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0, cancelled: 0, locked: 0 };
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (error instanceof OutreachOperationTimeoutError) {
    return error.code;
  }
  const code = (error as { response?: { error?: { code?: unknown } } })?.response?.error?.code;
  return typeof code === 'string' ? code : fallback;
}

/**
 * 发送 job worker（P4-04 + Wave 3 I3）：
 * - 通过 PostgreSQL `FOR UPDATE SKIP LOCKED` 认领到期发送 job（`app_claim_outreach_send_jobs`）；
 * - 按批次分组后通过有界并发池（默认 20，OUTREACH_SENDER_CONCURRENCY 可配）并行推进；
 * - 批次级互斥改用 PgBouncer 事务池安全的 FOR UPDATE SKIP LOCKED 租约（零会话 advisory lock）；
 * - 单批受 15s 硬超时保护（OUTREACH_MAILBOX_TIMEOUT_MS），重复超时/传输失败触发指数退避隔离，
 *   防止单个慢/故障海外 SMTP 拖垮其余租户。
 * - 双开关守卫：只有 OUTREACH_SENDER_ENABLED 且 OUTREACH_SEND_ENABLED 且影子关闭时才启动。
 */
@Injectable()
export class OutreachSenderWorker implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly retryBackoff: number[];
  private readonly deferSeconds: number;
  private readonly maxAttempts: number;
  private readonly batchBackoff = new MailboxBackoffTracker();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: OutreachSendJobsService,
    private readonly sends: OutreachSendService,
    @Inject(OUTREACH_BATCH_LOCK) private readonly lock: OutreachBatchLock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly principals: FollowupServicePrincipals,
  ) {
    this.retryBackoff = config.OUTREACH_SEND_JOB_RETRY_BACKOFF_SECONDS.split(',')
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isInteger(value) && value > 0);
    this.deferSeconds = config.OUTREACH_SEND_JOB_DEFER_SECONDS;
    this.maxAttempts = config.OUTREACH_SEND_JOB_MAX_ATTEMPTS;
  }

  onModuleInit(): void {
    if (recoveryConfigured()) return;
    if (!this.config.OUTREACH_SENDER_ENABLED) return;
    if (!this.config.OUTREACH_SEND_ENABLED || this.config.CAMPAIGN_EXECUTION_SHADOW) {
      // job 队列只在真实发送模式下轮询；影子/关闭状态由人工触发 send 端点做演练。
      return;
    }
    const tick = observeJob('sender', () => this.runOnce());
    this.timer = setInterval(() => {
      if (!this.running) void tick();
    }, this.config.OUTREACH_SENDER_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 测试或观测用：读取指定批次的指数退避状态。 */
  getBatchBackoffState(batchId: string) {
    return this.batchBackoff.get(batchId);
  }

  private concurrency(): number {
    return clampConcurrency(this.config.OUTREACH_SENDER_CONCURRENCY, DEFAULT_OUTREACH_CONCURRENCY);
  }

  private batchTimeoutMs(): number {
    return resolveRuntimeTimeoutMs(
      this.config.OUTREACH_MAILBOX_TIMEOUT_MS,
      DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS,
    );
  }

  private backoffBaseMs(): number {
    const raw = this.config.OUTREACH_IMAP_BACKOFF_BASE_MS;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 100
      ? Math.trunc(raw)
      : DEFAULT_OUTREACH_BACKOFF_BASE_MS;
  }

  private backoffMaxMs(): number {
    const raw = this.config.OUTREACH_IMAP_BACKOFF_MAX_MS;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= this.backoffBaseMs()
      ? Math.trunc(raw)
      : DEFAULT_OUTREACH_BACKOFF_MAX_MS;
  }

  async runOnce(now: Date = new Date()): Promise<SenderRunSummary> {
    const summary = noop();
    if (this.running) return summary;
    this.running = true;
    try {
      const claimTtlSeconds = Math.max(30, this.config.OUTREACH_SEND_LOCK_TTL_SECONDS ?? 300);
      await this.jobs
        .recoverStaleClaims(now, claimTtlSeconds, this.config.OUTREACH_SENDER_CLAIM_LIMIT)
        .catch(() => undefined);
      await this.reconcilePendingManualReplies().catch(() => undefined);
      const claimed = await this.jobs.claim(this.config.OUTREACH_SENDER_CLAIM_LIMIT, now);
      summary.claimed = claimed.length;
      const byBatch = new Map<string, ClaimedSendJob[]>();
      for (const job of claimed) {
        const list = byBatch.get(job.batchId) ?? [];
        list.push(job);
        byBatch.set(job.batchId, list);
      }

      const entries = [...byBatch.entries()];
      await runBoundedPool(entries, this.concurrency(), async ([batchId, batchJobs]) => {
        // A rollback must never route an already classified workspace to a
        // legacy sender. Preserve its claim for later, without spending a retry.
        const workspaceId = batchJobs[0]!.workspaceId;
        if (!mailboxOwnershipEnabled(this.config) && await this.prisma.withWorkspace(
          workspaceId, tx => hasClassifiedMailboxes(tx, workspaceId),
        )) {
          summary.deferred += await this.jobs.pauseClaimed(
            workspaceId, batchId, batchJobs, now, 'OUTREACH_MAILBOX_OWNERSHIP_REQUIRED',
          );
          return;
        }
        await this.processBatch(batchId, batchJobs, now, summary);
      });

      return summary;
    } finally {
      this.running = false;
    }
  }

  private async reconcilePendingManualReplies(): Promise<void> {
    const candidates = await this.jobs.listUnreconciledManualReplyBatches(
      this.config.OUTREACH_SENDER_CLAIM_LIMIT,
    );
    if (candidates.length === 0) return;
    await runBoundedPool(candidates, this.concurrency(), async ({ workspaceId, batchId }) => {
      const actor = await this.principals.resolve(workspaceId, 'outreach_send');
      if (!actor) return;
      const tenant = {
        workspaceId,
        userId: actor.principalId,
        role: 'member' as const,
        senderActor: actor,
      };
      await this.lock.withLock(
        batchId,
        async () => {
          await this.sends.reconcileManualReplyReceipt(tenant, batchId).catch(() => undefined);
        },
        { purpose: 'MANUAL_REPLY' },
      );
    });
  }

  private async processBatch(
    batchId: string,
    jobs: ClaimedSendJob[],
    now: Date,
    summary: SenderRunSummary,
  ): Promise<void> {
    const workspaceId = jobs[0]!.workspaceId;
    const purpose = jobs[0]!.purpose ?? 'ORDINARY';
    const nowMs = now.getTime();

    // 若该批次因连续超时/SMTP 故障处于退避冷却期，直接重排到冷却结束，不占用并发槽与连接池。
    if (this.batchBackoff.isInBackoff(batchId, nowMs)) {
      const entry = this.batchBackoff.get(batchId)!;
      summary.retried += await this.jobs.reschedule(
        workspaceId,
        jobs,
        new Date(entry.backoffUntilMs),
        'OUTREACH_MAILBOX_BACKOFF',
      );
      return;
    }

    const actor = await this.principals.resolve(workspaceId, 'outreach_send');
    if (!actor) {
      summary.deferred += await this.jobs.pauseClaimed(
        workspaceId, batchId, jobs, now, 'FOLLOWUP_SERVICE_PRINCIPAL_REQUIRED',
      );
      return;
    }
    const timeoutMs = this.batchTimeoutMs();

    if (purpose === 'MANUAL_REPLY') {
      await this.processManualReplyBatch(batchId, jobs[0]!, actor, now, timeoutMs, summary);
      return;
    }

    let sendErrorCode: string | null = null;
    let timedOut = false;
    let results: OutreachSendSummary['results'] = [];
    const outcome = await this.lock.withLock(batchId, async () => {
      try {
        ({ results } = await runWithHardTimeout(
          timeoutMs,
          (signal) => this.sends.sendBatch(actor, batchId, jobs, signal),
          { label: `SMTP sendBatch batch=${batchId}` },
        ));
      } catch (error) {
        timedOut = error instanceof OutreachOperationTimeoutError;
        sendErrorCode = errorCodeOf(error, 'OUTREACH_SEND_FAILED');
      }
    }, { purpose: 'ORDINARY' });

    if (sendErrorCode !== null && jobs.some(job => job.denied)) {
      for (const job of jobs) {
        if (job.denied) await this.finishDenial(job, summary);
      }
      jobs = jobs.filter(job => !job.denied);
      if (!jobs.length) return;
    }
    if (!outcome.acquired || sendErrorCode === 'OUTREACH_BATCH_SEND_IN_PROGRESS') {
      // 另一个 worker 正在推进该批次：整组推迟，避免与对方竞争台账。
      summary.locked += await this.jobs.reschedule(
        workspaceId, jobs, new Date(now.getTime() + 60_000), 'BATCH_LOCK_BUSY',
      );
      return;
    }
    if (sendErrorCode === 'OUTREACH_BATCH_NOT_FOUND') {
      this.batchBackoff.recordSuccess(batchId);
      summary.cancelled += await this.jobs.markCancelled(workspaceId, jobs);
      return;
    }
    if (sendErrorCode === 'OUTREACH_BATCH_ALREADY_SENT' || sendErrorCode === 'OUTREACH_BATCH_ALREADY_COMPLETED') {
      summary.done += await this.jobs.markDone(workspaceId, jobs);
      return;
    }
    if (sendErrorCode === 'OUTREACH_LEGACY_HANDOFF_UNCONFIRMED') {
      summary.failed += await this.jobs.markFailed(workspaceId, jobs, sendErrorCode);
      return;
    }
    if (sendErrorCode) {
      let minDelayMs = 0;
      if (timedOut || sendErrorCode === 'OUTREACH_SEND_FAILED') {
        const info = this.batchBackoff.recordFailure(batchId, nowMs, sendErrorCode, {
          baseMs: this.backoffBaseMs(),
          maxMs: this.backoffMaxMs(),
        });
        minDelayMs = info.backoffMs;
      }
      await this.rescheduleOrFail(jobs, now, sendErrorCode, summary, minDelayMs);
      return;
    }

    this.batchBackoff.recordSuccess(batchId);

    const drafts = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachDraft.findMany({
        where: { id: { in: jobs.map((job) => job.draftId) } },
        select: { id: true, status: true },
      }),
    );
    const statusById = new Map(drafts.map((draft) => [draft.id, draft.status]));
    const resultByDraft = new Map(results.map((result) => [result.draftId, result]));
    for (const job of jobs) {
      const status = statusById.get(job.draftId);
      const result = resultByDraft.get(job.draftId);
      if (status === 'SENT' || status === 'SKIPPED') {
        await this.jobs.markDone(workspaceId, [job]);
        summary.done += 1;
      } else if (result?.status === 'FAILED') {
        await this.jobs.markFailed(workspaceId, [job], result.error ?? 'OUTREACH_HANDOFF_UNCONFIRMED');
        summary.failed += 1;
      } else if (result?.error === 'CONTENT_EVIDENCE_UNAVAILABLE') {
        await this.rescheduleOrFail([job], now, result.error, summary);
      } else {
        // S-77：排队顺延并未交接给 SMTP，优先按发送控制面推算的下次可发时刻唤醒，未提供时回退默认间隔。
        const parsedNext = result?.nextAttemptAt ? Date.parse(result.nextAttemptAt) : Number.NaN;
        const nextAt = Number.isFinite(parsedNext) && parsedNext > nowMs
          ? new Date(Math.max(nowMs + 60_000, parsedNext))
          : new Date(nowMs + this.deferSeconds * 1000);
        summary.deferred += await this.jobs.reschedule(
          workspaceId,
          [job],
          nextAt,
          result?.error ?? 'DEFERRED',
        );
      }
    }
  }

  private async processManualReplyBatch(
    batchId: string,
    job: ClaimedSendJob,
    actor: FollowupServiceActor<'outreach_send'>,
    now: Date,
    timeoutMs: number,
    summary: SenderRunSummary,
  ): Promise<void> {
    const workspaceId = job.workspaceId;
    const nowMs = now.getTime();
    let sendErrorCode: string | null = null;
    let timedOut = false;
    let manualOutcome: Awaited<ReturnType<OutreachSendService['sendManualReplyBatch']>> | null = null;

    const lockOutcome = await this.lock.withLock(
      batchId,
      async (leaseToken) => {
        try {
          manualOutcome = await runWithHardTimeout(
            timeoutMs,
            (signal) => this.sends.sendManualReplyBatch(actor, batchId, job, leaseToken, signal),
            { label: `SMTP manualReply batch=${batchId}` },
          );
        } catch (error) {
          timedOut = error instanceof OutreachOperationTimeoutError;
          sendErrorCode = errorCodeOf(error, 'OUTREACH_SEND_FAILED');
        }
      },
      { purpose: 'MANUAL_REPLY' },
    );

    if (sendErrorCode !== null && job.denied) {
      await this.finishDenial(job, summary);
      return;
    }
    if (!lockOutcome.acquired || sendErrorCode === 'OUTREACH_BATCH_SEND_IN_PROGRESS') {
      summary.locked += await this.jobs.reschedule(
        workspaceId,
        [job],
        new Date(nowMs + 60_000),
        'BATCH_LOCK_BUSY',
      );
      return;
    }
    if (sendErrorCode) {
      if (sendErrorCode === 'OUTREACH_BATCH_NOT_FOUND') {
        summary.cancelled += await this.jobs.markCancelled(workspaceId, [job]);
        return;
      }
      let minDelayMs = 0;
      if (timedOut || sendErrorCode === 'OUTREACH_SEND_FAILED') {
        const info = this.batchBackoff.recordFailure(batchId, nowMs, sendErrorCode, {
          baseMs: this.backoffBaseMs(),
          maxMs: this.backoffMaxMs(),
        });
        minDelayMs = info.backoffMs;
      }
      // reschedule 内部强制 NOT EXISTS outreach_send：已准发的作业绝不重排回 PENDING。
      const rescheduled = job.attempts < this.maxAttempts
        ? await this.jobs.reschedule(
            workspaceId,
            [job],
            new Date(nowMs + Math.max(this.backoffSeconds(job.attempts) * 1000, minDelayMs)),
            sendErrorCode,
          )
        : 0;
      if (rescheduled > 0) {
        summary.retried += rescheduled;
      } else {
        await this.jobs.markFailed(workspaceId, [job], sendErrorCode);
        summary.failed += 1;
      }
      return;
    }

    const res = manualOutcome as Awaited<ReturnType<OutreachSendService['sendManualReplyBatch']>> | null;
    if (!res) {
      await this.jobs.markFailed(workspaceId, [job], 'OUTREACH_HANDOFF_UNCONFIRMED');
      summary.failed += 1;
      return;
    }
    this.batchBackoff.recordSuccess(batchId);
    if (res.status === 'SENT') {
      await this.jobs.markDone(workspaceId, [job]);
      summary.done += 1;
    } else if (res.status === 'CANCELLED') {
      const n = await this.jobs.markCancelled(workspaceId, [job]);
      summary.cancelled += Math.max(n, 1);
    } else if (res.status === 'DEFERRED') {
      if (job.denied) {
        await this.finishDenial(job, summary);
        return;
      }
      const parsedNext = res.nextAttemptAt ? Date.parse(res.nextAttemptAt) : Number.NaN;
      const nextAt = Number.isFinite(parsedNext) && parsedNext > nowMs
        ? new Date(Math.max(nowMs + 60_000, parsedNext))
        : new Date(nowMs + this.deferSeconds * 1000);
      const count = await this.jobs.reschedule(workspaceId, [job], nextAt, res.error ?? 'DEFERRED');
      if (count > 0) summary.deferred += count;
      else summary.failed += 1;
    } else {
      await this.jobs.markFailed(workspaceId, [job], res.error ?? 'OUTREACH_HANDOFF_UNCONFIRMED');
      summary.failed += 1;
    }
  }

  private async finishDenial(job: ClaimedSendJob, summary: SenderRunSummary) {
    // If the reservation transaction rolled back, persist only the refusal.
    // A committed refusal, a new owner or a handoff makes this a no-op.
    const stopped = await this.prisma.withWorkspace(job.workspaceId, async tx => {
      if (await failDeniedClaim(tx, job)) return true;
      return !!await tx.outreachSendJob.findFirst({
        where: { workspaceId: job.workspaceId, id: job.id, batchId: job.batchId, draftId: job.draftId,
          purpose: job.purpose, attempts: job.attempts, approvalId: job.approvalId ?? null,
          state: 'FAILED', claimToken: null, lastError: job.denied },
        select: { id: true },
      });
    });
    if (stopped) summary.failed += 1;
  }

  private async rescheduleOrFail(
    jobs: ClaimedSendJob[],
    now: Date,
    code: string,
    summary: SenderRunSummary,
    minDelayMs = 0,
  ): Promise<void> {
    for (const job of jobs) {
      if (job.attempts >= this.maxAttempts) {
        summary.failed += await this.jobs.markFailed(job.workspaceId, [job], code);
      } else {
        const delayMs = Math.max(this.backoffSeconds(job.attempts) * 1000, minDelayMs);
        summary.retried += await this.jobs.reschedule(
          job.workspaceId,
          [job],
          new Date(now.getTime() + delayMs),
          code,
        );
      }
    }
  }

  private backoffSeconds(attempts: number): number {
    if (this.retryBackoff.length === 0) return 30;
    const index = Math.min(Math.max(attempts - 1, 0), this.retryBackoff.length - 1);
    return this.retryBackoff[index]!;
  }
}
