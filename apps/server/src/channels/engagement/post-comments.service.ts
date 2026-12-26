import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { writeIntent } from '../../shared/idempotency.service.js';
import { ChannelTenantWrite, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import {
  PostEngagementRepository,
  type StoredPostComment,
  type SyncTarget,
} from './post-engagement.repository.js';
import {
  CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT,
  UploadPostEngagementClient,
  UploadPostEngagementError,
  classifyUpstreamError,
  isRecord,
  type EngagementProvider,
  type PrivateReplyButton,
} from './upload-post-engagement.client.js';

const WRITE_TIMEOUT_MS = 15_000;
const IG_DAILY_WRITE_LIMIT = 1000;
const X_DAILY_WRITE_LIMIT = 200;
const IG_PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CommentActionVerb = 'hide' | 'unhide' | 'like' | 'unlike' | 'pin' | 'unpin' | 'edit';

const PLATFORM_ALLOWED_ACTIONS: Readonly<Record<EngagementProvider, ReadonlySet<CommentActionVerb>>> = {
  facebook: new Set(['hide', 'unhide', 'like', 'unlike', 'edit']),
  instagram: new Set(['hide', 'unhide']),
  tiktok: new Set(['hide', 'unhide', 'like', 'unlike', 'pin', 'unpin']),
  x: new Set(['like', 'unlike']),
};

const MEMBER_ALLOWED_ACTIONS = new Set<CommentActionVerb>(['like', 'unlike']);

@Injectable()
export class PostCommentsService {
  constructor(
    private readonly repository: PostEngagementRepository,
    @Inject(CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT)
    private readonly client: UploadPostEngagementClient | null,
    private readonly tenantWrite: ChannelTenantWrite,
    @Optional() private readonly changes?: ChannelChanges,
  ) {}

  /**
   * 发表评论或回复评论：允许工作空间普通成员与管理员操作（`requireAdmin: false`）。
   */
  async createComment(
    actor: ChannelWriteActor,
    taskId: string,
    rawBody: unknown,
    key?: string,
  ): Promise<{ comment: StoredPostComment; delayedIndexHint: boolean }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    const client = this.requireClient();
    const { message, parentCommentId } = parseCreateCommentBody(rawBody);
    const access = {
      requireAdmin: false,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const intent = key ? writeIntent(actor.workspaceId, 'POST /api/channels/content/publish-tasks/:taskId/comments',
      actor.userId, taskId, key, { message, parentCommentId }) : null;
    const uncertain = () => conflict('COMMENT_DELIVERY_UNCERTAIN', '请刷新评论核对发送结果，勿重复发送');

    // Phase 1：受保护事务内校验租户/会话/绑定、任务状态、TikTok 能力与父评论归属。
    const prepared = await this.tenantWrite.run(actor, async (db, _binding, main) => {
      const target = await this.repository.getSyncTarget(actor.workspaceId, taskId, db);
      if (!target) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在或尚未发布成功');
      assertAccountWritable(target);
      if (!target.upstreamPostId) {
        throw conflict('UPSTREAM_POST_ID_MISSING', '帖子尚未完成平台 ID 同步，请先刷新后再回复');
      }
      if (target.provider === 'tiktok' && target.accountCapabilities.length > 0 && !target.accountCapabilities.includes('comments')) {
        throw conflict('TIKTOK_RECONNECT_REQUIRED', '当前 TikTok 账号缺少评论权限，请重新授权后再试');
      }
      let parentExternalId: string | null = null;
      if (parentCommentId) {
        const parent = await this.repository.getCommentById(actor.workspaceId, taskId, parentCommentId, db);
        if (!parent) throw notFound('COMMENT_NOT_FOUND', '要回复的评论不存在');
        parentExternalId = parent.externalCommentId;
      }
      const accountDisplayName = await this.repository.getAccountDisplayName(actor.workspaceId, target.channelAccountId, db);
      if (intent) {
        const prior = await intent.lock(main);
        if (prior) {
          if (prior.responseStatus !== 201) throw uncertain();
          return { replay: prior.responseBody as unknown as { comment: StoredPostComment; delayedIndexHint: boolean } };
        }
        // Commit before external I/O. A crash between dispatch and receipt must never allow a second send.
        await main.idempotencyRecord.create({
          data: { ...intent.data, responseStatus: 102, responseBody: { pending: true }, expiresAt: new Date('9999-12-31') },
        });
      }
      return { target, parentExternalId, accountDisplayName };
    }, access);

    if (prepared.replay) return prepared.replay;
    const { target, parentExternalId, accountDisplayName } = prepared;
    const releaseUnsent = async () => {
      if (!intent) return;
      await this.tenantWrite.run(actor, async (_db, _binding, main) => {
        await main.idempotencyRecord.delete({ where: intent.where });
      }, access);
    };
    const quota = dailyWriteQuota(target.provider, target.channelAccountId);
    let quotaReserved = false;
    if (quota) {
      try {
        quotaReserved = await this.repository.reserveQuota(quota.scopeKey, 1, quota.limit);
      } catch (error) {
        await releaseUnsent();
        throw error;
      }
      if (!quotaReserved) {
        await releaseUnsent();
        throw tooManyRequests(quota.errorCode, quota.limitMessage);
      }
    }

    // Phase 2：事务外调用 Upload-Post 写接口（Facebook / TikTok 始终带 postId）。
    let externalCommentId: string;
    try {
      const needPostId = !parentExternalId || target.provider === 'tiktok' || target.provider === 'facebook';
      const res = await client.createComment({
        platform: target.provider,
        user: target.upstreamProfileUsername,
        message,
        postId: needPostId ? target.upstreamPostId! : undefined,
        commentId: parentExternalId ?? undefined,
      }, AbortSignal.timeout(WRITE_TIMEOUT_MS));

      if (res.status !== 200 && res.status !== 201) {
        const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
        await this.refundQuotaOnFailure(quota, quotaReserved, err);
        quotaReserved = false;
        if (intent) {
          if (res.status < 400 || res.status >= 500 || res.status === 408) throw uncertain();
          await releaseUnsent();
        }
        throw upstreamHttpException(err, '发送评论失败');
      }
      externalCommentId = extractCreatedCommentId(res.body) ?? `local:${randomUUID()}`;
      quotaReserved = false;
    } catch (error) {
      if (quotaReserved) {
        await this.refundQuotaOnFailure(quota, true, error instanceof UploadPostEngagementError ? error : null);
      }
      if (error instanceof HttpException) throw error;
      if (intent) {
        if (error instanceof UploadPostEngagementError && error.code === 'UPLOAD_POST_PATH_INVALID') {
          await releaseUnsent();
          throw upstreamHttpException(error, '发送评论失败');
        }
        throw uncertain();
      }
      const err = error instanceof UploadPostEngagementError ? error : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
      throw upstreamHttpException(err, '发送评论失败');
    }

    // Phase 3：复核租户与会话有效后本地写穿并记录审计日志。
    const comment = await this.tenantWrite.run(actor, async (db, _binding, main) => {
      const inserted = await this.repository.insertLocalComment({
        workspaceId: actor.workspaceId,
        taskId,
        provider: target.provider,
        externalCommentId,
        parentExternalId,
        authorDisplayName: accountDisplayName,
        bodyText: message,
        commentedAt: new Date(),
      }, db);
      await this.repository.writeAudit(
        actor.workspaceId,
        actor.userId,
        parentExternalId ? 'publish_task.comment_replied' : 'publish_task.comment_created',
        taskId,
        'OK',
        db,
      );
      if (intent) {
        const responseBody = { comment: inserted, delayedIndexHint: target.provider === 'tiktok' };
        await main.idempotencyRecord.update({
          where: intent.where,
          data: { responseStatus: 201, responseBody: responseBody as unknown as Prisma.InputJsonValue,
            expiresAt: intent.data.expiresAt },
        });
      }
      return inserted;
    }, access);

    this.changes?.task(actor.workspaceId, taskId);
    return { comment, delayedIndexHint: target.provider === 'tiktok' };
  }

  /**
   * Instagram 评论 7 天内私信回复（Private Reply）：允许普通成员与管理员操作（`requireAdmin: false`）。
   */
  async sendPrivateReply(
    actor: ChannelWriteActor,
    taskId: string,
    commentId: string,
    rawBody: unknown,
  ): Promise<{ privateRepliedAt: string; messageId: string | null }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    assertUuid(commentId, 'COMMENT_ID_INVALID');
    const client = this.requireClient();
    const { message, buttons } = parsePrivateReplyBody(rawBody);
    const access = {
      requireAdmin: false,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const { target, comment } = await this.tenantWrite.run(actor, async (db) => {
      const t = await this.repository.getSyncTarget(actor.workspaceId, taskId, db);
      if (!t) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在或尚未发布成功');
      if (t.provider !== 'instagram') {
        throw badRequest('PRIVATE_REPLY_UNSUPPORTED', '仅 Instagram 评论支持私信回复');
      }
      assertAccountWritable(t);
      const c = await this.repository.getCommentById(actor.workspaceId, taskId, commentId, db);
      if (!c) throw notFound('COMMENT_NOT_FOUND', '评论不存在');
      if (Date.now() - c.commentedAt.getTime() > IG_PRIVATE_REPLY_WINDOW_MS) {
        throw conflict('PRIVATE_REPLY_WINDOW_EXPIRED', '该评论已超过 Instagram 7 天私信回复窗口');
      }
      return { target: t, comment: c };
    }, access);

    const quota = dailyWriteQuota('instagram', target.channelAccountId)!;
    let quotaReserved = await this.repository.reserveQuota(quota.scopeKey, 1, quota.limit);
    if (!quotaReserved) {
      throw tooManyRequests(quota.errorCode, quota.limitMessage);
    }

    let messageId: string | null = null;
    try {
      const res = await client.sendPrivateReply({
        platform: 'instagram',
        user: target.upstreamProfileUsername,
        commentId: comment.externalCommentId,
        message,
        buttons,
      }, AbortSignal.timeout(WRITE_TIMEOUT_MS));

      if (res.status !== 200 && res.status !== 201) {
        const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
        await this.refundQuotaOnFailure(quota, quotaReserved, err);
        quotaReserved = false;
        throw upstreamHttpException(err, '发送私信回复失败');
      }
      messageId = typeof res.body.message_id === 'string' ? res.body.message_id : null;
      quotaReserved = false;
    } catch (error) {
      if (quotaReserved) {
        await this.refundQuotaOnFailure(quota, true, error instanceof UploadPostEngagementError ? error : null);
      }
      if (error instanceof HttpException) throw error;
      const err = error instanceof UploadPostEngagementError ? error : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
      throw upstreamHttpException(err, '发送私信回复失败');
    }

    const privateRepliedAt = await this.tenantWrite.run(actor, async (db) => {
      const ts = await this.repository.markPrivateReplied(actor.workspaceId, taskId, commentId, db);
      await this.repository.writeAudit(actor.workspaceId, actor.userId, 'publish_task.comment_private_replied', taskId, 'OK', db);
      return ts ?? new Date().toISOString();
    }, access);

    this.changes?.task(actor.workspaceId, taskId);
    return { privateRepliedAt, messageId };
  }

  /**
   * 评论管理动作：
   * - `like` / `unlike`：普通成员与管理员均可操作；
   * - `hide` / `unhide` / `pin` / `unpin` / `edit`：仅管理员可操作。
   */
  async actOnComment(
    actor: ChannelWriteActor,
    taskId: string,
    commentId: string,
    rawBody: unknown,
  ): Promise<{ comment: StoredPostComment }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    assertUuid(commentId, 'COMMENT_ID_INVALID');
    const client = this.requireClient();
    const { action, message } = parseCommentActionBody(rawBody);
    const requireAdmin = !MEMBER_ALLOWED_ACTIONS.has(action);
    const access = {
      requireAdmin,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const { target, comment } = await this.tenantWrite.run(actor, async (db) => {
      const t = await this.repository.getSyncTarget(actor.workspaceId, taskId, db);
      if (!t) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在或尚未发布成功');
      assertAccountWritable(t);
      if (!PLATFORM_ALLOWED_ACTIONS[t.provider].has(action)) {
        throw badRequest('COMMENT_ACTION_UNSUPPORTED', `当前平台不支持 ${action} 评论操作`);
      }
      if (t.provider === 'tiktok' && t.accountCapabilities.length > 0 && !t.accountCapabilities.includes('comments')) {
        throw conflict('TIKTOK_RECONNECT_REQUIRED', '当前 TikTok 账号缺少评论管理权限，请重新授权后再试');
      }
      const c = await this.repository.getCommentById(actor.workspaceId, taskId, commentId, db);
      if (!c) throw notFound('COMMENT_NOT_FOUND', '评论不存在');
      return { target: t, comment: c };
    }, access);

    const quota = target.provider === 'x' ? dailyWriteQuota('x', target.channelAccountId) : null;
    let quotaReserved = false;
    if (quota) {
      quotaReserved = await this.repository.reserveQuota(quota.scopeKey, 1, quota.limit);
      if (!quotaReserved) throw tooManyRequests(quota.errorCode, quota.limitMessage);
    }

    try {
      const needPostId = (target.provider === 'tiktok' && ['hide', 'unhide', 'pin', 'unpin'].includes(action))
        || (target.provider === 'facebook' && ['hide', 'unhide'].includes(action));
      if (needPostId && !target.upstreamPostId) {
        if (quotaReserved) {
          await this.refundQuotaOnFailure(quota, true, null);
          quotaReserved = false;
        }
        throw conflict('UPSTREAM_POST_ID_MISSING', '帖子尚未完成平台 ID 同步，请先刷新后再操作');
      }
      const res = await client.moderateComment({
        platform: target.provider,
        user: target.upstreamProfileUsername,
        action,
        commentId: comment.externalCommentId,
        postId: needPostId ? target.upstreamPostId! : undefined,
        message: action === 'edit' ? message : undefined,
      }, AbortSignal.timeout(WRITE_TIMEOUT_MS));

      if (res.status !== 200 && res.status !== 201) {
        const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
        await this.refundQuotaOnFailure(quota, quotaReserved, err);
        quotaReserved = false;
        throw upstreamHttpException(err, '执行评论操作失败');
      }
      quotaReserved = false;
    } catch (error) {
      if (quotaReserved) {
        await this.refundQuotaOnFailure(quota, true, error instanceof UploadPostEngagementError ? error : null);
      }
      if (error instanceof HttpException) throw error;
      const err = error instanceof UploadPostEngagementError ? error : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
      throw upstreamHttpException(err, '执行评论操作失败');
    }

    const updated = await this.tenantWrite.run(actor, async (db) => {
      const row = await this.repository.applyCommentActionLocal(actor.workspaceId, taskId, commentId, action, message, db);
      await this.repository.writeAudit(actor.workspaceId, actor.userId, `publish_task.comment_${action}`, taskId, 'OK', db);
      return row;
    }, access);
    if (!updated) throw notFound('COMMENT_NOT_FOUND', '评论不存在');

    this.changes?.task(actor.workspaceId, taskId);
    return { comment: updated };
  }

  /**
   * Instagram 帖子评论区总开关（`enable_comments` / `disable_comments`）：仅管理员可操作。
   */
  async updateCommentSettings(
    actor: ChannelWriteActor,
    taskId: string,
    rawBody: unknown,
  ): Promise<{ commentsEnabled: boolean }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    const client = this.requireClient();
    if (!isRecord(rawBody) || typeof rawBody.enabled !== 'boolean') {
      throw badRequest('VALIDATION_ERROR', 'enabled 必须为布尔值');
    }
    const enabled = rawBody.enabled;
    const access = {
      requireAdmin: true,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const target = await this.tenantWrite.run(actor, async (db) => {
      const t = await this.repository.getSyncTarget(actor.workspaceId, taskId, db);
      if (!t) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在或尚未发布成功');
      if (t.provider !== 'instagram') {
        throw badRequest('COMMENT_SETTINGS_UNSUPPORTED', '仅 Instagram 帖子支持开关评论区');
      }
      assertAccountWritable(t);
      if (!t.upstreamPostId) {
        throw conflict('UPSTREAM_POST_ID_MISSING', '帖子尚未完成平台 ID 同步，请先刷新后再操作');
      }
      return t;
    }, access);

    try {
      const res = await client.moderateComment({
        platform: 'instagram',
        user: target.upstreamProfileUsername,
        action: enabled ? 'enable_comments' : 'disable_comments',
        postId: target.upstreamPostId!,
      }, AbortSignal.timeout(WRITE_TIMEOUT_MS));
      if (res.status !== 200 && res.status !== 201) {
        throw upstreamHttpException(classifyUpstreamError(res.status, res.body, res.rateLimit), '更新评论区设置失败');
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const err = error instanceof UploadPostEngagementError ? error : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
      throw upstreamHttpException(err, '更新评论区设置失败');
    }

    await this.tenantWrite.run(actor, async (db) => {
      await this.repository.updatePostCommentsEnabledLocal(actor.workspaceId, taskId, enabled, db);
      await this.repository.writeAudit(
        actor.workspaceId,
        actor.userId,
        enabled ? 'publish_task.comments_enabled' : 'publish_task.comments_disabled',
        taskId,
        'OK',
        db,
      );
    }, access);

    this.changes?.task(actor.workspaceId, taskId);
    return { commentsEnabled: enabled };
  }

  /**
   * 删除评论：仅管理员可操作。Facebook 传 `post_id` 确保多 Page 准确解析。
   */
  async deleteComment(actor: ChannelWriteActor, taskId: string, commentId: string): Promise<{ deleted: true }> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    assertUuid(commentId, 'COMMENT_ID_INVALID');
    const client = this.requireClient();
    const access = {
      requireAdmin: true,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };

    const { target, comment } = await this.tenantWrite.run(actor, async (db) => {
      const t = await this.repository.getSyncTarget(actor.workspaceId, taskId, db);
      if (!t) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在或尚未发布成功');
      assertAccountWritable(t);
      const c = await this.repository.getCommentById(actor.workspaceId, taskId, commentId, db);
      if (!c) throw notFound('COMMENT_NOT_FOUND', '评论不存在');
      return { target: t, comment: c };
    }, access);

    const quota = target.provider === 'x' ? dailyWriteQuota('x', target.channelAccountId) : null;
    let quotaReserved = false;
    if (quota) {
      quotaReserved = await this.repository.reserveQuota(quota.scopeKey, 1, quota.limit);
      if (!quotaReserved) throw tooManyRequests(quota.errorCode, quota.limitMessage);
    }

    try {
      const res = await client.deleteComment({
        platform: target.provider,
        user: target.upstreamProfileUsername,
        commentId: comment.externalCommentId,
        postId: target.provider === 'facebook' ? (target.upstreamPostId ?? undefined) : undefined,
      }, AbortSignal.timeout(WRITE_TIMEOUT_MS));

      if (res.status !== 200 && res.status !== 204) {
        const err = classifyUpstreamError(res.status, res.body, res.rateLimit);
        await this.refundQuotaOnFailure(quota, quotaReserved, err);
        quotaReserved = false;
        throw upstreamHttpException(err, '删除评论失败');
      }
      quotaReserved = false;
    } catch (error) {
      if (quotaReserved) {
        await this.refundQuotaOnFailure(quota, true, error instanceof UploadPostEngagementError ? error : null);
      }
      if (error instanceof HttpException) throw error;
      const err = error instanceof UploadPostEngagementError ? error : new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
      throw upstreamHttpException(err, '删除评论失败');
    }

    await this.tenantWrite.run(actor, async (db) => {
      await this.repository.softDeleteCommentLocal(actor.workspaceId, taskId, commentId, db);
      await this.repository.writeAudit(actor.workspaceId, actor.userId, 'publish_task.comment_deleted', taskId, 'OK', db);
    }, access);

    this.changes?.task(actor.workspaceId, taskId);
    return { deleted: true };
  }

  private requireClient(): UploadPostEngagementClient {
    if (!this.client) {
      throw new HttpException({ error: { code: 'ENGAGEMENT_UPSTREAM_NOT_CONFIGURED', message: '社媒评论接口尚未配置' } }, 503);
    }
    return this.client;
  }

  private async refundQuotaOnFailure(
    quota: DailyWriteQuotaConfig | null,
    reserved: boolean,
    err: UploadPostEngagementError | null,
  ): Promise<void> {
    if (!quota || !reserved) return;
    const isDailyLimit = err?.code === 'INSTAGRAM_DAILY_WRITE_LIMIT' || err?.code === 'X_DAILY_WRITE_LIMIT';
    const pauseUntil = isDailyLimit ? nextUtcMidnight(new Date()) : null;
    await this.repository.settleQuota(quota.scopeKey, 1, 0, quota.limit, pauseUntil).catch(() => undefined);
  }
}

interface DailyWriteQuotaConfig {
  readonly scopeKey: string;
  readonly limit: number;
  readonly errorCode: string;
  readonly limitMessage: string;
}

function dailyWriteQuota(provider: EngagementProvider, channelAccountId: string): DailyWriteQuotaConfig | null {
  if (provider === 'instagram') {
    return {
      scopeKey: `upload_post:ig_write:${channelAccountId}`,
      limit: IG_DAILY_WRITE_LIMIT,
      errorCode: 'INSTAGRAM_DAILY_WRITE_LIMIT',
      limitMessage: '今日该 Instagram 账号评论/私信回复次数已达上限（1,000 次/日）',
    };
  }
  if (provider === 'x') {
    return {
      scopeKey: `upload_post:x_write:${channelAccountId}`,
      limit: X_DAILY_WRITE_LIMIT,
      errorCode: 'X_DAILY_WRITE_LIMIT',
      limitMessage: '今日该 X 账号互动写入次数已达上限（200 次/日）',
    };
  }
  return null;
}

function assertAccountWritable(target: SyncTarget): void {
  if (target.isDeleted) {
    throw conflict('PUBLISH_POST_DELETED', '该帖子已从平台删除，已停止评论互动');
  }
  if (target.accountStatus !== 'connected') {
    throw conflict('ACCOUNT_NOT_CONNECTED', '目标社媒账号当前未连接，请先在渠道设置中恢复授权');
  }
}

function parseCreateCommentBody(raw: unknown): { message: string; parentCommentId: string | null } {
  if (!isRecord(raw)) throw badRequest('VALIDATION_ERROR', '请求体必须是 JSON 对象');
  const message = typeof raw.message === 'string' ? raw.message.trim() : '';
  if (!message || message.length > 2000) {
    throw badRequest('VALIDATION_ERROR', '评论内容需为 1–2000 字的非空文本');
  }
  let parentCommentId: string | null = null;
  if (raw.parentCommentId !== undefined && raw.parentCommentId !== null && raw.parentCommentId !== '') {
    if (typeof raw.parentCommentId !== 'string' || !UUID_RE.test(raw.parentCommentId)) {
      throw badRequest('COMMENT_ID_INVALID', 'parentCommentId 格式不合法');
    }
    parentCommentId = raw.parentCommentId;
  }
  return { message, parentCommentId };
}

function parsePrivateReplyBody(raw: unknown): { message: string; buttons?: PrivateReplyButton[] } {
  if (!isRecord(raw)) throw badRequest('VALIDATION_ERROR', '请求体必须是 JSON 对象');
  const message = typeof raw.message === 'string' ? raw.message.trim() : '';
  if (!message || message.length > 1000) {
    throw badRequest('VALIDATION_ERROR', '私信回复内容需为 1–1000 字的非空文本');
  }
  if (raw.buttons === undefined) return { message };
  if (!Array.isArray(raw.buttons) || raw.buttons.length > 3) {
    throw badRequest('VALIDATION_ERROR', 'Instagram 私信按钮最多 3 个');
  }
  const buttons: PrivateReplyButton[] = [];
  for (const item of raw.buttons) {
    if (!isRecord(item)) throw badRequest('VALIDATION_ERROR', '按钮项格式不合法');
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
    if (!title || title.length > 20) {
      throw badRequest('VALIDATION_ERROR', '按钮标题需为 1–20 个字符');
    }
    const parsed = URL.parse(rawUrl);
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password || rawUrl.length > 2048) {
      throw badRequest('VALIDATION_ERROR', '按钮链接必须是合法的 http/https 地址');
    }
    buttons.push({ title, url: parsed.toString() });
  }
  return { message, buttons: buttons.length > 0 ? buttons : undefined };
}

function parseCommentActionBody(raw: unknown): { action: CommentActionVerb; message?: string } {
  if (!isRecord(raw) || typeof raw.action !== 'string') {
    throw badRequest('VALIDATION_ERROR', '缺少评论操作类型 action');
  }
  const action = raw.action as CommentActionVerb;
  const validActions: ReadonlySet<string> = new Set(['hide', 'unhide', 'like', 'unlike', 'pin', 'unpin', 'edit']);
  if (!validActions.has(action)) {
    throw badRequest('COMMENT_ACTION_UNSUPPORTED', '不支持的评论操作类型');
  }
  if (action === 'edit') {
    const message = typeof raw.message === 'string' ? raw.message.trim() : '';
    if (!message || message.length > 2000) {
      throw badRequest('VALIDATION_ERROR', '编辑后的评论内容需为 1–2000 字的非空文本');
    }
    return { action, message };
  }
  return { action };
}

function extractCreatedCommentId(body: Readonly<Record<string, unknown>>): string | null {
  for (const key of ['id', 'comment_id', 'reply_id', 'tweet_id']) {
    if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim();
  }
  if (isRecord(body.comment) && typeof body.comment.id === 'string' && body.comment.id.trim()) {
    return body.comment.id.trim();
  }
  if (isRecord(body.data) && typeof body.data.id === 'string' && body.data.id.trim()) {
    return body.data.id.trim();
  }
  return null;
}

function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 5));
}

function assertUuid(value: string, code: string): void {
  if (!UUID_RE.test(value)) throw badRequest(code, '参数格式不合法');
}

function badRequest(code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, 400);
}

function notFound(code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, 404);
}

function conflict(code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, 409);
}

function tooManyRequests(code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, 429);
}

function upstreamHttpException(err: UploadPostEngagementError, fallbackMessage: string): HttpException {
  return new HttpException({ error: { code: err.code, message: fallbackMessage } }, err.status);
}
