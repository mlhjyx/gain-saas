import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelTenantWrite, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { publishBatchNotFound } from '../publishing/publish-batch-errors.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import {
  PostEngagementRepository,
  type PresenceTarget,
  type StoredPostAnalytics,
  type StoredPostComment,
  type SyncTarget,
} from './post-engagement.repository.js';
import { classifyAnalyticsPresence, classifyMediaPresence, contradictsIdentity, mediaListMiss, matchesPublicationPostId, resolveMetricsPostIdentity, type PresenceEvidence } from './post-presence.js';
import {
  engagementObservation,
  extractNextCommentsCursor,
  normalizeFacebookInsightsResponse,
  normalizePostAnalyticsResponse,
  postAnalyticsEntry,
  normalizeUnifiedComments,
  normalizeXSearchReplies,
  type NormalizedComment,
  type NormalizedFacebookInsights,
  type NormalizedPostAnalytics,
} from './post-metrics.normalizer.js';
import {
  CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT,
  UploadPostEngagementClient,
  UploadPostEngagementError,
  classifyUpstreamError,
  isRecord,
  type EngagementProvider,
  type UploadPostRateLimitInfo,
  type UploadPostHttpResult,
  type XEngagementKind,
} from './upload-post-engagement.client.js';

export const X_READ_QUOTA_SCOPE = 'upload_post:x_read_usd';
const X_POST_READ_RESERVE_USD = 0.005;
const X_SEARCH_REPLIES_RESERVE_USD = 0.05;
const X_ENGAGEMENTS_RESERVE_USD = 0.05;
const X_SEARCH_REPLIES_LIMIT = 20;
const X_ENGAGEMENTS_LIMIT = 20;
export const X_MANUAL_REFRESH_COOLDOWN_MS = 60 * 60 * 1000;
/** S-136：其他平台手动刷新冷却放宽至 2 分钟；X 仍维持 60 分钟与日/时费用预算保护。 */
export const DEFAULT_MANUAL_REFRESH_COOLDOWN_MS = 2 * 60 * 1000;
const X_WORKSPACE_HOURLY_MANUAL_LIMIT = 6;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const THIRTY_DAYS_MS = 30 * DAY_MS;
const X_ENGAGEMENTS_CACHE_TTL_MS = 6 * HOUR_MS;
const MANUAL_UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_REPLY_PAGES_PER_PARENT = 3;
const PRESENCE_REFRESH_TIMEOUT_MS = 8_000;
const PRESENCE_CALL_TIMEOUT_MS = 3_000;
const PRESENCE_PAGE_CONCURRENCY = 3;
const PRESENCE_GLOBAL_CONCURRENCY = 6;
const PRESENCE_GLOBAL_CALL_LIMIT = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FB_POST_INSIGHT_METRICS = ['post_media_view', 'post_reactions_by_type_total', 'post_clicks_by_type'] as const;

export interface AutoRateController {
  canSpend(): boolean;
  consumeAndTrack(status: number, rateLimit: UploadPostRateLimitInfo | null, errorCode?: string | null): void;
}

export interface SyncCallOutcome {
  readonly ok: boolean;
  readonly rateLimit: UploadPostRateLimitInfo | null;
}

@Injectable()
export class PostAnalyticsService {
  private readonly logger = new Logger(PostAnalyticsService.name);
  private readonly xDailyReadSoftLimitUsd: number;
  private presenceCalls = 0;
  private presencePausedUntil = 0;

  constructor(
    private readonly repository: PostEngagementRepository,
    @Inject(CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT)
    private readonly client: UploadPostEngagementClient | null,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
    @Optional() private readonly changes?: ChannelChanges,
    @Optional() private readonly tenantWrite?: ChannelTenantWrite,
  ) {
    this.xDailyReadSoftLimitUsd = config.uploadPost.xDailyReadSoftLimitUsd;
  }

  get configured(): boolean {
    return this.repository.configured && this.client !== null;
  }

  async checkPresence(actor: ChannelWriteActor, taskIds: readonly string[]) {
    const unavailable = { checked: taskIds.length, removed: 0, unknown: taskIds.length };
    if (!this.client || !this.tenantWrite || !taskIds.length) return unavailable;
    const client = this.client;
    const tenantWrite = this.tenantWrite;
    const access = { requireAdmin: false, disabled: publishBatchNotFound };
    const { targets, reserved } = await tenantWrite.run(actor, async (tx) => {
      const targets = (await this.repository.listPresenceTargets(actor.workspaceId, taskIds, tx))
        .filter(target => !target.awaitingDeletionCheck);
      const hasUpstreamCandidates = targets.some((target) => target.provider !== 'x' && !target.busy
        && !(target.recentMetrics && target.permalink));
      return { targets, reserved: hasUpstreamCandidates && await this.repository.reservePresenceRefresh(actor.workspaceId, tx) };
    }, access);
    if (!targets.length) return unavailable;

    const groups = new Map<string, PresenceTarget[]>();
    for (const target of targets) {
      const key = JSON.stringify([target.provider, target.accountId, target.profile, target.postId]);
      const group = groups.get(key);
      if (group) group.push(target);
      else groups.set(key, [target]);
    }
    const signal = AbortSignal.timeout(PRESENCE_REFRESH_TIMEOUT_MS);
    const media = new Map<string, Promise<UploadPostHttpResult | null>>();
    const pending = groups.values();
    const findings: Array<{ group: PresenceTarget[]; evidence: Exclude<PresenceEvidence, { kind: 'unknown' }> }> = [];
    const inspect = async () => {
      for (const group of pending) {
        if (signal.aborted) break;
        const target = group.find(member => member.publication?.linkPostId) ?? group[0]!;
        if (group.some((member) => member.busy)) continue;
        const linkIds = new Set(group.map(member => member.publication?.linkPostId).filter(Boolean));
        if (linkIds.size > 1) continue;
        const provider = target.provider;
        if (!reserved || provider === 'x' || group.every((member) => member.recentMetrics && member.permalink)) {
          if (group.some((member) => member.recentMetrics)) {
            findings.push({ group, evidence: { kind: 'present', permalink: null } });
          }
          continue;
        }

        const accountKey = JSON.stringify([provider, target.accountId, target.profile]);
        let listing = media.get(accountKey);
        if (!listing) {
          listing = this.readPresenceUpstream((abort) => client.listPostMedia(provider, target.profile, abort), signal);
          media.set(accountKey, listing);
        }
        const listingReply = await listing;
        let evidence = listingReply ? classifyMediaPresence(target, listingReply) : { kind: 'unknown' } as const;
        if (evidence.kind === 'unknown') {
          if (!listingReply || !mediaListMiss(target, listingReply)) continue;
          const reply = await this.readPresenceUpstream(
            (abort) => client.getPostAnalyticsByPostId(target.postId, provider, target.profile, abort), signal,
          );
          if (reply) evidence = classifyAnalyticsPresence(target, reply);
        }
        if (evidence.kind === 'present' && group.every((member) => member.permalink)) {
          findings.push({ group, evidence: { kind: 'present', permalink: null } });
        } else if (evidence.kind !== 'unknown') {
          findings.push({ group, evidence });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PRESENCE_PAGE_CONCURRENCY, groups.size) }, inspect));

    const checked = groups.size + (taskIds.length - targets.length);
    const withoutWrite = findings.filter(({ evidence }) => evidence.kind === 'present' && !evidence.permalink).length;
    const writes = findings.filter(({ evidence }) => evidence.kind === 'removed' || evidence.permalink);
    if (!writes.length) return { checked, removed: 0, unknown: checked - withoutWrite };
    const result = await tenantWrite.run(actor, async (tx) => {
      let removed = 0;
      let resolved = withoutWrite;
      const changed: string[] = [];
      for (const { group, evidence } of writes) {
        let applied = false;
        for (const target of group) {
          if (evidence.kind === 'present' && target.permalink) {
            applied = true;
            continue;
          }
          if (await this.repository.applyPresence(actor.workspaceId, target, evidence, tx)) {
            applied = true;
            changed.push(target.taskId);
          }
        }
        if (applied) {
          resolved += 1;
          if (evidence.kind === 'removed') removed += 1;
        }
      }
      return { removed, resolved, changed };
    }, access);
    for (const taskId of result.changed) this.changes?.task(actor.workspaceId, taskId);
    return { checked, removed: result.removed, unknown: checked - result.resolved };
  }

  private async readPresenceUpstream(
    read: (signal: AbortSignal) => Promise<UploadPostHttpResult>, signal: AbortSignal,
  ): Promise<UploadPostHttpResult | null> {
    if (signal.aborted || this.presenceCalls >= PRESENCE_GLOBAL_CONCURRENCY || Date.now() < this.presencePausedUntil) return null;
    this.presenceCalls += 1;
    try {
      // Adjacent fixed windows can overlap the same upstream rolling window. Leave room for the worker and manual reads.
      const window = Math.floor(Date.now() / (5 * 60_000));
      if (!await this.repository.reserveQuota('upload_post:presence:' + window, 1, PRESENCE_GLOBAL_CALL_LIMIT)
        || Date.now() < this.presencePausedUntil) return null;
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(PRESENCE_CALL_TIMEOUT_MS)]);
      if (timeout.aborted) return null;
      const result = await read(timeout);
      if (result.status === 429 || (result.rateLimit.remaining !== null && result.rateLimit.remaining < 15)) {
        this.presencePausedUntil = Date.now() + Math.min(15 * 60_000, Math.max(60_000,
          (result.rateLimit.retryAfterSec ?? 0) * 1000, (result.rateLimit.resetAt?.getTime() ?? 0) - Date.now()));
      }
      return timeout.aborted ? null : result;
    } catch {
      return null;
    } finally {
      this.presenceCalls -= 1;
    }
  }

  async isXReadBudgetPaused(): Promise<boolean> {
    const quota = await this.repository.readQuotaStatus(X_READ_QUOTA_SCOPE, this.xDailyReadSoftLimitUsd);
    if (quota.pausedUntil && quota.pausedUntil.getTime() > Date.now()) return true;
    return quota.usedUnits >= quota.softLimit;
  }

  /**
   * 纯本地只读查询：返回已同步的指标、趋势与平台附加指标，不触发任何上游请求或写入。
   */
  async getAnalytics(workspaceId: string, taskId: string): Promise<StoredPostAnalytics> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    const current = await this.repository.getTaskAnalytics(workspaceId, taskId);
    if (!current) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在');
    return current;
  }

  /**
   * 纯本地只读查询：返回已入库的评论或二级回复列表，不触发上游请求。
   */
  async getComments(
    workspaceId: string,
    taskId: string,
    query: Readonly<{ parentCommentId?: string; includeHidden?: boolean; cursor?: string; limit?: number }>,
  ): Promise<{ items: StoredPostComment[]; nextCursor: string | null }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    if (query.cursor) assertUuid(query.cursor, 'COMMENT_CURSOR_INVALID');
    const limit = Math.max(1, Math.min(50, Math.trunc(query.limit ?? 20)));
    const includeHidden = query.includeHidden !== false;

    const existing = await this.repository.getTaskAnalytics(workspaceId, taskId);
    if (!existing) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在');

    let parentExternalId: string | null = null;
    if (query.parentCommentId) {
      assertUuid(query.parentCommentId, 'COMMENT_ID_INVALID');
      const parent = await this.repository.getCommentById(workspaceId, taskId, query.parentCommentId);
      if (!parent) throw notFound('COMMENT_NOT_FOUND', '评论不存在');
      parentExternalId = parent.externalCommentId;
    }

    const page = await this.repository.listTaskComments(workspaceId, taskId, {
      parentExternalId,
      includeHidden,
      cursor: query.cursor ?? null,
      limit,
    });
    if (!page.cursorValid) {
      throw new HttpException({ error: { code: 'COMMENT_CURSOR_INVALID', message: '评论分页游标无效或与当前筛选条件不匹配' } }, 400);
    }
    return { items: page.items, nextCursor: page.nextCursor };
  }

  /**
   * 纯本地只读查询：返回本地已缓存的 X 互动详情列表，不触发上游请求。
   */
  async getXEngagements(
    workspaceId: string,
    taskId: string,
    kind: XEngagementKind,
  ): Promise<{
    kind: XEngagementKind;
    data: unknown[];
    cachedAt: string | null;
    nextSyncAllowedAt: string | null;
    fromCache: boolean;
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    const target = await this.repository.getSyncTarget(workspaceId, taskId);
    if (!target || target.provider !== 'x') {
      throw notFound('PUBLISH_TASK_NOT_FOUND', '未找到对应的 X 发布记录');
    }
    const cached = readCachedXEngagementBucket(target, kind);
    const nextSyncAllowedAt = cached.cachedAt && (Date.now() - cached.cachedAt.getTime()) < X_ENGAGEMENTS_CACHE_TTL_MS
      ? new Date(cached.cachedAt.getTime() + X_ENGAGEMENTS_CACHE_TTL_MS).toISOString()
      : null;
    return {
      kind,
      data: cached.items ?? [],
      cachedAt: cached.cachedAt ? cached.cachedAt.toISOString() : null,
      nextSyncAllowedAt,
      fromCache: true,
      nextCursor: cached.nextCursor,
      hasMore: cached.nextCursor !== null,
    };
  }

  /**
   * 同源 POST 手动刷新：
   * Phase 1 在 ChannelTenantWrite 事务内校验工作空间/成员/会话/绑定并原子锁定冷却与租约令牌；
   * Phase 2 在事务外执行上游抓取（带 X 预算原子预留/结算）；
   * Phase 3 再次在 ChannelTenantWrite 事务内复核租户与会话有效后落库并写审计。
   */
  async refreshNow(actor: ChannelWriteActor, taskId: string): Promise<StoredPostAnalytics> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    if (!this.client) throw serviceUnavailable('ENGAGEMENT_UPSTREAM_NOT_CONFIGURED', '社媒数据同步尚未配置');
    const tenantWrite = this.requireTenantWrite();
    const leaseToken = randomUUID();
    const access = {
      requireAdmin: false,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const prepared = await tenantWrite.run(actor, async (client) => {
      return this.repository.prepareManualRefreshInTx(client, actor.workspaceId, taskId, actor.userId, leaseToken);
    }, access);

    if (prepared.kind === 'not_found') {
      throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在或尚未发布成功');
    }
    if (prepared.kind === 'deleted') {
      throw new HttpException({
        error: { code: 'PUBLISH_POST_DELETED', message: '该帖子已从平台删除，已停止数据同步' },
      }, 409);
    }
    if (prepared.kind === 'cooldown') {
      const retryAfterSec = Math.max(1, Math.ceil((prepared.cooldownUntil.getTime() - Date.now()) / 1000));
      throw new HttpException({
        error: {
          code: 'ENGAGEMENT_REFRESH_COOLDOWN',
          message: '刷新过于频繁，请稍后再试',
          retryAfterSec,
          cooldownUntil: prepared.cooldownUntil.toISOString(),
        },
      }, 429);
    }
    if (prepared.kind === 'busy') {
      throw new HttpException({
        error: { code: 'ENGAGEMENT_SYNC_IN_PROGRESS', message: '该帖子正在同步中，请稍后刷新查看' },
      }, 409);
    }

    const target = prepared.target;
    if ((target.isDeleted && !target.awaitingDeletionCheck) || target.accountStatus !== 'connected') {
      await this.repository.releaseLease(target.workspaceId, target.taskId, leaseToken);
      throw new HttpException({ error: { code: 'ACCOUNT_NOT_CONNECTED', message: '当前账号无法同步帖子' } }, 409);
    }
    let leaseOwned = true;
    const xHourlyScope = target.provider === 'x' ? xWorkspaceHourlyScope(actor.workspaceId, new Date()) : null;
    let xHourlyReserved = false;
    try {
      const [presence] = target.awaitingDeletionCheck
        ? await this.repository.listPresenceTargets(target.workspaceId, [taskId]) : [];
      const unresolved = () => new HttpException({
        error: { code: 'DELETE_RESULT_UNKNOWN', message: '删除结果待核对，暂不能再次删除' },
      }, 409);
      if (target.awaitingDeletionCheck && (!presence?.awaitingDeletionCheck || presence.leaseToken !== leaseToken
        || presence.provider !== target.provider || presence.accountId !== target.channelAccountId
        || presence.postId !== target.upstreamPostId || presence.profile !== target.upstreamProfileUsername)) throw unresolved();
      if (xHourlyScope) {
        xHourlyReserved = await this.repository.reserveQuota(xHourlyScope, 1, X_WORKSPACE_HOURLY_MANUAL_LIMIT);
        if (!xHourlyReserved) {
          const retryAfterSec = secondsUntilNextUtcHour(new Date());
          throw new HttpException({
            error: {
              code: 'X_MANUAL_REFRESH_LIMIT',
              message: '当前工作空间本小时 X 手动查询次数已达上限，请稍后再试',
              retryAfterSec,
            },
          }, 429);
        }
      }
      const signal = AbortSignal.timeout(MANUAL_UPSTREAM_TIMEOUT_MS);
      const metricsFetch = await this.fetchMetricsFromUpstream(target, signal, undefined, presence);
      if (presence && 'presence' in metricsFetch && metricsFetch.presence?.kind === 'removed') {
        const evidence = metricsFetch.presence;
        const applied = await tenantWrite.run(actor, (client) =>
          this.repository.applyPresence(actor.workspaceId, presence, evidence, client), access);
        if (!applied) throw unresolved();
        leaseOwned = false;
        xHourlyReserved = false;
        this.changes?.task(actor.workspaceId, taskId);
        const current = await this.repository.getTaskAnalytics(actor.workspaceId, taskId);
        if (current) return current;
        throw new HttpException({ error: { code: 'PUBLISH_POST_DELETED', message: '原帖已删除' } }, 409);
      }
      if (metricsFetch.kind === 'budget_paused') {
        if (xHourlyScope && xHourlyReserved) {
          await this.repository.settleQuota(xHourlyScope, 1, 0, X_WORKSPACE_HOURLY_MANUAL_LIMIT).catch(() => undefined);
          xHourlyReserved = false;
        }
        await this.repository.releaseLease(target.workspaceId, target.taskId, leaseToken);
        leaseOwned = false;
        const current = await this.repository.getTaskAnalytics(actor.workspaceId, taskId);
        if (current) return current;
        throw new HttpException({
          error: { code: 'X_DAILY_READ_BUDGET', message: '今日 X 实时读取配额已达上限，当前展示缓存数据' },
        }, 429);
      }
      if (metricsFetch.kind === 'error') {
        if (xHourlyScope && xHourlyReserved) {
          await this.repository.settleQuota(xHourlyScope, 1, 0, X_WORKSPACE_HOURLY_MANUAL_LIMIT).catch(() => undefined);
          xHourlyReserved = false;
        }
        await this.handleSyncError(target, 'metrics', metricsFetch.error, new Date(), leaseToken);
        leaseOwned = false;
        throw new HttpException({ error: { code: metricsFetch.error.code, message: '刷新帖子指标失败' } }, metricsFetch.error.status);
      }
      xHourlyReserved = false;

      const normalized = metricsFetch.normalized;
      if (presence && (!metricsFetch.confirmedLive || normalized.fromSnapshot
        || metricsFetch.presence?.kind !== 'present' || signal.aborted)) throw unresolved();
      const upstreamPostId = metricsFetch.postId;
      const targetWithPost: SyncTarget = { ...target, upstreamPostId };

      let fetchedComments: {
        comments: NormalizedComment[];
        nextCursor: string | null;
        xSinceReplyId?: string | null;
        xPendingNewestId?: string | null;
      } | null = null;
      if (upstreamPostId && !presence) {
        const commentFetch = await this.fetchCommentsPageFromUpstream(targetWithPost, signal, undefined);
        if (commentFetch.kind === 'ok') fetchedComments = commentFetch;
      }

      const now = new Date();
      const ageMs = Math.max(0, now.getTime() - target.publishedAt.getTime());
      const minCooldownMs = target.provider === 'x' ? X_MANUAL_REFRESH_COOLDOWN_MS : DEFAULT_MANUAL_REFRESH_COOLDOWN_MS;
      const cooldownUntil = normalized.nextRefreshAt && normalized.nextRefreshAt.getTime() > now.getTime() + minCooldownMs
        ? normalized.nextRefreshAt
        : new Date(now.getTime() + minCooldownMs);

      const refreshApplied = await tenantWrite.run(actor, async (client) => {
        if (presence && (metricsFetch.presence?.kind !== 'present'
          || !await this.repository.applyPresence(target.workspaceId, presence, metricsFetch.presence, client, normalized.asOf))) {
          throw unresolved();
        }
        const metricsApplied = await this.repository.saveMetricsSnapshot({
          workspaceId: target.workspaceId,
          taskId: target.taskId,
          provider: target.provider,
          upstreamPostId,
          expectedIdentity: target,
          confirmedPostId: metricsFetch.confirmedPostId, confirmedUrl: metricsFetch.confirmedUrl,
          core: normalized.core,
          missingFields: normalized.missingFields,
          platformMetrics: normalized.platformMetrics,
          fromSnapshot: normalized.fromSnapshot,
          snapshotNotice: normalized.snapshotNotice,
          asOf: normalized.asOf,
          source: normalized.fromSnapshot ? 'snapshot_cache' : 'platform_api',
          nextSyncAt: computeNextMetricsSyncAt(target.provider, ageMs, now),
          cooldownUntil,
          triggerCommentsSync: false,
          nextCommentsFallbackAt: computeNextCommentsFallbackAt(target.provider, ageMs, now),
          leaseToken,
        }, client);
        if (!metricsApplied) {
          if (presence) throw unresolved();
          return false;
        }

        if (fetchedComments) {
          const commentRes = await this.repository.upsertComments({
            workspaceId: target.workspaceId,
            taskId: target.taskId,
            provider: target.provider,
            comments: fetchedComments.comments,
            source: 'poll',
            expectedIdentity: targetWithPost,
            syncedCommentCount: fetchedComments.nextCursor ? undefined
              : normalized.core.commentsCount ?? undefined,
            commentsCursor: fetchedComments.nextCursor,
            updateCommentsCursor: true,
            xSinceReplyId: fetchedComments.xSinceReplyId,
            xPendingNewestId: fetchedComments.xPendingNewestId,
            updateXPendingNewestId: target.provider === 'x',
            nextCommentsSyncAt: fetchedComments.nextCursor
              ? new Date(now.getTime() + 5_000)
              : computeNextCommentsFallbackAt(target.provider, ageMs, now),
            updateNextCommentsSyncAt: true,
          }, client);
          if (!commentRes.applied) return false;
        }

        await this.repository.writeAudit(actor.workspaceId, actor.userId, 'publish_task.analytics_refreshed', taskId, 'OK', client);
        return true;
      }, access);
      if (!refreshApplied) throw new HttpException({
        error: { code: 'UPSTREAM_POST_IDENTITY_MISMATCH', message: '刷新期间原帖或账号已变化，本次未更新' },
      }, 409);
      leaseOwned = false;
      this.changes?.task(actor.workspaceId, taskId);
      const updated = await this.repository.getTaskAnalytics(actor.workspaceId, taskId);
      if (!updated) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在');
      return updated;
    } finally {
      if (xHourlyScope && xHourlyReserved) {
        await this.repository.settleQuota(xHourlyScope, 1, 0, X_WORKSPACE_HOURLY_MANUAL_LIMIT).catch(() => undefined);
      }
      if (leaseOwned) {
        await this.repository.releaseLease(target.workspaceId, target.taskId, leaseToken).catch(() => undefined);
      }
    }
  }

  /**
   * 同源 POST 按需同步 Facebook Insights（受 30m/2h/6h/24h 缓存 TTL 约束，双阶段鉴权保护）。
   */
  async syncFacebookInsights(actor: ChannelWriteActor, taskId: string): Promise<StoredPostAnalytics> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    if (!this.client) throw serviceUnavailable('ENGAGEMENT_UPSTREAM_NOT_CONFIGURED', '社媒数据同步尚未配置');
    const tenantWrite = this.requireTenantWrite();
    const access = {
      requireAdmin: false,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const target = await tenantWrite.run(actor,
      (client) => this.repository.getSyncTarget(actor.workspaceId, taskId, client), access);
    if (!target || target.provider !== 'facebook') {
      throw notFound('PUBLISH_TASK_NOT_FOUND', '未找到对应的 Facebook 发布记录');
    }
    if (target.isDeleted) {
      throw new HttpException({
        error: { code: 'PUBLISH_POST_DELETED', message: '该帖子已从平台删除，已停止数据同步' },
      }, 409);
    }
    requireConnectedTarget(target);
    if (!target.facebookPageId || !target.upstreamPostId) {
      return this.getAnalytics(actor.workspaceId, taskId);
    }

    const ageMs = Math.max(0, Date.now() - target.publishedAt.getTime());
    const ttlMs = ageMs <= DAY_MS ? 30 * 60_000 : ageMs <= SEVEN_DAYS_MS ? 2 * HOUR_MS : ageMs <= THIRTY_DAYS_MS ? 6 * HOUR_MS : DAY_MS;
    if (target.fbInsightsCachedAt && (Date.now() - target.fbInsightsCachedAt.getTime()) < ttlMs) {
      return this.getAnalytics(actor.workspaceId, taskId);
    }

    const metrics: string[] = [...FB_POST_INSIGHT_METRICS];
    if (target.contentType === 'video') {
      metrics.push('post_video_view_time', 'post_video_retention_graph');
    }
    const requestedAt = new Date();
    let normalized: NormalizedFacebookInsights | null = null;
    try {
      const res = await this.client.getFacebookInsights({
        user: target.upstreamProfileUsername,
        pageId: target.facebookPageId,
        objectId: target.upstreamPostId,
        metrics,
      }, AbortSignal.timeout(MANUAL_UPSTREAM_TIMEOUT_MS));
      if (currentEngagementResponse(target, res) && Array.isArray(res.body.data)) {
        const insights = normalizeFacebookInsightsResponse(res.body);
        if (insights.postMediaView !== null || insights.videoViewTimeMs !== null
          || Object.keys(insights.reactionsByType).length || Object.keys(insights.clicksByType).length
          || Object.keys(insights.videoRetentionGraph ?? {}).length) normalized = insights;
      }
    } catch {
      throw serviceUnavailable('UPSTREAM_UNAVAILABLE', '本次无法刷新 Facebook 数据，已保留上次结果');
    }
    if (!normalized) throw invalidEngagementReply();
    const insightsToSave = normalized;
    const changed = await tenantWrite.run(actor, async (client) => {
      const current = await this.confirmSyncTarget(client, target);
      if (current.fbInsightsCachedAt?.getTime() !== target.fbInsightsCachedAt?.getTime()) return false;
      await this.repository.saveFacebookInsightsCache(actor.workspaceId, taskId, insightsToSave, requestedAt, client);
      return true;
    }, access);
    if (changed) this.changes?.task(actor.workspaceId, taskId);
    return this.getAnalytics(actor.workspaceId, taskId);
  }

  /**
   * 同源 POST 按需同步某条父评论的二级回复（最多分页 3 页，双阶段鉴权保护）。
   */
  async syncCommentReplies(
    actor: ChannelWriteActor,
    taskId: string,
    commentId: string,
  ): Promise<{ items: StoredPostComment[]; nextCursor: string | null }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    assertUuid(commentId, 'COMMENT_ID_INVALID');
    if (!this.client) throw serviceUnavailable('ENGAGEMENT_UPSTREAM_NOT_CONFIGURED', '社媒数据同步尚未配置');
    const tenantWrite = this.requireTenantWrite();
    const access = {
      requireAdmin: false,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const { target, parent } = await tenantWrite.run(actor, async (client) => {
      const t = await this.repository.getSyncTarget(actor.workspaceId, taskId, client);
      const p = await this.repository.getCommentById(actor.workspaceId, taskId, commentId, client);
      return { target: t, parent: p };
    }, access);
    if (!target) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在');
    if (target.isDeleted) {
      throw new HttpException({
        error: { code: 'PUBLISH_POST_DELETED', message: '该帖子已从平台删除，已停止评论同步' },
      }, 409);
    }
    if (!parent || parent.provider !== target.provider) throw notFound('COMMENT_NOT_FOUND', '评论不存在');
    if (parent.externalCommentId.startsWith('local:')) {
      throw new HttpException({ error: { code: 'COMMENT_NOT_SYNCED', message: '评论尚未同步平台编号' } }, 409);
    }
    if (target.accountStatus !== 'connected') {
      throw new HttpException({ error: { code: 'ACCOUNT_NOT_CONNECTED', message: '当前渠道账号已断开' } }, 409);
    }

    if (target.upstreamPostId && target.provider !== 'x') {
      const replies = await this.fetchRepliesPages(target, parent.externalCommentId, AbortSignal.timeout(MANUAL_UPSTREAM_TIMEOUT_MS));
      if (replies.length > 0) {
        await tenantWrite.run(actor, async (client) => {
          await this.repository.upsertComments({
            workspaceId: target.workspaceId,
            taskId: target.taskId,
            provider: target.provider,
            comments: replies,
            source: 'poll',
            expectedIdentity: target,
          }, client);
        }, access);
      }
    }

    return this.getComments(actor.workspaceId, taskId, { parentCommentId: commentId, includeHidden: true, limit: 50 });
  }

  /**
   * 同源 POST 按需拉取 X 互动详情（liking_users / reposted_by / quote_posts），带 6h 缓存 + 原子 X 预算预留/结算 + 双阶段鉴权。
   * S-137：传入 cursor 时按需拉取下一页并追加去重，仍严格计入 X 小时次数上限与日读费用上限。
   */
  async syncXEngagements(
    actor: ChannelWriteActor,
    taskId: string,
    kind: XEngagementKind,
    options?: Readonly<{ cursor?: string }>,
  ): Promise<{
    kind: XEngagementKind;
    data: unknown[];
    cachedAt: string | null;
    nextSyncAllowedAt: string | null;
    fromCache: boolean;
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    const requestedCursor = options?.cursor?.trim() || undefined;
    if (requestedCursor && (requestedCursor.length > 256 || /[\x00-\x1f\x7f]/.test(requestedCursor))) {
      throw new HttpException({ error: { code: 'X_ENGAGEMENT_CURSOR_INVALID', message: '分页游标格式无效' } }, 400);
    }
    if (!this.client) throw serviceUnavailable('ENGAGEMENT_UPSTREAM_NOT_CONFIGURED', '社媒数据同步尚未配置');
    const tenantWrite = this.requireTenantWrite();
    const access = {
      requireAdmin: false,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const target = await tenantWrite.run(actor, async (client) => {
      return this.repository.getSyncTarget(actor.workspaceId, taskId, client);
    }, access);
    if (!target || target.provider !== 'x') {
      throw notFound('PUBLISH_TASK_NOT_FOUND', '未找到对应的 X 发布记录');
    }
    if (target.isDeleted) {
      throw new HttpException({
        error: { code: 'PUBLISH_POST_DELETED', message: '该帖子已从平台删除，已停止数据同步' },
      }, 409);
    }
    requireConnectedTarget(target);
    if (!target.upstreamPostId) {
      return { kind, data: [], cachedAt: null, nextSyncAllowedAt: null, fromCache: true, nextCursor: null, hasMore: false };
    }

    const cached = readCachedXEngagementBucket(target, kind);
    // 仅接受与本地已缓存下一页游标完全一致的续页请求，拒绝伪造或已失效游标消耗上游配额。
    if (requestedCursor && (!cached.nextCursor || requestedCursor !== cached.nextCursor)) {
      throw new HttpException(
        { error: { code: 'X_ENGAGEMENT_CURSOR_INVALID', message: '分页游标已失效或与当前缓存页不匹配，请重新加载第一页' } },
        400,
      );
    }
    const isFresh = Boolean(
      !requestedCursor
      && cached.items !== null
      && cached.cachedAt
      && (Date.now() - cached.cachedAt.getTime()) < X_ENGAGEMENTS_CACHE_TTL_MS,
    );
    if (isFresh && cached.items && cached.cachedAt) {
      return {
        kind,
        data: cached.items,
        cachedAt: cached.cachedAt.toISOString(),
        nextSyncAllowedAt: new Date(cached.cachedAt.getTime() + X_ENGAGEMENTS_CACHE_TTL_MS).toISOString(),
        fromCache: true,
        nextCursor: cached.nextCursor,
        hasMore: cached.nextCursor !== null,
      };
    }

    const xHourlyScope = xWorkspaceHourlyScope(actor.workspaceId, new Date());
    const xHourlyReserved = await this.repository.reserveQuota(xHourlyScope, 1, X_WORKSPACE_HOURLY_MANUAL_LIMIT);
    if (!xHourlyReserved) {
      const retryAfterSec = secondsUntilNextUtcHour(new Date());
      throw new HttpException({
        error: {
          code: 'X_MANUAL_REFRESH_LIMIT',
          message: '当前工作空间本小时 X 手动查询次数已达上限，请稍后再试',
          retryAfterSec,
        },
      }, 429);
    }

    const reserved = await this.repository.reserveQuota(X_READ_QUOTA_SCOPE, X_ENGAGEMENTS_RESERVE_USD, this.xDailyReadSoftLimitUsd);
    if (!reserved) {
      await this.repository.settleQuota(xHourlyScope, 1, 0, X_WORKSPACE_HOURLY_MANUAL_LIMIT).catch(() => undefined);
      return {
        kind,
        data: cached.items ?? [],
        cachedAt: cached.cachedAt ? cached.cachedAt.toISOString() : null,
        nextSyncAllowedAt: nextUtcMidnight(new Date()).toISOString(),
        fromCache: true,
        nextCursor: cached.nextCursor,
        hasMore: cached.nextCursor !== null,
      };
    }

    let settled = false;
    let hourlySettled = false;
    try {
      const res = await this.client.getXEngagements({
        user: target.upstreamProfileUsername,
        kind,
        postId: target.upstreamPostId,
        limit: X_ENGAGEMENTS_LIMIT,
        ...(requestedCursor ? { cursor: requestedCursor } : {}),
      }, AbortSignal.timeout(MANUAL_UPSTREAM_TIMEOUT_MS));

      if (res.status !== 200) {
        const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
        const pauseUntil = err.code === 'X_DAILY_READ_BUDGET' ? nextUtcMidnight(new Date()) : null;
        await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_ENGAGEMENTS_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd, pauseUntil);
        await this.repository.settleQuota(xHourlyScope, 1, 0, X_WORKSPACE_HOURLY_MANUAL_LIMIT).catch(() => undefined);
        settled = true;
        hourlySettled = true;
        if (err.code === 'X_DAILY_READ_BUDGET') {
          return {
            kind,
            data: cached.items ?? [],
            cachedAt: cached.cachedAt ? cached.cachedAt.toISOString() : null,
            nextSyncAllowedAt: nextUtcMidnight(new Date()).toISOString(),
            fromCache: true,
            nextCursor: cached.nextCursor,
            hasMore: cached.nextCursor !== null,
          };
        }
        throw new HttpException({ error: { code: err.code, message: '拉取 X 互动详情失败' } }, err.status);
      }

      const billing = isRecord(res.body.billing) ? res.body.billing : null;
      const actualCost = billing && typeof billing.estimated_cost_usd === 'number' ? billing.estimated_cost_usd : 0;
      await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_ENGAGEMENTS_RESERVE_USD, actualCost, this.xDailyReadSoftLimitUsd);
      settled = true;
      hourlySettled = true;

      if (!currentEngagementResponse(target, res) || !validXPage(res.body)) throw invalidEngagementReply();
      const pageItems = Array.isArray(res.body.data) ? res.body.data : [];
      const rawNextCursor = extractXEngagementNextCursor(res.body);
      const nextCursor = rawNextCursor && rawNextCursor !== requestedCursor ? rawNextCursor : null;
      const mergedItems = requestedCursor
        ? mergeXEngagementItems(cached.items ?? [], pageItems)
        : pageItems;
      const syncedAt = new Date();
      await tenantWrite.run(actor, async (client) => {
        const current = await this.confirmSyncTarget(client, target);
        const nowCached = readCachedXEngagementBucket(current, kind);
        if (nowCached.cachedAt?.getTime() !== cached.cachedAt?.getTime() || nowCached.nextCursor !== cached.nextCursor) {
          throw new HttpException({ error: { code: 'X_ENGAGEMENT_CURSOR_INVALID', message: '互动列表已更新，请重新加载' } }, 409);
        }
        await this.repository.saveXEngagementsCache(
          actor.workspaceId,
          taskId,
          kind,
          { items: mergedItems, cachedAt: syncedAt.toISOString(), nextCursor },
          client,
        );
      }, access);
      return {
        kind,
        data: mergedItems,
        cachedAt: syncedAt.toISOString(),
        nextSyncAllowedAt: new Date(syncedAt.getTime() + X_ENGAGEMENTS_CACHE_TTL_MS).toISOString(),
        fromCache: false,
        nextCursor,
        hasMore: nextCursor !== null,
      };
    } finally {
      if (!settled) {
        await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_ENGAGEMENTS_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd).catch(() => undefined);
      }
      if (!hourlySettled) {
        await this.repository.settleQuota(xHourlyScope, 1, 0, X_WORKSPACE_HOURLY_MANUAL_LIMIT).catch(() => undefined);
      }
    }
  }

  /**
   * 后台 Worker 调用：使用带租约令牌的同步目标抓取帖子指标并更新调度状态。
   */
  async syncTaskMetrics(
    target: SyncTarget,
    options: Readonly<{ signal?: AbortSignal; rateController?: AutoRateController }> = {},
  ): Promise<SyncCallOutcome> {
    if (!this.client) return { ok: false, rateLimit: null };
    const now = new Date();
    const [presence] = await this.repository.listPresenceTargets(target.workspaceId, [target.taskId]);
    const ownedPresence = presence && target.leaseToken && presence.leaseToken === target.leaseToken
      && presence.provider === target.provider && presence.accountId === target.channelAccountId
      && presence.postId === target.upstreamPostId && presence.profile === target.upstreamProfileUsername ? presence : undefined;
    const fetchResult = await this.fetchMetricsFromUpstream(target, options.signal, options.rateController, ownedPresence);
    if (ownedPresence && 'presence' in fetchResult && fetchResult.presence?.kind === 'removed' && !options.signal?.aborted) {
      const applied = await this.repository.applyPresence(target.workspaceId, ownedPresence, fetchResult.presence);
      if (applied) {
        this.changes?.task(target.workspaceId, target.taskId);
        return { ok: true, rateLimit: fetchResult.rateLimit };
      }
    }

    if (fetchResult.kind === 'budget_paused') {
      await this.repository.markSyncFailure({
        expectedIdentity: target,
        workspaceId: target.workspaceId,
        taskId: target.taskId,
        kind: 'metrics',
        status: 'rate_limited',
        errorCode: 'X_DAILY_READ_BUDGET',
        nextRetryAt: nextUtcMidnight(now),
        leaseToken: target.leaseToken,
      });
      return { ok: false, rateLimit: null };
    }
    if (fetchResult.kind === 'error') {
      await this.handleSyncError(target, 'metrics', fetchResult.error, now, target.leaseToken);
      return { ok: false, rateLimit: fetchResult.rateLimit };
    }

    if (ownedPresence && fetchResult.presence?.kind === 'present' && fetchResult.presence.permalink
      && !ownedPresence.permalink && !options.signal?.aborted) {
      await this.repository.applyPresence(target.workspaceId, ownedPresence, fetchResult.presence);
    }
    const normalized = fetchResult.normalized;
    const ageMs = Math.max(0, now.getTime() - target.publishedAt.getTime());
    const nextSyncAt = computeNextMetricsSyncAt(target.provider, ageMs, now);
    const minCooldownMs = target.provider === 'x' ? X_MANUAL_REFRESH_COOLDOWN_MS : DEFAULT_MANUAL_REFRESH_COOLDOWN_MS;
    const cooldownUntil = normalized.nextRefreshAt && normalized.nextRefreshAt.getTime() > now.getTime() + minCooldownMs
      ? normalized.nextRefreshAt
      : new Date(now.getTime() + minCooldownMs);

    const newCommentCount = normalized.core.commentsCount ?? 0;
    const commentsGrew = newCommentCount > target.lastSyncedCommentCount;
    const canAutoSyncXReplies = target.provider !== 'x' || ageMs <= SEVEN_DAYS_MS;
    const triggerCommentsSync = commentsGrew && canAutoSyncXReplies;
    const nextCommentsFallbackAt = computeNextCommentsFallbackAt(target.provider, ageMs, now);

    const saved = await this.repository.saveMetricsSnapshot({
      workspaceId: target.workspaceId,
      taskId: target.taskId,
      provider: target.provider,
      upstreamPostId: fetchResult.postId,
      expectedIdentity: target,
      confirmedPostId: fetchResult.confirmedPostId, confirmedUrl: fetchResult.confirmedUrl,
      core: normalized.core,
      missingFields: normalized.missingFields,
      platformMetrics: normalized.platformMetrics,
      fromSnapshot: normalized.fromSnapshot,
      snapshotNotice: normalized.snapshotNotice,
      asOf: normalized.asOf,
      source: normalized.fromSnapshot ? 'snapshot_cache' : 'platform_api',
      nextSyncAt,
      cooldownUntil,
      triggerCommentsSync,
      nextCommentsFallbackAt,
      leaseToken: target.leaseToken,
    });
    if (saved) {
      this.changes?.task(target.workspaceId, target.taskId);
    } else if (target.leaseToken) {
      const stale = new UploadPostEngagementError(502, 'UPSTREAM_POST_IDENTITY_MISMATCH');
      await this.handleSyncError(target, 'metrics', stale, now, target.leaseToken);
    }
    return { ok: saved, rateLimit: fetchResult.rateLimit };
  }

  /**
   * 后台 Worker 调用：带游标续跑与租约校验的评论同步（支持多页续跑，X 翻完最后一页才推进 since_id）。
   */
  async syncTaskComments(
    target: SyncTarget,
    options: Readonly<{ signal?: AbortSignal; rateController?: AutoRateController }> = {},
  ): Promise<SyncCallOutcome> {
    if (!this.client || !target.upstreamPostId) {
      if (target.leaseToken && this.client && (target.syncStatePostId || target.temporaryPostId)) {
        await this.repository.markSyncFailure({
          expectedIdentity: target,
          workspaceId: target.workspaceId, taskId: target.taskId, kind: 'comments', status: 'error',
          errorCode: 'UPSTREAM_POST_IDENTITY_UNVERIFIED', nextRetryAt: null, leaseToken: target.leaseToken,
        });
      } else if (target.leaseToken) {
        await this.repository.releaseLease(target.workspaceId, target.taskId, target.leaseToken);
      }
      return { ok: false, rateLimit: null };
    }
    const now = new Date();
    const ageMs = Math.max(0, now.getTime() - target.publishedAt.getTime());

    if (target.provider === 'tiktok' && target.accountCapabilities.length > 0 && !target.accountCapabilities.includes('comments')) {
      await this.repository.markSyncFailure({
        expectedIdentity: target,
        workspaceId: target.workspaceId,
        taskId: target.taskId,
        kind: 'comments',
        status: 'reauth_required',
        errorCode: 'TIKTOK_RECONNECT_REQUIRED',
        nextRetryAt: null,
        leaseToken: target.leaseToken,
      });
      return { ok: false, rateLimit: null };
    }

    const fetchResult = await this.fetchCommentsPageFromUpstream(target, options.signal, options.rateController);
    if (fetchResult.kind === 'budget_paused') {
      await this.repository.markSyncFailure({
        expectedIdentity: target,
        workspaceId: target.workspaceId,
        taskId: target.taskId,
        kind: 'comments',
        status: 'rate_limited',
        errorCode: 'X_DAILY_READ_BUDGET',
        nextRetryAt: nextUtcMidnight(now),
        leaseToken: target.leaseToken,
      });
      return { ok: false, rateLimit: null };
    }
    if (fetchResult.kind === 'error') {
      await this.handleSyncError(target, 'comments', fetchResult.error, now, target.leaseToken);
      return { ok: false, rateLimit: fetchResult.rateLimit };
    }

    const hasMore = fetchResult.nextCursor !== null;
    const nextCommentsSyncAt = hasMore
      ? new Date(now.getTime() + 5_000)
      : target.provider === 'x'
        ? null
        : computeNextCommentsFallbackAt(target.provider, ageMs, now);

    const { written, applied } = await this.repository.upsertComments({
      workspaceId: target.workspaceId,
      taskId: target.taskId,
      provider: target.provider,
      comments: fetchResult.comments,
      source: 'poll',
      expectedIdentity: target,
      syncedCommentCount: hasMore ? undefined : target.metricsCommentCount ?? undefined,
      commentsCursor: fetchResult.nextCursor,
      updateCommentsCursor: true,
      xSinceReplyId: fetchResult.xSinceReplyId,
      xPendingNewestId: fetchResult.xPendingNewestId,
      updateXPendingNewestId: target.provider === 'x',
      nextCommentsSyncAt,
      updateNextCommentsSyncAt: true,
      leaseToken: target.leaseToken,
      releaseLease: true,
    });
    if (!applied) {
      if (target.leaseToken) {
        const stale = new UploadPostEngagementError(502, 'UPSTREAM_POST_IDENTITY_MISMATCH');
        await this.handleSyncError(target, 'comments', stale, now, target.leaseToken);
      }
      return { ok: false, rateLimit: fetchResult.rateLimit };
    }

    // 非 X 平台：在剩余自动调用预算内，为带有子回复的前 3 条一级评论补采二级回复（每请求计入限流预算）。
    if (target.provider !== 'x') {
      const withReplies = fetchResult.comments.filter((c) => (c.replyCount ?? 0) > 0).slice(0, 3);
      for (const parent of withReplies) {
        if (options.signal?.aborted) break;
        if (options.rateController && !options.rateController.canSpend()) break;
        const replies = await this.fetchRepliesPages(target, parent.externalCommentId, options.signal, options.rateController);
        if (replies.length > 0) {
          const replyRes = await this.repository.upsertComments({
            workspaceId: target.workspaceId,
            taskId: target.taskId,
            provider: target.provider,
            comments: replies,
            source: 'poll',
            expectedIdentity: target,
          });
          if (!replyRes.applied) break;
        }
      }
    }

    if (written > 0) this.changes?.task(target.workspaceId, target.taskId);
    return { ok: true, rateLimit: fetchResult.rateLimit };
  }

  private async fetchMetricsFromUpstream(
    target: SyncTarget,
    signal?: AbortSignal,
    rateController?: AutoRateController,
    presenceTarget?: PresenceTarget,
  ): Promise<
    | {
      kind: 'ok'; normalized: NormalizedPostAnalytics; rateLimit: UploadPostRateLimitInfo; presence?: PresenceEvidence;
      postId: string | null; confirmedPostId: boolean; confirmedUrl?: string | null; confirmedLive?: boolean;
    }
    | { kind: 'budget_paused' }
    | { kind: 'error'; error: UploadPostEngagementError; rateLimit: UploadPostRateLimitInfo | null; presence?: PresenceEvidence }
  > {
    if (!this.client) return { kind: 'error', error: new UploadPostEngagementError(503, 'ENGAGEMENT_UPSTREAM_NOT_CONFIGURED'), rateLimit: null };
    if (rateController && !rateController.canSpend()) {
      return { kind: 'error', error: new UploadPostEngagementError(429, 'LOCAL_AUTO_RATE_LIMIT', 60), rateLimit: null };
    }

    if (!matchesPublicationPostId(target.publication, target.publishedPostId ?? target.syncStatePostId)
      || (target.publishedPostId && target.syncStatePostId && target.syncStatePostId !== target.publishedPostId)) {
      return { kind: 'error', error: new UploadPostEngagementError(502, 'UPSTREAM_POST_IDENTITY_MISMATCH'), rateLimit: null };
    }

    const isX = target.provider === 'x';
    if (isX) {
      const reserved = await this.repository.reserveQuota(X_READ_QUOTA_SCOPE, X_POST_READ_RESERVE_USD, this.xDailyReadSoftLimitUsd);
      if (!reserved) return { kind: 'budget_paused' };
    }

    let settledX = !isX;
    let rateLimit: UploadPostRateLimitInfo | null = null;
    try {
      const res = await this.client.getPostAnalyticsByRequestId(target.upstreamRequestId, target.provider, signal);
      rateLimit = res.rateLimit;
      const presence = presenceTarget ? classifyAnalyticsPresence(presenceTarget, res) : undefined;

      if (res.status !== 200) {
        const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
        rateController?.consumeAndTrack(res.status, res.rateLimit, err.code);
        if (isX) {
          const pauseUntil = err.code === 'X_DAILY_READ_BUDGET' ? nextUtcMidnight(new Date()) : null;
          await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_POST_READ_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd, pauseUntil);
          settledX = true;
        }
        return { kind: 'error', error: err, rateLimit, presence };
      }
      rateController?.consumeAndTrack(res.status, res.rateLimit, null);

      const now = new Date();
      const normalized = normalizePostAnalyticsResponse(target.provider, res.fromCache ? { ...res.body, from_snapshot: true } : res.body, now);
      if (!normalized) {
        if (isX) {
          await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_POST_READ_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd);
          settledX = true;
        }
        return { kind: 'error', error: new UploadPostEngagementError(502, 'UPSTREAM_RESPONSE_INVALID'), rateLimit };
      }

      if (normalized.reauthRequired) {
        if (isX) {
          await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_POST_READ_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd);
          settledX = true;
        }
        return { kind: 'error', error: new UploadPostEngagementError(401, 'ACCOUNT_REAUTH_REQUIRED', null, true), rateLimit };
      }

      if (isX) {
        const actual = normalized.fromSnapshot ? 0 : X_POST_READ_RESERVE_USD;
        const pauseUntil = normalized.fromSnapshot && normalized.liveLimitReason === 'budget' ? nextUtcMidnight(now) : null;
        await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_POST_READ_RESERVE_USD, actual, this.xDailyReadSoftLimitUsd, pauseUntil);
        settledX = true;
      }
      const identity = resolveMetricsPostIdentity(res, {
        provider: target.provider, profile: target.upstreamProfileUsername, requestId: target.upstreamRequestId,
        publishedAt: target.publishedAt, publishedPostId: target.publishedPostId, syncPostId: target.syncStatePostId, canConfirmPostId: target.canConfirmPostId,
        publication: target.publication,
      });
      if (!identity) {
        return { kind: 'error', error: new UploadPostEngagementError(502, 'UPSTREAM_POST_IDENTITY_MISMATCH'), rateLimit };
      }
      const entry = postAnalyticsEntry(target.provider, res.body);
      const post = isRecord(res.body.post) ? res.body.post : res.body;
      const confirmedLive = presence?.kind === 'present' && !res.fromCache && !normalized.fromSnapshot
        && entry?.success === true && entry.post_metrics_source === 'platform_api'
        && (post.request_id ?? res.body.request_id ?? res.body.requestId) === target.upstreamRequestId
        && (post.profile_username ?? res.body.profile_username ?? res.body.user) === target.upstreamProfileUsername;
      return { kind: 'ok', normalized, rateLimit, presence, confirmedLive, ...identity };
    } catch (error) {
      if (!settledX) {
        await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_POST_READ_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd).catch(() => undefined);
      }
      const err = error instanceof UploadPostEngagementError
        ? error
        : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
      return { kind: 'error', error: err, rateLimit };
    }
  }

  private async fetchCommentsPageFromUpstream(
    target: SyncTarget,
    signal?: AbortSignal,
    rateController?: AutoRateController,
  ): Promise<
    | {
      kind: 'ok';
      comments: NormalizedComment[];
      nextCursor: string | null;
      xSinceReplyId?: string | null;
      xPendingNewestId?: string | null;
      rateLimit: UploadPostRateLimitInfo | null;
    }
    | { kind: 'budget_paused' }
    | { kind: 'error'; error: UploadPostEngagementError; rateLimit: UploadPostRateLimitInfo | null }
  > {
    if (!this.client || !target.upstreamPostId) {
      return { kind: 'error', error: new UploadPostEngagementError(400, 'UPSTREAM_POST_ID_MISSING'), rateLimit: null };
    }
    if (rateController && !rateController.canSpend()) {
      return { kind: 'error', error: new UploadPostEngagementError(429, 'LOCAL_AUTO_RATE_LIMIT', 60), rateLimit: null };
    }

    if (target.provider === 'x') {
      const ageMs = Math.max(0, Date.now() - target.publishedAt.getTime());
      if (ageMs > SEVEN_DAYS_MS) {
        return {
          kind: 'ok',
          comments: [],
          nextCursor: null,
          xSinceReplyId: target.xSinceReplyId,
          xPendingNewestId: null,
          rateLimit: null,
        };
      }
      const reserved = await this.repository.reserveQuota(X_READ_QUOTA_SCOPE, X_SEARCH_REPLIES_RESERVE_USD, this.xDailyReadSoftLimitUsd);
      if (!reserved) return { kind: 'budget_paused' };

      let settled = false;
      try {
        const res = await this.client.searchRecentXReplies({
          user: target.upstreamProfileUsername,
          tweetId: target.upstreamPostId,
          sinceId: target.xSinceReplyId ?? undefined,
          cursor: target.commentsCursor ?? undefined,
          limit: X_SEARCH_REPLIES_LIMIT,
        }, signal);

        if (res.status !== 200) {
          const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
          rateController?.consumeAndTrack(res.status, res.rateLimit, err.code);
          const pauseUntil = err.code === 'X_DAILY_READ_BUDGET' ? nextUtcMidnight(new Date()) : null;
          await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_SEARCH_REPLIES_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd, pauseUntil);
          settled = true;
          return { kind: 'error', error: err, rateLimit: res.rateLimit };
        }
        rateController?.consumeAndTrack(res.status, res.rateLimit, null);

        const commentTime = commentsObservation(target, res, res.body.data ?? []);
        if (!commentTime || !validXPage(res.body)
          || (Array.isArray(res.body.data) && res.body.data.some(item => isRecord(item) && item.conversation_id != null
            && item.conversation_id !== target.upstreamPostId))) {
          // The read may be billable even when its identity or payload is unusable.
          await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_SEARCH_REPLIES_RESERVE_USD,
            X_SEARCH_REPLIES_RESERVE_USD, this.xDailyReadSoftLimitUsd);
          settled = true;
          return { kind: 'error', error: new UploadPostEngagementError(502, 'UPSTREAM_RESPONSE_INVALID'), rateLimit: res.rateLimit };
        }
        const parsed = normalizeXSearchReplies(res.body, target.upstreamPostId);
        if (parsed.nextToken && parsed.nextToken === target.commentsCursor) {
          await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_SEARCH_REPLIES_RESERVE_USD, parsed.estimatedCostUsd, this.xDailyReadSoftLimitUsd);
          settled = true;
          return { kind: 'error', error: new UploadPostEngagementError(502, 'UPSTREAM_RESPONSE_INVALID'), rateLimit: res.rateLimit };
        }
        await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_SEARCH_REPLIES_RESERVE_USD, parsed.estimatedCostUsd, this.xDailyReadSoftLimitUsd);
        settled = true;

        // 仅在读完全部分页（nextToken 为 null）后才把 since_id 推进到首页面记录的 newestId，避免跨页漏拉旧回复。
        const pendingNewest = target.commentsCursor
          ? (target.xPendingNewestId ?? parsed.newestId)
          : parsed.newestId;
        const finishedAllPages = parsed.nextToken === null;
        return {
          kind: 'ok',
          comments: parsed.comments.map(item => ({ ...item, observedAt: commentTime })),
          nextCursor: parsed.nextToken,
          xSinceReplyId: finishedAllPages ? (pendingNewest ?? target.xSinceReplyId) : target.xSinceReplyId,
          xPendingNewestId: finishedAllPages ? null : pendingNewest,
          rateLimit: res.rateLimit,
        };
      } catch (error) {
        if (!settled) {
          await this.repository.settleQuota(X_READ_QUOTA_SCOPE, X_SEARCH_REPLIES_RESERVE_USD, 0, this.xDailyReadSoftLimitUsd).catch(() => undefined);
        }
        const err = error instanceof UploadPostEngagementError ? error : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
        return { kind: 'error', error: err, rateLimit: null };
      }
    }

    try {
      const res = await this.client.listComments({
        platform: target.provider,
        user: target.upstreamProfileUsername,
        postId: target.upstreamPostId,
        after: target.commentsCursor ?? undefined,
        limit: 50,
      }, signal);

      if (res.status !== 200) {
        const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
        rateController?.consumeAndTrack(res.status, res.rateLimit, err.code);
        return { kind: 'error', error: err, rateLimit: res.rateLimit };
      }
      rateController?.consumeAndTrack(res.status, res.rateLimit, null);
      const commentTime = commentsObservation(target, res, res.body.comments);
      if (!commentTime) {
        return { kind: 'error', error: new UploadPostEngagementError(502, 'UPSTREAM_RESPONSE_INVALID'), rateLimit: res.rateLimit };
      }
      const comments = normalizeUnifiedComments(target.provider, res.body.comments)
        .map(item => ({ ...item, observedAt: commentTime }));
      const nextCursor = extractNextCommentsCursor(res.body);
      if (nextCursor && nextCursor === target.commentsCursor) {
        return { kind: 'error', error: new UploadPostEngagementError(502, 'UPSTREAM_RESPONSE_INVALID'), rateLimit: res.rateLimit };
      }
      return { kind: 'ok', comments, nextCursor, rateLimit: res.rateLimit };
    } catch (error) {
      const err = error instanceof UploadPostEngagementError ? error : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
      return { kind: 'error', error: err, rateLimit: null };
    }
  }

  private async fetchRepliesPages(
    target: SyncTarget,
    parentExternalId: string,
    signal?: AbortSignal,
    rateController?: AutoRateController,
  ): Promise<NormalizedComment[]> {
    if (!this.client || !target.upstreamPostId) return [];
    const collected: NormalizedComment[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_REPLY_PAGES_PER_PARENT; page += 1) {
      if (signal?.aborted) break;
      if (rateController && !rateController.canSpend()) break;
      try {
        const res = await this.client.listComments({
          platform: target.provider,
          user: target.upstreamProfileUsername,
          postId: target.upstreamPostId,
          commentId: parentExternalId,
          after,
          limit: 50,
        }, signal);
        if (res.status !== 200) {
          const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
          rateController?.consumeAndTrack(res.status, res.rateLimit, err.code);
          break;
        }
        rateController?.consumeAndTrack(res.status, res.rateLimit, null);
        const commentTime = commentsObservation(target, res, res.body.comments, parentExternalId);
        if (!commentTime || (res.body.comment_id !== undefined && res.body.comment_id !== parentExternalId)) break;
        const batch = normalizeUnifiedComments(target.provider, res.body.comments, parentExternalId);
        collected.push(...batch.map(item => ({ ...item, observedAt: commentTime })));
        const nextCursor = extractNextCommentsCursor(res.body);
        if (!nextCursor || nextCursor === after) break;
        after = nextCursor;
      } catch {
        break;
      }
    }
    return collected;
  }

  private async handleSyncError(
    target: SyncTarget,
    kind: 'metrics' | 'comments',
    err: UploadPostEngagementError,
    now: Date,
    leaseToken: string | null,
  ): Promise<void> {
    if (err.reauthRequired) {
      await this.repository.markSyncFailure({
        expectedIdentity: target,
        workspaceId: target.workspaceId,
        taskId: target.taskId,
        kind,
        status: 'reauth_required',
        errorCode: sanitizeErrorCode(err.code),
        nextRetryAt: null,
        leaseToken,
      });
      return;
    }
    if (err.status === 404) {
      await this.repository.markSyncFailure({
        expectedIdentity: target,
        workspaceId: target.workspaceId,
        taskId: target.taskId,
        kind,
        status: 'not_found',
        errorCode: sanitizeErrorCode(err.code),
        nextRetryAt: target.provider !== 'x' && now.getTime() - target.publishedAt.getTime() < THIRTY_DAYS_MS
          ? new Date(now.getTime() + HOUR_MS) : null,
        leaseToken,
      });
      return;
    }
    if (err.code === 'X_DAILY_READ_BUDGET') {
      await this.repository.markSyncFailure({
        expectedIdentity: target,
        workspaceId: target.workspaceId,
        taskId: target.taskId,
        kind,
        status: 'rate_limited',
        errorCode: 'X_DAILY_READ_BUDGET',
        nextRetryAt: nextUtcMidnight(now),
        leaseToken,
      });
      return;
    }
    const backoffMinutes = Math.min(60, 5 * (2 ** Math.min(target.consecutiveFailures, 4)));
    const delayMs = err.retryAfterSec ? Math.max(60_000, err.retryAfterSec * 1000) : backoffMinutes * 60_000;
    await this.repository.markSyncFailure({
      expectedIdentity: target,
      workspaceId: target.workspaceId,
      taskId: target.taskId,
      kind,
      status: err.status === 429 ? 'rate_limited' : 'error',
      errorCode: sanitizeErrorCode(err.code),
      nextRetryAt: target.provider === 'x' && err.code === 'UPSTREAM_POST_IDENTITY_MISMATCH'
        ? null : new Date(now.getTime() + delayMs),
      leaseToken,
    });
    this.logger.warn(JSON.stringify({
      event: 'post_engagement.sync_failed',
      provider: target.provider,
      kind,
      errorCode: err.code,
      status: err.status,
    }));
  }

  private async confirmSyncTarget(client: PoolClient, original: SyncTarget) {
    const current = await this.repository.getSyncTarget(original.workspaceId, original.taskId, client, true);
    if (!current || current.isDeleted || current.accountStatus !== 'connected'
      || current.provider !== original.provider || current.channelAccountId !== original.channelAccountId
      || current.bindingRevision !== original.bindingRevision || current.upstreamProfileUsername !== original.upstreamProfileUsername
      || current.upstreamRequestId !== original.upstreamRequestId || current.upstreamPostId !== original.upstreamPostId) {
      throw new HttpException({ error: { code: 'UPSTREAM_POST_IDENTITY_MISMATCH', message: '账号或原帖已变化，请重新核对' } }, 409);
    }
    return current;
  }

  private requireTenantWrite(): ChannelTenantWrite {
    if (!this.tenantWrite) {
      throw serviceUnavailable('CHANNEL_TENANT_WRITE_UNAVAILABLE', '当前运行模式不支持交互写入');
    }
    return this.tenantWrite;
  }
}

export function computeNextMetricsSyncAt(provider: EngagementProvider, ageMs: number, now: Date): Date | null {
  if (ageMs > THIRTY_DAYS_MS) return null;
  if (provider === 'x') {
    if (ageMs <= DAY_MS) return new Date(now.getTime() + 4 * HOUR_MS);
    if (ageMs <= SEVEN_DAYS_MS) return new Date(now.getTime() + 48 * HOUR_MS);
    return new Date(now.getTime() + SEVEN_DAYS_MS);
  }
  if (ageMs <= 2 * HOUR_MS) return new Date(now.getTime() + 30 * 60_000);
  if (ageMs <= DAY_MS) return new Date(now.getTime() + 2 * HOUR_MS);
  if (ageMs <= SEVEN_DAYS_MS) return new Date(now.getTime() + 12 * HOUR_MS);
  const jitterMs = Math.trunc((Math.random() - 0.5) * 30 * 60_000);
  return new Date(now.getTime() + DAY_MS + jitterMs);
}

export function computeNextCommentsFallbackAt(provider: EngagementProvider, ageMs: number, now: Date): Date | null {
  if (ageMs > THIRTY_DAYS_MS) return null;
  if (provider === 'instagram' || provider === 'tiktok') {
    if (ageMs <= 2 * HOUR_MS) return new Date(now.getTime() + 2 * HOUR_MS);
    if (ageMs <= DAY_MS) return new Date(now.getTime() + 12 * HOUR_MS);
    return new Date(now.getTime() + DAY_MS);
  }
  return null;
}

function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 5));
}

function secondsUntilNextUtcHour(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1, 0, 5);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

function xWorkspaceHourlyScope(workspaceId: string, now: Date): string {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  return `upload_post:x_manual_hr:${workspaceId}:${yyyy}${mm}${dd}${hh}`;
}

/** S-137：从 X 互动列表上游响应中提取下一页游标（兼容 next_token / next_cursor / pagination）。 */
export function extractXEngagementNextCursor(body: Record<string, unknown>): string | null {
  const candidates: unknown[] = [
    body.next_cursor,
    body.nextCursor,
    body.next_token,
    isRecord(body.meta) ? body.meta.next_token : undefined,
    isRecord(body.meta) ? body.meta.next_cursor : undefined,
    isRecord(body.pagination) ? body.pagination.next_cursor : undefined,
    isRecord(body.pagination) ? body.pagination.next_token : undefined,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && trimmed.length <= 256 && !/[\x00-\x1f\x7f]/.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
}

function mergeXEngagementItems(existing: unknown[], incoming: unknown[]): unknown[] {
  const result: unknown[] = [];
  const seen = new Set<string>();
  const keyOf = (item: unknown): string => {
    if (isRecord(item)) {
      if (typeof item.id === 'string' && item.id) return `id:${item.id}`;
      if (typeof item.username === 'string' && item.username) return `u:${item.username.toLowerCase()}`;
    }
    try {
      return `raw:${JSON.stringify(item)}`;
    } catch {
      return `obj:${String(item)}`;
    }
  };
  for (const item of [...existing, ...incoming]) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function readCachedXEngagementBucket(
  target: SyncTarget,
  kind: XEngagementKind,
): { items: unknown[] | null; cachedAt: Date | null; nextCursor: string | null } {
  const raw = target.xEngagementsJson?.[kind];
  if (isRecord(raw) && Array.isArray(raw.items)) {
    const ts = typeof raw.cachedAt === 'string' ? new Date(raw.cachedAt) : target.xEngagementsCachedAt;
    const validTs = ts && !Number.isNaN(ts.getTime()) ? ts : null;
    const nextCursor = typeof raw.nextCursor === 'string' && raw.nextCursor.trim().length > 0
      ? raw.nextCursor.trim()
      : null;
    return { items: raw.items, cachedAt: validTs, nextCursor };
  }
  if (Array.isArray(raw)) {
    return { items: raw, cachedAt: target.xEngagementsCachedAt, nextCursor: null };
  }
  return { items: null, cachedAt: null, nextCursor: null };
}

function requireConnectedTarget(target: SyncTarget) {
  if (target.accountStatus !== 'connected') {
    throw new HttpException({ error: { code: 'ACCOUNT_NOT_CONNECTED', message: '当前渠道账号无法同步' } }, 409);
  }
}

function invalidEngagementReply() {
  return new HttpException({ error: { code: 'UPSTREAM_RESPONSE_INVALID', message: '未能核实本次数据，请稍后重试' } }, 502);
}

// Use the earliest measurement from the whole response. A provider may replay
// older state without an explicit cache flag. It cannot override newer local writes.
function currentEngagementResponse(target: SyncTarget, { body, status, fromCache }: UploadPostHttpResult): Date | null {
  const now = new Date();
  const observation = engagementObservation(target.provider, body, now);
  if (status !== 200 || fromCache || !observation || observation.fromSnapshot || !target.upstreamPostId
    || observation.asOf < target.publishedAt || now.getTime() - observation.asOf.getTime() > 5 * 60_000
    || contradictsIdentity({
      provider: target.provider, profile: target.upstreamProfileUsername,
      postId: target.upstreamPostId, publication: target.publication,
    }, body, target.upstreamRequestId)) return null;
  const post = isRecord(body.post) ? body.post : {};
  if (![body, post].every(scope => [scope.object_id, scope.tweet_id]
    .every(value => value == null || value === target.upstreamPostId))) return null;
  return observation.asOf;
}

function validXPage(body: Record<string, unknown>) {
  if (!Array.isArray(body.data)) return body.data == null && isRecord(body.meta) && body.meta.result_count === 0;
  return body.data.every(item => isRecord(item) && typeof item.id === 'string' && item.id.length > 0);
}

function commentsObservation(target: SyncTarget, res: UploadPostHttpResult, value: unknown, parent?: string): Date | null {
  let observedAt = currentEngagementResponse(target, res);
  if (!observedAt || !Array.isArray(value)) return null;
  for (const item of value) {
    if (!isRecord(item) || typeof (item.id ?? item.comment_id) !== 'string' || !(item.id ?? item.comment_id)) return null;
    // A comment's own ID, author and permalink do not describe the original post.
    const { id: _id, user: _user, url: _url, permalink: _permalink, permalink_url: _permalinkUrl,
      permalinkUrl: _permalinkCamel, tweet_id: _tweet, ...reference } = item;
    const time = currentEngagementResponse(target, { ...res, body: reference });
    if (!time) return null;
    if (time < observedAt) observedAt = time;
    if (parent && [item.parent_id, item.parent_comment_id, item.in_reply_to_status_id, isRecord(item.parent) ? item.parent.id : null]
      .some(raw => raw != null && raw !== parent)) return null;
  }
  return observedAt;
}

function assertUuid(value: string, code: string): void {
  if (!UUID_RE.test(value)) {
    throw new HttpException({ error: { code, message: '参数格式不合法' } }, 400);
  }
}

function notFound(code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, 404);
}

function serviceUnavailable(code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, 503);
}

function sanitizeErrorCode(code: string): string {
  const cleaned = code.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 64);
  return /^[A-Z]/.test(cleaned) ? cleaned : 'UPSTREAM_ERROR';
}
