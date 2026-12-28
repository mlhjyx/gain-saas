import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { UploadPostBindingSync } from '../accounts/upload-post-binding-sync.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { isRecoveryHeld } from '../../shared/recovery-hold.js';
import { PostAnalyticsService, type AutoRateController } from './post-analytics.service.js';
import { PostEngagementRepository } from './post-engagement.repository.js';
import {
  CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT,
  type UploadPostEngagementClient,
  type UploadPostRateLimitInfo,
} from './upload-post-engagement.client.js';

/**
 * 后台分级同步 Worker：
 * - 所有自动出网请求（能力巡检、指标、评论及二级回复）均按单次 HTTP 请求计入 50 次 / 5 分钟滚动窗口，给人工操作留足 50% 余量；
 * - 响应头 X-RateLimit-Remaining < 15 或任意 HTTP 429 时立即全局暂停至 resetAt / Retry-After；
 * - 按执行容量逐条领取并绑定独立 lease_token，避免排队任务提前租约过期，异常时立即释放租约。
 */
const MAX_AUTO_CALLS_PER_FIVE_MIN = 50;
const FIVE_MIN_MS = 5 * 60 * 1000;
const MAX_GLOBAL_BACKOFF_MS = 15 * 60 * 1000;
const BATCH_METRICS_LIMIT = 5;
const BATCH_COMMENTS_LIMIT = 3;
const SINGLE_PLATFORM_QUOTA_CODES = new Set([
  'X_DAILY_READ_BUDGET',
  'X_DAILY_WRITE_LIMIT',
  'INSTAGRAM_DAILY_WRITE_LIMIT',
]);

@Injectable()
export class PostEngagementSyncWorker {
  private readonly logger = new Logger(PostEngagementSyncWorker.name);
  private readonly callTimestamps: number[] = [];
  private ratePausedUntilMs = 0;
  private readonly deferredChecks = new Map<string, number>();

  private readonly rateController: AutoRateController = {
    canSpend: () => this.canSpend(),
    consumeAndTrack: (status, rateLimit, errorCode) => this.consumeAndTrack(status, rateLimit, errorCode),
  };

  constructor(
    private readonly repository: PostEngagementRepository,
    private readonly analytics: PostAnalyticsService,
    @Inject(CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT)
    private readonly client: UploadPostEngagementClient | null,
    private readonly bindingSync: UploadPostBindingSync,
    private readonly changes: ChannelChanges,
  ) {}

  async tick(workerId: string, signal?: AbortSignal): Promise<void> {
    if (!this.analytics.configured || signal?.aborted) return;
    if (!await this.repository.hasMigration25()) return;

    await this.repository.backfillMissingSyncStates(50);

    if (!this.canSpend()) return;
    await this.refreshTikTokCapabilities(signal);

    for (let i = 0; i < BATCH_METRICS_LIMIT; i += 1) {
      if (signal?.aborted || !this.canSpend()) break;
      const skipX = await this.analytics.isXReadBudgetPaused();
      const leaseToken = randomUUID();
      const target = await this.repository.claimNextDueMetric(workerId, leaseToken, skipX);
      if (!target) break;
      try {
        await this.analytics.syncTaskMetrics(target, { signal, rateController: this.rateController });
      } catch (error) {
        await this.repository.releaseLease(target.workspaceId, target.taskId, leaseToken).catch(() => undefined);
        throw error;
      }
    }

    for (let i = 0; i < BATCH_COMMENTS_LIMIT; i += 1) {
      if (signal?.aborted || !this.canSpend()) break;
      const skipX = await this.analytics.isXReadBudgetPaused();
      const leaseToken = randomUUID();
      const target = await this.repository.claimNextDueComment(workerId, leaseToken, skipX);
      if (!target) break;
      try {
        await this.analytics.syncTaskComments(target, { signal, rateController: this.rateController });
      } catch (error) {
        await this.repository.releaseLease(target.workspaceId, target.taskId, leaseToken).catch(() => undefined);
        throw error;
      }
    }
  }

  private async refreshTikTokCapabilities(signal?: AbortSignal): Promise<void> {
    if (!this.client || signal?.aborted || !this.canSpend()) return;
    for (const [accountId, expires] of this.deferredChecks) {
      if (expires <= Date.now()) this.deferredChecks.delete(accountId);
    }
    const candidates = await this.repository.listTikTokAccountsNeedingCapabilityCheck(2, [...this.deferredChecks.keys()]);
    for (const candidate of candidates) {
      if (signal?.aborted || !this.canSpend()) break;
      // A malformed profile must not consume the entire auto-sync budget or starve later accounts.
      this.deferredChecks.set(candidate.id, Date.now() + FIVE_MIN_MS);
      if (isRecoveryHeld(candidate.workspace_id)) continue;
      let info;
      try {
        info = await this.client.getProfileCapabilities(candidate.username, 'tiktok', signal);
      } catch {
        this.consumeAndTrack(503, null);
        continue;
      }
      this.consumeAndTrack(info.status, info.rateLimit);
      if (signal?.aborted) break;
      const verdict = this.bindingSync.compare(candidate, info.binding);
      const affected = await this.repository.applyTikTokCapabilityCheck(
        candidate.workspace_id, candidate, this.bindingSync, verdict, info.capabilities,
      );
      if (affected) {
        this.deferredChecks.delete(candidate.id);
        for (const account of affected) this.changes.account(candidate.workspace_id, account);
      }
    }
  }

  private canSpend(): boolean {
    if (Date.now() < this.ratePausedUntilMs) return false;
    const cutoff = Date.now() - FIVE_MIN_MS;
    while (this.callTimestamps.length > 0 && this.callTimestamps[0]! < cutoff) {
      this.callTimestamps.shift();
    }
    return this.callTimestamps.length < MAX_AUTO_CALLS_PER_FIVE_MIN;
  }

  private consumeAndTrack(status: number, rateLimit: UploadPostRateLimitInfo | null, errorCode?: string | null): void {
    const now = Date.now();
    this.callTimestamps.push(now);
    // 单平台日额度（如 X_DAILY_READ_BUDGET）只熔断该平台自身配额表，不得冻结 Facebook/Instagram/TikTok 同步。
    if (errorCode && SINGLE_PLATFORM_QUOTA_CODES.has(errorCode)) return;

    const remaining = rateLimit?.remaining ?? null;
    const shouldPause = status === 429 || (remaining !== null && remaining < 15);
    if (!shouldPause) return;

    const resetMs = rateLimit?.resetAt ? rateLimit.resetAt.getTime() : null;
    const retryAfterMs = rateLimit?.retryAfterSec ? now + rateLimit.retryAfterSec * 1000 : null;
    const rawPauseUntil = Math.max(
      now + 60_000,
      resetMs ?? 0,
      retryAfterMs ?? 0,
    );
    const cappedPauseUntil = Math.min(rawPauseUntil, now + MAX_GLOBAL_BACKOFF_MS);
    this.ratePausedUntilMs = Math.max(this.ratePausedUntilMs, cappedPauseUntil);
    this.logger.warn(JSON.stringify({
      event: 'post_engagement.rate_limit_backoff',
      status,
      remaining,
      errorCode: errorCode ?? null,
      pausedUntil: new Date(this.ratePausedUntilMs).toISOString(),
    }));
  }
}
