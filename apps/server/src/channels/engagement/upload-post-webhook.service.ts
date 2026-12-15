import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'node:http';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { computeNextCommentsFallbackAt, computeNextMetricsSyncAt } from './post-analytics.service.js';
import { PostEngagementRepository } from './post-engagement.repository.js';
import {
  normalizeMetricsObject,
  parseTimestamp,
  type NormalizedComment,
} from './post-metrics.normalizer.js';
import { isRecord, type EngagementProvider } from './upload-post-engagement.client.js';

const MAX_TIMESTAMP_DRIFT_SECONDS = 300;
const SUPPORTED_PROVIDERS = new Set<EngagementProvider>(['facebook', 'instagram', 'tiktok', 'x']);

@Injectable()
export class UploadPostWebhookService {
  private readonly logger = new Logger(UploadPostWebhookService.name);
  private readonly secret: string | undefined;

  constructor(
    private readonly repository: PostEngagementRepository,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
    @Optional() private readonly changes?: ChannelChanges,
  ) {
    this.secret = config.uploadPost.webhookSecret;
  }

  async handle(rawBody: Buffer, headers: IncomingHttpHeaders): Promise<{ status: string }> {
    if (!this.secret) {
      throw new HttpException({ error: { code: 'WEBHOOK_NOT_CONFIGURED', message: 'Webhook 未配置' } }, 503);
    }
    this.verifySignature(rawBody, headers);

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new HttpException({ error: { code: 'WEBHOOK_JSON_INVALID', message: '回调体不是合法 JSON' } }, 400);
    }
    if (!isRecord(payload)) {
      throw new HttpException({ error: { code: 'WEBHOOK_PAYLOAD_INVALID', message: '回调体格式不合法' } }, 400);
    }

    // 事件类型仅取自已覆盖 HMAC 签名的正文，不信任签名范围外的未认证请求头。
    const event = asString(payload.event);
    const platformRaw = asString(payload.platform);
    if (!event || !platformRaw || !SUPPORTED_PROVIDERS.has(platformRaw as EngagementProvider)) {
      return { status: 'ignored' };
    }
    const provider = platformRaw as EngagementProvider;
    const bodyHash = createHash('sha256').update(rawBody).digest('hex');
    const rawDeliveryId = headerValue(headers['x-upload-post-delivery']);
    // 将投递 ID 与已签名正文摘要绑定，既防未认证头篡改碰撞，也在缺省 delivery ID 时保持确定性去重。
    const eventId = rawDeliveryId ? `${rawDeliveryId.slice(0, 96)}:${bodyHash.slice(0, 16)}` : `sha256:${bodyHash}`;

    if (event === 'post_analytics_updated') {
      return this.handlePostAnalyticsUpdated(provider, payload, eventId);
    }
    if (event === 'comment_received') {
      return this.handleCommentReceived(provider, payload, eventId);
    }
    if (event === 'social_account_reauth_required') {
      return this.handleAccountReauthRequired(provider, payload, eventId);
    }
    return { status: 'ignored' };
  }

  private verifySignature(rawBody: Buffer, headers: IncomingHttpHeaders): void {
    const timestampRaw = headerValue(headers['x-upload-post-timestamp']);
    const signatureRaw = headerValue(headers['x-upload-post-signature']);
    if (!timestampRaw || !/^\d{9,12}$/.test(timestampRaw)) {
      throw new HttpException({ error: { code: 'WEBHOOK_TIMESTAMP_INVALID', message: '缺少或非法的时间戳' } }, 400);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - Number(timestampRaw)) > MAX_TIMESTAMP_DRIFT_SECONDS) {
      throw new HttpException({ error: { code: 'WEBHOOK_TIMESTAMP_EXPIRED', message: '回调时间戳超出允许窗口' } }, 400);
    }
    if (!signatureRaw || !signatureRaw.startsWith('sha256=')) {
      throw new HttpException({ error: { code: 'WEBHOOK_SIGNATURE_MISSING', message: '缺少回调签名' } }, 401);
    }
    const providedHex = signatureRaw.slice('sha256='.length).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(providedHex)) {
      throw new HttpException({ error: { code: 'WEBHOOK_SIGNATURE_INVALID', message: '回调签名格式非法' } }, 401);
    }
    const expectedHex = createHmac('sha256', this.secret!)
      .update(`${timestampRaw}.`)
      .update(rawBody)
      .digest('hex');
    const ok = timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
    if (!ok) {
      throw new HttpException({ error: { code: 'WEBHOOK_SIGNATURE_INVALID', message: '回调验签失败' } }, 401);
    }
  }

  private async handlePostAnalyticsUpdated(
    provider: EngagementProvider,
    payload: Record<string, unknown>,
    eventId: string,
  ): Promise<{ status: string }> {
    const upstreamPostId = asString(payload.platform_post_id);
    const profileUsername = asString(payload.profile_username ?? payload.user);
    const rawMetrics = isRecord(payload.metrics) ? payload.metrics : null;
    if (!upstreamPostId || !profileUsername || !rawMetrics) return { status: 'ignored' };

    const owner = await this.resolveTaskOwner(provider, upstreamPostId, profileUsername);
    if (!owner) return { status: 'ignored' };

    const target = await this.repository.getSyncTarget(owner.workspaceId, owner.taskId);
    if (!target || target.isDeleted) return { status: 'ignored' };

    const now = new Date();
    const asOf = parseTimestamp(payload.as_of ?? payload.created_at) ?? now;
    const normalized = normalizeMetricsObject(provider, rawMetrics);
    const ageMs = Math.max(0, now.getTime() - target.publishedAt.getTime());
    const newCommentCount = normalized.core.commentsCount ?? 0;
    const triggerCommentsSync = newCommentCount > target.lastSyncedCommentCount
      && (provider !== 'x' || ageMs <= 7 * 24 * 60 * 60 * 1000);

    const status = await this.repository.applyWebhookAnalytics({
      workspaceId: target.workspaceId,
      taskId: target.taskId,
      provider,
      eventId,
      upstreamPostId,
      core: normalized.core,
      missingFields: normalized.missingFields,
      platformMetrics: normalized.platformMetrics,
      asOf,
      nextSyncAt: computeNextMetricsSyncAt(provider, ageMs, now),
      triggerCommentsSync,
      nextCommentsFallbackAt: computeNextCommentsFallbackAt(provider, ageMs, now),
    });
    if (status === 'processed') {
      this.changes?.task(target.workspaceId, target.taskId);
    }
    return { status };
  }

  private async handleCommentReceived(
    provider: EngagementProvider,
    payload: Record<string, unknown>,
    eventId: string,
  ): Promise<{ status: string }> {
    const postObj = isRecord(payload.post) ? payload.post : null;
    const commentObj = isRecord(payload.comment) ? payload.comment : null;
    const upstreamPostId = postObj ? asString(postObj.id) : null;
    const profileUsername = asString(payload.profile_username ?? payload.user);
    const externalCommentId = commentObj ? asString(commentObj.id) : null;
    if (!upstreamPostId || !profileUsername || !commentObj || !externalCommentId) return { status: 'ignored' };

    const owner = await this.resolveTaskOwner(provider, upstreamPostId, profileUsername);
    if (!owner) return { status: 'ignored' };

    const from = isRecord(commentObj.from) ? commentObj.from : null;
    const username = from ? asString(from.username) : null;
    const comment: NormalizedComment = {
      externalCommentId,
      parentExternalId: asString(commentObj.parent_id),
      authorExternalId: from ? asString(from.id) : null,
      authorHandle: username,
      authorDisplayName: (from ? asString(from.name) : null) ?? username,
      authorAvatarUrl: null,
      bodyText: typeof commentObj.text === 'string' ? commentObj.text : '',
      likeCount: 0,
      replyCount: 0,
      isHidden: false,
      isPinned: false,
      commentedAt: parseTimestamp(payload.timestamp ?? payload.created_at) ?? new Date(),
      platformExtra: {},
    };

    const status = await this.repository.applyWebhookComment({
      workspaceId: owner.workspaceId,
      taskId: owner.taskId,
      provider,
      eventId,
      comment,
    });
    if (status === 'processed') {
      this.changes?.task(owner.workspaceId, owner.taskId);
    }
    return { status };
  }

  private async handleAccountReauthRequired(
    provider: EngagementProvider,
    payload: Record<string, unknown>,
    eventId: string,
  ): Promise<{ status: string }> {
    const profileUsername = asString(payload.profile_username ?? payload.user);
    if (!profileUsername) return { status: 'ignored' };

    const result = await this.repository.applyWebhookReauthRequired(profileUsername, provider, eventId);
    for (const account of result.affected) {
      this.changes?.account(account.workspaceId, {
        id: account.accountId,
        connectionStatus: 'action_required',
        resourceVersion: account.resourceVersion,
      });
    }
    if (result.status === 'processed') {
      this.logger.warn(JSON.stringify({
        event: 'upload_post_webhook.reauth_required',
        provider,
        affectedCount: result.affected.length,
      }));
    }
    return { status: result.status };
  }

  /**
   * 定位帖子归属任务；若刚发布尚未完成 Worker 补建，立即按 profile 定向补建一次。
   * 若仍未索引但该活跃 profile 近 24 小时存在未落库平台帖子 ID 的任务，则返回 503 让 Upload-Post 按退避重试。
   */
  private async resolveTaskOwner(
    provider: EngagementProvider,
    upstreamPostId: string,
    profileUsername: string,
  ): Promise<{ workspaceId: string; taskId: string; channelAccountId: string } | null> {
    let owner = await this.repository.findTaskByUpstreamPost(provider, upstreamPostId, profileUsername);
    if (owner) return owner;

    const backfilled = await this.repository.backfillMissingSyncStatesForProfile(profileUsername, 20);
    if (backfilled > 0) {
      owner = await this.repository.findTaskByUpstreamPost(provider, upstreamPostId, profileUsername);
      if (owner) return owner;
    }

    if (await this.repository.hasRecentUnindexedTaskForProfile(profileUsername, provider)) {
      throw new HttpException({
        error: { code: 'WEBHOOK_TARGET_NOT_READY', message: '目标发布记录尚未完成平台帖子 ID 回填，请稍后重试' },
      }, 503);
    }
    return null;
  }
}

function headerValue(raw: string | string[] | undefined): string | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function asString(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}
