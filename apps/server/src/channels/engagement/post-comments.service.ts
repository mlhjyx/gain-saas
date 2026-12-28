import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  completeCommentSend, releasePendingRecord, requireSendKey, reserveCommentSend, reserveInteraction, unconfirmed,
  type CommentSendReceipt, type SendRecord,
} from './comment-send-record.js';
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
  type UploadPostEngagementError,
  classifyUpstreamError,
  isRecord,
  type EngagementProvider,
  type PrivateReplyButton,
  type UploadPostHttpResult,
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

type WriteComment = NonNullable<Awaited<ReturnType<PostEngagementRepository['getCommentById']>>>;
type Interaction =
  | { kind: 'create'; key: string; commentId: string | null; message: string }
  | { kind: 'private'; key: string; commentId: string; message: string; buttons?: PrivateReplyButton[] }
  | { kind: 'moderate'; commentId: string; action: CommentActionVerb; message?: string }
  | { kind: 'settings'; commentId: null; action: 'enable_comments' | 'disable_comments' }
  | { kind: 'delete'; commentId: string };

interface WriteContext {
  target: SyncTarget;
  comment: WriteComment | null;
}

@Injectable()
export class PostCommentsService {
  constructor(
    private readonly repository: PostEngagementRepository,
    @Inject(CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT)
    private readonly client: UploadPostEngagementClient | null,
    private readonly tenantWrite: ChannelTenantWrite,
    @Optional() private readonly changes?: ChannelChanges,
  ) {}

  async createComment(
    actor: ChannelWriteActor, taskId: string, rawBody: unknown, rawKey?: string,
  ): Promise<{ comment: StoredPostComment; delayedIndexHint: boolean }> {
    const { message, parentCommentId } = parseCreateCommentBody(rawBody);
    return this.write(actor, taskId, { kind: 'create', key: requireSendKey(rawKey), commentId: parentCommentId, message }, {
      requireAdmin: false,
      audit: parentCommentId ? 'publish_task.comment_replied' : 'publish_task.comment_created',
      replay: async (db, { target, comment: parent }, receipt) => {
        if (receipt.kind !== 'create') throw unconfirmed();
        const comment = await this.repository.getStoredCommentById(actor.workspaceId, taskId, receipt.id, db);
        if (!comment || comment.id !== receipt.id || comment.taskId !== target.taskId || !comment.isOwnComment || comment.provider !== target.provider
          || comment.externalCommentId !== receipt.externalCommentId
          || comment.parentExternalId !== (parent?.externalCommentId ?? null)) throw unconfirmed();
        return { comment, delayedIndexHint: target.provider === 'tiktok' };
      },
    }, async (db, { target, comment: parent }, externalCommentId, record) => {
      if (!record || !externalCommentId) throw unconfirmed();
      const authorDisplayName = await this.repository.getAccountDisplayName(actor.workspaceId, target.channelAccountId, db);
      const comment = await this.repository.insertLocalComment({
        workspaceId: actor.workspaceId,
        taskId,
        provider: target.provider,
        externalCommentId,
        parentExternalId: parent?.externalCommentId ?? null,
        authorDisplayName,
        bodyText: message,
        commentedAt: new Date(),
      }, db);
      if (!comment.isOwnComment || comment.externalCommentId !== externalCommentId || comment.parentExternalId !== (parent?.externalCommentId ?? null)
        || comment.provider !== target.provider || comment.taskId !== target.taskId) throw unconfirmed();
      await completeCommentSend(db, record, { kind: 'create', id: comment.id, externalCommentId });
      return { comment, delayedIndexHint: target.provider === 'tiktok' };
    });
  }

  async sendPrivateReply(
    actor: ChannelWriteActor, taskId: string, commentId: string, rawBody: unknown, rawKey?: string,
  ): Promise<{ privateRepliedAt: string; messageId: string | null }> {
    return this.write(actor, taskId, { kind: 'private', key: requireSendKey(rawKey), commentId, ...parsePrivateReplyBody(rawBody) }, {
      requireAdmin: false, audit: 'publish_task.comment_private_replied',
      replay: async (_, { comment }, receipt) => {
        if (receipt.kind !== 'private' || comment?.privateRepliedAt !== receipt.privateRepliedAt) throw unconfirmed();
        return { privateRepliedAt: receipt.privateRepliedAt, messageId: receipt.messageId };
      },
    }, async (db, { comment }, messageId, record) => {
      if (!record || !messageId || comment?.privateRepliedAt) throw unconfirmed();
      const privateRepliedAt = await this.repository.markPrivateReplied(actor.workspaceId, taskId, commentId, db);
      if (!privateRepliedAt) throw unconfirmed();
      await completeCommentSend(db, record, { kind: 'private', privateRepliedAt, messageId });
      return { privateRepliedAt, messageId };
    });
  }

  async actOnComment(
    actor: ChannelWriteActor, taskId: string, commentId: string, rawBody: unknown,
  ): Promise<{ comment: StoredPostComment }> {
    const { action, message } = parseCommentActionBody(rawBody);
    const requireAdmin = !MEMBER_ALLOWED_ACTIONS.has(action);
    return this.write(actor, taskId, { kind: 'moderate', commentId, action, message }, {
      requireAdmin, audit: `publish_task.comment_${action}`,
    }, async (db, ctx) => {
      const comment = await this.repository.applyCommentActionLocal(actor.workspaceId, taskId, commentId, action, message, db);
      if (!comment || comment.id !== ctx.comment!.id || comment.externalCommentId !== ctx.comment!.externalCommentId
        || comment.provider !== ctx.target.provider || comment.taskId !== ctx.target.taskId) throw unconfirmed();
      return { comment };
    });
  }

  async updateCommentSettings(
    actor: ChannelWriteActor, taskId: string, rawBody: unknown,
  ): Promise<{ commentsEnabled: boolean }> {
    if (!isRecord(rawBody) || typeof rawBody.enabled !== 'boolean') {
      throw badRequest('VALIDATION_ERROR', 'enabled 必须为布尔值');
    }
    const enabled = rawBody.enabled;
    const action = enabled ? 'enable_comments' : 'disable_comments';
    return this.write(actor, taskId, { kind: 'settings', commentId: null, action }, {
      requireAdmin: true, audit: enabled ? 'publish_task.comments_enabled' : 'publish_task.comments_disabled',
    }, async (db) => {
      if (!await this.repository.updatePostCommentsEnabledLocal(actor.workspaceId, taskId, enabled, db)) throw unconfirmed();
      return { commentsEnabled: enabled };
    });
  }

  async deleteComment(actor: ChannelWriteActor, taskId: string, commentId: string): Promise<{ deleted: true }> {
    return this.write(actor, taskId, { kind: 'delete', commentId }, {
      requireAdmin: true, audit: 'publish_task.comment_deleted',
    }, async (db) => {
      if (!await this.repository.softDeleteCommentLocal(actor.workspaceId, taskId, commentId, db)) throw unconfirmed();
      return { deleted: true as const };
    });
  }

  // 预留额度与首次校验同事务。平台写入只执行一次，在两个短事务之外。
  private async write<T>(
    actor: ChannelWriteActor, taskId: string, request: Interaction,
    options: {
      requireAdmin: boolean;
      audit: string;
      replay?: (db: PoolClient, ctx: WriteContext, receipt: CommentSendReceipt) => Promise<T>;
    },
    persist: (db: PoolClient, ctx: WriteContext, receiptId: string | null, record?: SendRecord) => Promise<T>,
  ): Promise<T> {
    assertUuid(taskId, 'PUBLISH_TASK_ID_INVALID');
    if (request.commentId !== null) assertUuid(request.commentId, 'COMMENT_ID_INVALID');
    const client = this.requireClient();
    const access = {
      requireAdmin: options.requireAdmin,
      disabled: () => notFound('PUBLISH_TASK_NOT_FOUND', '当前工作空间未启用渠道分发'),
    };
    const { workspaceId } = actor;
    const read = async (db: PoolClient): Promise<WriteContext> => {
      const target = await this.repository.getSyncTarget(workspaceId, taskId, db, true);
      if (!target) throw notFound('PUBLISH_TASK_NOT_FOUND', '发布记录不存在或尚未发布成功');
      assertAccountWritable(target);
      const comment = request.commentId
        ? await this.repository.getCommentById(workspaceId, taskId, request.commentId, db, true) : null;
      if (request.commentId && (!comment || comment.provider !== target.provider)) {
        throw notFound('COMMENT_NOT_FOUND', '评论不存在');
      }
      if (comment && !nativeCommentId(target.provider, comment.externalCommentId)) {
        throw conflict('COMMENT_NOT_SYNCED', '该评论尚未完成平台同步，请刷新后再操作');
      }
      return { target, comment };
    };

    const prepared = await this.tenantWrite.run(actor, async (db) => {
      const ctx = await read(db);
      const send = request.kind === 'create' || request.kind === 'private'
        ? await reserveCommentSend(db, actor, ctx.target, ctx.comment?.externalCommentId ?? null, request) : null;
      if (send?.receipt) {
        if (!options.replay) throw unconfirmed();
        return { replayed: true as const, value: await options.replay(db, ctx, send.receipt) };
      }
      assertAllowed(request, ctx);
      const guard = request.kind === 'private' ? null
        : await reserveInteraction(db, actor, ctx.target, ctx.comment?.externalCommentId ?? null, request);
      const { provider, channelAccountId } = ctx.target;
      // IG 顶层评论不占用私信限额。X 点赞与删除不占用回复限额。
      const counts = request.kind === 'private' || (request.kind === 'create' && (provider !== 'instagram' || !!ctx.comment));
      const quota = counts ? dailyWriteQuota(provider, channelAccountId) : null;
      if (quota && !await this.repository.reserveQuota(quota.scopeKey, 1, quota.limit, db)) {
        throw tooManyRequests(quota.errorCode, quota.limitMessage);
      }
      return { replayed: false as const, ctx, quota, guard, record: send?.record };
    }, access);
    if (prepared.replayed) return prepared.value;
    const { ctx, quota, guard, record } = prepared;

    let res: UploadPostHttpResult;
    try {
      res = await sendOnce(client, request, ctx);
    } catch {
      // 断连、超时或响应读取失败时，平台可能已接受动作。
      throw unconfirmed();
    }
    const scopes = receiptScopes(res, request, ctx);
    if (isDefinitiveRejection(res, scopes, request)) {
      const err = classifyUpstreamError(res.status < 400 ? 422 : res.status, res.body, res.rateLimit);
      if (quota) {
        const limited = err.code === 'INSTAGRAM_DAILY_WRITE_LIMIT' || err.code === 'X_DAILY_WRITE_LIMIT';
        // Instagram 对发送尝试计数，X 明确拒绝时退还。
        const used = ctx.target.provider === 'instagram' ? 1 : 0;
        await this.repository.settleQuota(quota.scopeKey, 1, used, quota.limit,
          limited ? nextUtcMidnight(new Date()) : null).catch(() => undefined);
      }
      await this.tenantWrite.run(actor, async db => {
        if (record) await releasePendingRecord(db, record);
        if (guard) await releasePendingRecord(db, guard);
      }, access).catch(() => { throw unconfirmed(); });
      throw upstreamHttpException(err, '平台拒绝了本次评论操作');
    }
    const receiptId = confirmReceipt(res, request, ctx, scopes);

    // 重新鉴权并锁定当前绑定、帖子与评论，任何回写失败都不能引导用户重新发送。
    const result = await this.tenantWrite.run(actor, async (db) => {
      const current = await read(db);
      if (!sameWriteTarget(ctx, current)) throw unconfirmed();
      if (guard) await releasePendingRecord(db, guard);
      const saved = await persist(db, current, receiptId, record);
      await this.repository.writeAudit(workspaceId, actor.userId, options.audit, taskId, 'OK', db);
      return saved;
    }, access).catch(() => { throw unconfirmed(); });

    this.changes?.task(workspaceId, taskId);
    return result;
  }

  private requireClient(): UploadPostEngagementClient {
    if (!this.client) {
      throw new HttpException({ error: { code: 'ENGAGEMENT_UPSTREAM_NOT_CONFIGURED', message: '社媒评论接口尚未配置' } }, 503);
    }
    return this.client;
  }
}

function sendOnce(client: UploadPostEngagementClient, request: Interaction, { target, comment }: WriteContext) {
  const { provider: platform, upstreamProfileUsername: user, upstreamPostId: postId } = target;
  const signal = AbortSignal.timeout(WRITE_TIMEOUT_MS);
  switch (request.kind) {
    case 'create':
      // Upload-Post 要求回复只指定 comment_id，唯有 TikTok 还需 video id。
      return client.createComment({
        platform, user, message: request.message, commentId: comment?.externalCommentId,
        postId: !comment || platform === 'tiktok' ? postId! : undefined,
      }, signal);
    case 'private':
      return client.sendPrivateReply({
        platform: 'instagram', user, commentId: comment!.externalCommentId, message: request.message, buttons: request.buttons,
      }, signal);
    case 'settings':
      return client.moderateComment({ platform, user, action: request.action, postId: postId! }, signal);
    case 'moderate': {
      const { action, message } = request;
      const needPostId = (platform === 'tiktok' && ['hide', 'unhide', 'pin', 'unpin'].includes(action))
        || (platform === 'facebook' && ['hide', 'unhide'].includes(action));
      return client.moderateComment({
        platform, user, action, message, commentId: comment!.externalCommentId, postId: needPostId ? postId! : undefined,
      }, signal);
    }
    case 'delete':
      return client.deleteComment({
        platform, user, commentId: comment!.externalCommentId, postId: platform === 'facebook' ? postId! : undefined,
      }, signal);
  }
}

function sameWriteTarget(before: WriteContext, after: WriteContext): boolean {
  const a = before.target;
  const b = after.target;
  return a.workspaceId === b.workspaceId && a.taskId === b.taskId && a.provider === b.provider
    && a.channelAccountId === b.channelAccountId && a.bindingRevision === b.bindingRevision
    && a.upstreamProfileUsername === b.upstreamProfileUsername && a.facebookPageId === b.facebookPageId
    && a.upstreamRequestId === b.upstreamRequestId && a.upstreamPostId === b.upstreamPostId
    && a.publication.linkPostId === b.publication.linkPostId
    && before.comment?.id === after.comment?.id && before.comment?.externalCommentId === after.comment?.externalCommentId
    && before.comment?.parentExternalId === after.comment?.parentExternalId;
}

function assertAllowed(request: Interaction, { target, comment }: WriteContext): void {
  const { provider } = target;
  if (request.kind === 'private') {
    if (provider !== 'instagram' || comment!.isOwnComment) {
      throw badRequest('PRIVATE_REPLY_UNSUPPORTED', '仅支持向 Instagram 帖子下的其他评论者发送私信回复');
    }
    if (comment!.privateRepliedAt) throw conflict('PRIVATE_REPLY_ALREADY_SENT', '该评论已私信回复');
    const age = Date.now() - comment!.commentedAt.getTime();
    if (!Number.isFinite(age) || age < 0 || age >= IG_PRIVATE_REPLY_WINDOW_MS) {
      throw conflict('PRIVATE_REPLY_WINDOW_EXPIRED', '该评论不在 Instagram 7 天私信回复窗口内');
    }
  }
  if (request.kind === 'settings' && provider !== 'instagram') {
    throw badRequest('COMMENT_SETTINGS_UNSUPPORTED', '仅 Instagram 帖子支持开关评论区');
  }
  if (request.kind === 'moderate' && (!PLATFORM_ALLOWED_ACTIONS[provider].has(request.action)
    || (request.action === 'pin' && comment!.parentExternalId))) {
    throw badRequest('COMMENT_ACTION_UNSUPPORTED', '不支持对该评论执行此操作');
  }
  if (request.kind === 'delete' && (provider === 'tiktok' || provider === 'x') && !comment!.isOwnComment) {
    throw badRequest('COMMENT_ACTION_UNSUPPORTED', '该平台仅支持删除自己发表的评论');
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
  if (target.accountStatus !== 'connected' || !target.upstreamProfileUsername.trim()) {
    throw conflict('ACCOUNT_NOT_CONNECTED', '目标社媒账号当前未连接，请先在渠道设置中恢复授权');
  }
  if (!target.upstreamPostId || target.publication.conflict) {
    throw conflict('UPSTREAM_POST_ID_MISSING', '帖子尚未完成平台 ID 同步，请先刷新后再操作');
  }
  if (target.provider === 'tiktok' && target.accountCapabilities.length > 0 && !target.accountCapabilities.includes('comments')) {
    throw conflict('TIKTOK_RECONNECT_REQUIRED', '当前 TikTok 账号缺少评论权限，请重新授权后再试');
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

function nativeCommentId(provider: EngagementProvider, raw: unknown): string | null {
  const id = Number.isSafeInteger(raw) ? String(raw) : raw;
  if (typeof id !== 'string') return null;
  const pattern = provider === 'facebook' ? /^\d{1,32}(?:_\d{1,32})?$/ : /^\d{1,32}$/;
  return pattern.test(id) ? id : null;
}

type ReceiptScope = Record<string, unknown>;

// One write has one outcome. Inspect nested envelopes too, without treating e.g.
// a comment author's user.id as the created comment ID.
function receiptScopes(
  { fromCache, body }: UploadPostHttpResult, request: Interaction, { target, comment }: WriteContext,
): ReceiptScope[] {
  if (fromCache) throw unconfirmed();
  const scopes = [body];
  for (const scope of scopes) {
    for (const field of ['data', 'result', 'results', 'response', 'comment', 'reply', 'receipt']) {
      const nested = scope[field];
      if (nested == null) continue;
      const item = Array.isArray(nested) && nested.length === 1 ? nested[0] : nested;
      if (!isRecord(item) || scopes.length >= 32) throw unconfirmed();
      if (field === 'comment' && request.kind !== 'create'
        && item.id !== undefined && item.id !== comment?.externalCommentId) throw unconfirmed();
      scopes.push(item);
    }
    if (scope.from_snapshot || scope.served_from === 'snapshot'
      || (scope.platform !== undefined && scope.platform !== target.provider)
      || (scope.user !== undefined && scope.user !== target.upstreamProfileUsername)
      || (scope.post_id !== undefined && scope.post_id !== target.upstreamPostId)
      || (scope.platform_post_id !== undefined && scope.platform_post_id !== target.upstreamPostId)
      || (scope.page_id !== undefined && scope.page_id !== target.facebookPageId)
      || (scope.facebook_page_id !== undefined && scope.facebook_page_id !== target.facebookPageId)
      || (scope.action !== undefined && (!('action' in request) || scope.action !== request.action))) throw unconfirmed();
    if (request.kind !== 'create') {
      for (const raw of [scope.comment_id, scope.deleted_id, request.kind === 'private' ? undefined : scope.id]) {
        if (raw !== undefined && raw !== comment?.externalCommentId) throw unconfirmed();
      }
    }
  }
  return scopes;
}

const rejectedStates = new Set(['failed', 'failure', 'error', 'rejected', 'denied', 'refused', 'invalid']);
const completedStates = new Set(['ok', 'success', 'successful', 'succeeded', 'completed', 'done']);
const terminalState: Partial<Record<Interaction['kind'], string>> = { create: 'created', private: 'sent', delete: 'deleted' };

function isDefinitiveRejection(
  { status, body }: UploadPostHttpResult, scopes: readonly ReceiptScope[], request: Interaction,
): boolean {
  const rejected = (status >= 400 && status < 500 && status !== 408)
    || ((status === 200 || status === 201) && body.success === false);
  // Unknown states, in-progress flags, and conflicting results never release a reservation.
  const expectedSuccess = !rejected;
  // For a refusal, even an extra nonstandard envelope can carry evidence of acceptance.
  // Look through every nested object before making the request eligible to send again.
  const evidence: ReceiptScope[] = rejected ? [body] : [...scopes];
  for (const scope of evidence) {
    if (rejected) {
      for (const child of Object.values(scope)) {
        if (!child || typeof child !== 'object') continue;
        if (evidence.length >= 32) throw unconfirmed();
        evidence.push(child as ReceiptScope);
      }
    }
    for (const state of [scope.status, scope.state]) {
      if (state === undefined) continue;
      if (typeof state !== 'string') throw unconfirmed();
      const value = state.trim().toLowerCase();
      if (rejected ? !rejectedStates.has(value) : !completedStates.has(value) && value !== terminalState[request.kind]) {
        throw unconfirmed();
      }
    }
    if (scope.pending || scope.processing || scope.queued || scope.in_progress || scope.accepted
      || (scope.success !== undefined && scope.success !== expectedSuccess)
      || (scope.ok !== undefined && scope.ok !== expectedSuccess)) throw unconfirmed();
    if (rejected && (scope.id != null || scope.message_id != null || scope.comment_id != null
      || scope.reply_id != null || scope.tweet_id != null || scope.request_id != null || scope.job_id != null
      || scope.receipt != null || scope.created || scope.sent || scope.delivered || scope.published || scope.deleted
      || scope.successful || scope.succeeded || scope.completed || scope.scheduled)) {
      throw unconfirmed();
    }
  }
  return rejected;
}

function assertActionState(request: Interaction, scope: ReceiptScope): void {
  const check = (expected: boolean, ...fields: string[]) => {
    if (fields.some(key => scope[key] !== undefined && scope[key] !== expected)) throw unconfirmed();
  };
  switch (request.kind) {
    case 'settings':
      check(request.action === 'enable_comments', 'comments_enabled', 'commentsEnabled', 'enabled');
      break;
    case 'moderate':
      switch (request.action) {
        case 'hide': case 'unhide':
          check(request.action === 'hide', 'hidden', 'is_hidden', 'isHidden');
          break;
        case 'like': case 'unlike':
          check(request.action === 'like', 'liked', 'is_liked', 'is_liked_by_account', 'isLikedByAccount');
          break;
        case 'pin': case 'unpin':
          check(request.action === 'pin', 'pinned', 'is_pinned', 'isPinned');
          break;
        case 'edit':
          if (scope.text !== undefined && scope.text !== request.message) throw unconfirmed();
          break;
      }
      break;
    case 'delete': check(true, 'deleted', 'is_deleted'); break;
    case 'private': check(true, 'sent'); break;
    case 'create': check(true, 'created'); break;
  }
}

function confirmReceipt(
  { status, body }: UploadPostHttpResult, request: Interaction, { target, comment }: WriteContext,
  scopes: readonly ReceiptScope[],
): string | null {
  if (request.kind === 'delete' && status === 204 && Object.keys(body).length === 0) return null;
  if ((status !== 200 && (request.kind === 'delete' || status !== 201)) || body.success !== true) throw unconfirmed();

  const ids = new Set<string>();
  const recipients = new Set<string>();
  for (const scope of scopes) {
    if (scope.error || scope.error_code || scope.reauth_required || scope.needs_reconnect
      || (request.kind === 'private' && scope.message_id !== undefined && scope.message_id !== body.message_id)) {
      throw unconfirmed();
    }
    assertActionState(request, scope);
    if (request.kind === 'private') {
      if (scope.recipient != null && !isRecord(scope.recipient)) throw unconfirmed();
      for (const recipient of [scope.recipient_id, scope.recipientId, isRecord(scope.recipient) ? scope.recipient.id : null]) {
        if (recipient == null) continue;
        if (typeof recipient !== 'string' || !recipient.trim()) throw unconfirmed();
        recipients.add(recipient);
      }
      if (recipients.size > 1) throw unconfirmed();
    }
    if (request.kind === 'create') {
      if (scope.parent != null && !isRecord(scope.parent)) throw unconfirmed();
      const expected = comment?.externalCommentId ?? target.upstreamPostId;
      const parentObject = isRecord(scope.parent) ? scope.parent.id : null;
      for (const parent of [scope.parent_id, scope.parent_comment_id, scope.parentCommentId,
        scope.in_reply_to_status_id, scope.in_reply_to_status_id_str, parentObject]) {
        if (parent != null && parent !== expected) throw unconfirmed();
      }
      for (const raw of [scope.id, scope.comment_id, scope.reply_id, scope.tweet_id]) {
        if (raw === undefined) continue;
        const id = nativeCommentId(target.provider, raw);
        if (!id || id === comment?.externalCommentId || id === target.upstreamPostId) throw unconfirmed();
        ids.add(id);
      }
    }
  }

  switch (request.kind) {
    case 'create':
      if (ids.size !== 1) throw unconfirmed();
      return [...ids][0]!;
    case 'private':
      if (typeof body.message_id !== 'string' || !body.message_id.trim()) throw unconfirmed();
      return body.message_id.trim();
    case 'moderate':
      if (body.action !== request.action || body.comment_id !== comment!.externalCommentId) throw unconfirmed();
      break;
    case 'settings':
      if (body.action !== request.action) throw unconfirmed();
      break;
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
