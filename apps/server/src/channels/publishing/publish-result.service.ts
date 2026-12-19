import { HttpException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AuditService } from '../../shared/audit.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { ChannelTenantWrite, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { PostAnalyticsService } from '../engagement/post-analytics.service.js';
import {
  CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT,
  UploadPostEngagementClient,
  UploadPostEngagementError,
  type UploadPostRateLimitInfo,
} from '../engagement/upload-post-engagement.client.js';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { publishBatchError, publishBatchNotFound } from './publish-batch-errors.js';
import { displayActorName } from './publish-batch.service.js';
import { PublishExecutionRegistry } from './publish-execution.registry.js';
import type { PublishStatusInspection } from './publish-execution.types.js';
import {
  PublishResultRepository,
  type PublishHistoryStatusFilter,
  type PublishTaskFilters,
} from './publish-result.repository.js';

const defaultLimit = 20;
const maximumLimit = 100;
const statusTimeoutMs = 10_000;
const deleteTimeoutMs = 15_000;
const ALLOWED_PROVIDERS = new Set(['facebook', 'instagram', 'tiktok', 'x']);
const ALLOWED_STATUS_FILTERS = new Set<PublishHistoryStatusFilter>([
  'queued', 'preparing', 'uploading', 'submitting', 'succeeded', 'failed',
  'action_required', 'result_unknown', 'cancelled', 'attention', 'deleted',
]);
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function optionalUuid(value: unknown, name: string): string | null {
  if (value === undefined || value === '') return null;
  const id = typeof value === 'string' ? channelWorkspaceId(value) : null;
  if (!id) throw publishBatchError(400, 'VALIDATION_ERROR', name + ' 需要有效的公开 ID');
  return id;
}

function optionalDate(value: unknown, boundary: 'from' | 'to'): { date: Date; exclusive: boolean } | null {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string') throw publishBatchError(400, 'VALIDATION_ERROR', `${boundary} 日期格式无效`);
  const trimmed = value.trim();
  if (DATE_ONLY.test(trimmed)) {
    const base = new Date(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(base.getTime())) {
      throw publishBatchError(400, 'VALIDATION_ERROR', `${boundary} 日期格式无效`);
    }
    if (boundary === 'to') {
      base.setUTCDate(base.getUTCDate() + 1);
      return { date: base, exclusive: true };
    }
    return { date: base, exclusive: false };
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw publishBatchError(400, 'VALIDATION_ERROR', `${boundary} 日期格式无效`);
  }
  return { date: parsed, exclusive: false };
}

function taskId(value: string): string {
  const id = channelWorkspaceId(value);
  if (!id) throw publishBatchNotFound();
  return id;
}

export interface PublishTaskListQuery {
  batchId?: unknown;
  mine?: unknown;
  provider?: unknown;
  accountId?: unknown;
  status?: unknown;
  from?: unknown;
  to?: unknown;
  cursor?: unknown;
  limit?: unknown;
  groupBy?: unknown;
  view?: unknown;
}

@Injectable()
export class PublishResultService {
  private readonly logger = new Logger(PublishResultService.name);

  constructor(
    private readonly repository: PublishResultRepository,
    private readonly tenantWrite: ChannelTenantWrite,
    private readonly executions: PublishExecutionRegistry,
    @Optional() @Inject(CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT)
    private readonly uploadPostClient?: UploadPostEngagementClient | null,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly analytics?: PostAnalyticsService,
  ) {}

  private listFilters(currentUserId: string, query: PublishTaskListQuery): PublishTaskFilters {
    const groupBy = query.groupBy === undefined || query.groupBy === '' ? 'account' : query.groupBy;
    if (groupBy !== 'batch' && groupBy !== 'account') {
      throw publishBatchError(400, 'VALIDATION_ERROR', 'groupBy 参数无效');
    }
    const view = query.view === undefined || query.view === '' ? 'all' : query.view;
    if (view !== 'all' && view !== 'attention' && view !== 'progress' && view !== 'finished') {
      throw publishBatchError(400, 'VALIDATION_ERROR', 'view 参数无效');
    }
    const batchId = optionalUuid(query.batchId, 'batchId');
    const accountId = optionalUuid(query.accountId, 'accountId');
    const cursor = optionalUuid(query.cursor, 'cursor');
    const mine = query.mine === 'true' || query.mine === true;
    const provider = typeof query.provider === 'string' && query.provider.trim()
      ? query.provider.trim().toLowerCase()
      : null;
    if (provider && !ALLOWED_PROVIDERS.has(provider)) {
      throw publishBatchError(400, 'VALIDATION_ERROR', 'provider 参数无效');
    }
    const rawStatus = typeof query.status === 'string' && query.status.trim()
      ? query.status.trim().toLowerCase()
      : null;
    if (rawStatus && !ALLOWED_STATUS_FILTERS.has(rawStatus as PublishHistoryStatusFilter)) {
      throw publishBatchError(400, 'VALIDATION_ERROR', 'status 参数无效');
    }
    const fromParsed = optionalDate(query.from, 'from');
    const toParsed = optionalDate(query.to, 'to');
    const rawLimit = query.limit;
    const limit = rawLimit === undefined || rawLimit === '' ? defaultLimit
      : typeof rawLimit === 'string' && /^[1-9][0-9]{0,2}$/.test(rawLimit) ? Number(rawLimit) : Number.NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > maximumLimit) {
      throw publishBatchError(400, 'VALIDATION_ERROR', 'limit 需要 1–100 的整数');
    }

    return {
      batchId,
      actorId: mine ? currentUserId : null,
      provider,
      accountId,
      status: rawStatus as PublishHistoryStatusFilter | null,
      from: fromParsed?.date ?? null,
      to: toParsed?.date ?? null,
      toExclusive: toParsed?.exclusive ?? false,
      cursor,
      limit,
      groupBy,
      view,
    };
  }

  async list(workspaceId: string, currentUserId: string, query: PublishTaskListQuery) {
    const filters = this.listFilters(currentUserId, query);
    const page = await this.read(() => this.repository.list(workspaceId, filters));
    const items = await this.hydrateTaskActors(workspaceId, page.items);
    return { ...page, items };
  }

  async checkPresence(actor: ChannelWriteActor, query: PublishTaskListQuery) {
    const filters = this.listFilters(actor.userId, query);
    const page = await this.read(() => this.repository.list(actor.workspaceId, filters));
    const taskIds = page.items
      .filter((item) => item.status === 'succeeded' && !item.deletedAt)
      .map((item) => item.taskId);
    return this.analytics
      ? this.analytics.checkPresence(actor, taskIds)
      : { checked: taskIds.length, removed: 0, unknown: taskIds.length };
  }

  async get(workspaceId: string, rawId: string) {
    const id = taskId(rawId);
    const task = await this.read(() => this.repository.get(workspaceId, id));
    if (!task) throw publishBatchNotFound();
    const [hydrated] = await this.hydrateTaskActors(workspaceId, [task]);
    return hydrated!;
  }

  /**
   * R1：成员可核对自己发起的待确认任务，管理员可核对全空间任务。
   */
  async reconcile(actor: ChannelWriteActor, rawId: string) {
    const id = taskId(rawId);
    const { workspaceId, userId } = actor;
    const access = { requireAdmin: false, disabled: publishBatchNotFound };
    const prepared = await this.tenantWrite.run(actor, async (client, binding) => {
      const task = await this.repository.get(workspaceId, id, client);
      if (!task) throw publishBatchNotFound();
      assertTaskActor(binding.actorRole, task.actorId, userId, '只能核对自己发起的发布任务');
      if (task.status === 'succeeded') return { kind: 'complete', task } as const;
      if (task.status !== 'result_unknown') throw this.notReconcilable();

      const original = await this.repository.original(client, workspaceId, id);
      if (!original) throw this.notReconcilable();
      return { kind: 'inspect', original } as const;
    }, access);
    if (prepared.kind === 'complete') {
      const [hydrated] = await this.hydrateTaskActors(workspaceId, [prepared.task]);
      return hydrated!;
    }
    const { original } = prepared;
    const execution = this.executions.find(original);
    if (!execution?.inspectResult) {
      throw publishBatchError(409, 'PUBLISH_RECONCILIATION_UNSUPPORTED', '原分发合同暂不可用于对账');
    }

    // The supplier read can take seconds. Neither tenant locks nor channel transactions span it.
    let result: PublishStatusInspection | null;
    try {
      result = await execution.inspectResult({
        workspaceId, requestId: original.requestId, frozenTarget: original.frozenTarget,
      }, AbortSignal.timeout(statusTimeoutMs));
    } catch {
      result = null;
    }

    let promoted = false;
    const current = await this.tenantWrite.run(actor, async (client, binding) => {
      const before = await this.repository.get(workspaceId, id, client);
      if (!before) throw publishBatchNotFound();
      assertTaskActor(binding.actorRole, before.actorId, userId, '只能核对自己发起的发布任务');
      if (result?.kind === 'succeeded') {
        promoted = await this.repository.promote(
          client, workspaceId, id, userId, original, result.referenceCiphertext, result.publicUrl ?? null,
        );
      }
      const task = await this.repository.get(workspaceId, id, client);
      if (!task) throw publishBatchNotFound();
      return task;
    }, access);
    if (promoted) {
      await this.recordAudit(workspaceId, userId, 'publish_task.reconciled', id, { provider: original.provider });
    }
    if (current.status === 'succeeded') {
      const [hydrated] = await this.hydrateTaskActors(workspaceId, [current]);
      return hydrated!;
    }
    if (!result) throw publishBatchError(503, 'UPSTREAM_UNAVAILABLE', '渠道暂时无法查询原提交，请稍后重试');
    throw publishBatchError(409, 'PUBLISH_RESULT_STILL_UNKNOWN', '原提交仍缺少明确的发布成功记录');
  }

  /**
   * R4：撤回尚未开始向平台提交的发布任务（成员限本人，管理员全空间）。
   */
  async withdraw(actor: ChannelWriteActor, rawId: string) {
    const id = taskId(rawId);
    const { workspaceId, userId } = actor;
    const outcome = await this.tenantWrite.run(actor, async (client, binding) => {
      return this.repository.withdrawTask(client, workspaceId, id, userId, binding.actorRole === 'admin');
    }, { requireAdmin: false, disabled: publishBatchNotFound });

    if (!outcome.alreadyCancelled) {
      await this.recordAudit(workspaceId, userId, 'publish_task.withdrawn', id, { provider: outcome.task.provider });
    }
    const [hydrated] = await this.hydrateTaskActors(workspaceId, [outcome.task]);
    return hydrated!;
  }

  /**
   * R3：从目标平台删除已发布的帖子（Facebook / X 支持远程删除，成员限本人，管理员全空间）。
   */
  async deletePost(actor: ChannelWriteActor, rawId: string) {
    const id = taskId(rawId);
    const { workspaceId, userId } = actor;
    const access = { requireAdmin: false, disabled: publishBatchNotFound };

    const prepared = await this.tenantWrite.run(actor, async (client, binding) => {
      return this.repository.beginDeleteTask(client, workspaceId, id, userId, binding.actorRole === 'admin');
    }, access);
    if (prepared.kind === 'already_deleted' || prepared.kind === 'in_progress') {
      const [hydrated] = await this.hydrateTaskActors(workspaceId, [prepared.task]);
      return hydrated!;
    }

    const { target } = prepared;
    if (!this.uploadPostClient) {
      await this.tenantWrite.run(
        actor,
        (client) => this.repository.failDeleteTask(client, workspaceId, id, 'CHANNEL_PROVIDER_UNAVAILABLE', target.deletingVersion),
        access,
      ).catch(() => undefined);
      throw publishBatchError(503, 'CHANNEL_PROVIDER_UNAVAILABLE', '渠道删除服务暂未配置');
    }

    let classification: UnpublishClassification;
    try {
      const reply = await this.uploadPostClient.unpublishPost({
        platform: target.provider,
        user: target.profileUsername,
        postId: target.upstreamPostId,
      }, AbortSignal.timeout(deleteTimeoutMs));
      classification = classifyUnpublishResponse(reply.status, reply.body, reply.rateLimit, {
        provider: target.provider,
        postId: target.upstreamPostId,
      });
    } catch (error) {
      if (error instanceof UploadPostEngagementError) {
        const httpStatus = error.status === 401 ? 409 : error.status >= 400 && error.status < 600 ? error.status : 503;
        classification = { kind: 'failed', httpStatus, code: error.code };
      } else {
        classification = { kind: 'failed', httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' };
      }
    }

    if (classification.kind === 'deleted' || classification.kind === 'deleted_missing') {
      const outcome = classification.kind;
      const completed = await this.tenantWrite.run(
        actor,
        (client) => this.repository.completeDeleteTask(client, workspaceId, id, userId, outcome, target.deletingVersion),
        access,
      );
      if (completed.applied) {
        await this.recordAudit(workspaceId, userId, 'publish_task.deleted', id, { provider: target.provider, outcome });
      }
      const [hydrated] = await this.hydrateTaskActors(workspaceId, [completed.task]);
      return hydrated!;
    }

    await this.tenantWrite.run(
      actor,
      (client) => this.repository.failDeleteTask(client, workspaceId, id, classification.code, target.deletingVersion),
      access,
    ).catch(() => undefined);
    throw publishBatchError(classification.httpStatus, classification.code, deleteFailureMessage(classification.code));
  }

  /**
   * R3：手动删除确认或误标撤销（Instagram / TikTok 等不支持远程删除的平台）。
   */
  async setManualDeleted(actor: ChannelWriteActor, rawId: string, body: unknown) {
    const id = taskId(rawId);
    const deleted = body && typeof body === 'object' && 'deleted' in body
      ? (body as { deleted?: unknown }).deleted
      : true;
    if (typeof deleted !== 'boolean') {
      throw publishBatchError(400, 'VALIDATION_ERROR', 'deleted 必须为布尔值');
    }

    const { workspaceId, userId } = actor;
    const result = await this.tenantWrite.run(actor, async (client, binding) => {
      return this.repository.setManualDeleteTask(client, workspaceId, id, userId, binding.actorRole === 'admin', deleted);
    }, { requireAdmin: false, disabled: publishBatchNotFound });

    if (result.changed) {
      await this.recordAudit(
        workspaceId,
        userId,
        deleted ? 'publish_task.marked_deleted' : 'publish_task.unmarked_deleted',
        id,
        { provider: result.task.provider },
      );
    }
    const [hydrated] = await this.hydrateTaskActors(workspaceId, [result.task]);
    return hydrated!;
  }

  private async recordAudit(
    workspaceId: string,
    actorId: string,
    action: string,
    target: string,
    detail: Record<string, unknown>,
  ) {
    await this.audit?.record({ realm: 'tenant', actorId, workspaceId, action, target, detail }, () => {
      this.logger.warn(`租户审计写入失败 action=${action} workspace=${workspaceId} target=${target}`);
    });
  }

  private async hydrateTaskActors<T extends {
    actorId: string | null;
    deletedBy: string | null;
    cancelledBy: string | null;
  }>(workspaceId: string, tasks: T[]): Promise<T[]> {
    if (!this.prisma || !tasks.length) return tasks;
    const ids = new Set<string>();
    for (const task of tasks) {
      if (task.actorId) ids.add(task.actorId);
      if (task.deletedBy) ids.add(task.deletedBy);
      if (task.cancelledBy) ids.add(task.cancelledBy);
    }
    if (!ids.size) return tasks;
    try {
      const memberships = await this.prisma.withWorkspace(workspaceId, (tx) => tx.membership.findMany({
        where: { workspaceId, userId: { in: [...ids] } },
        select: { userId: true, user: { select: { email: true } } },
      }));
      const names = new Map(memberships.map((m) => [m.userId, displayActorName(null, m.user.email)]));
      return tasks.map((task) => ({
        ...task,
        actorName: task.actorId ? (names.get(task.actorId) ?? null) : null,
        deletedByName: task.deletedBy ? (names.get(task.deletedBy) ?? null) : null,
        cancelledByName: task.cancelledBy ? (names.get(task.cancelledBy) ?? null) : null,
      }));
    } catch {
      return tasks;
    }
  }

  private notReconcilable() {
    return publishBatchError(409, 'PUBLISH_RECONCILIATION_NOT_ALLOWED', '该任务没有可对账的待确认提交');
  }

  private async read<T>(query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('渠道发布结果读取失败 ' + channelDatabaseErrorCode(error));
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '渠道分发记录暂不可用');
    }
  }
}

function assertTaskActor(
  actorRole: string,
  taskActorId: string | null,
  userId: string,
  message: string,
): void {
  if (actorRole !== 'admin' && taskActorId !== userId) {
    throw publishBatchError(403, 'FORBIDDEN', message);
  }
}

type UnpublishClassification =
  | { kind: 'deleted' }
  | { kind: 'deleted_missing' }
  | { kind: 'failed'; httpStatus: number; code: string };

const TERMINAL_UNPUBLISH_SUCCESS_STATUSES = new Set([
  'deleted',
  'unpublished',
  'completed',
  'succeeded',
  'success',
  'ok',
  'removed',
]);
const POST_NOT_FOUND_CODES = new Set([
  'facebook_object_not_found',
  'post_not_found',
  'tweet_not_found',
  'post_already_deleted',
]);
const STRICT_POST_ABSENT_TEXT_RE = /^(?:(?:the\s+)?(?:post|tweet)\s+(?:was\s+)?(?:not\s+found|does\s+not\s+exist|has\s+been\s+deleted|(?:is\s+)?already\s+deleted)|no\s+(?:post|tweet)\s+found)[.!]?$/i;
export interface UnpublishTargetIdentity {
  readonly provider: string;
  readonly postId: string;
}

const SAFE_404_CODE_KEYS = new Set(['error_code', 'code']);
const SAFE_404_TEXT_KEYS = new Set(['message', 'error', 'detail', 'error_message']);
const SAFE_404_META_KEYS = new Set(['request_id', 'requestId', 'timestamp', 'path']);
const SAFE_404_STATUS_VALUES = new Set(['not_found', 'deleted', '404']);

function matchesExpectedProvider(raw: unknown, expectedProvider: string): boolean {
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return false;
  const expected = expectedProvider.trim().toLowerCase();
  if (normalized === expected) return true;
  if (expected === 'x' && normalized === 'twitter') return true;
  return false;
}

function normalizeIdentityPostId(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  return null;
}

function extractNormalizedCodes(body: Readonly<Record<string, unknown>>): string[] {
  const codes: string[] = [];
  for (const key of ['error_code', 'code'] as const) {
    const val = body[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      codes.push(val.trim().toLowerCase());
    }
  }
  return codes;
}

/**
 * 封闭世界 404 正向白名单：遍历响应体全部字段，任何未知字段、非字符串错误码、
 * 权限/状态冲突、空白/null 异常字段或目标平台/帖子编号不一致一律返回 false（走可恢复失败），
 * 彻底杜绝误标永久删除。
 */
function isStrictPostAbsent404(
  body: Readonly<Record<string, unknown>>,
  expected?: UnpublishTargetIdentity,
): boolean {
  let positiveEvidence = 0;
  let seenPostId: string | null = null;

  for (const [key, val] of Object.entries(body)) {
    if (SAFE_404_CODE_KEYS.has(key)) {
      if (typeof val !== 'string') return false;
      const normalized = val.trim().toLowerCase();
      if (!normalized || !POST_NOT_FOUND_CODES.has(normalized)) return false;
      positiveEvidence += 1;
      continue;
    }

    if (SAFE_404_TEXT_KEYS.has(key)) {
      if (typeof val !== 'string') return false;
      const trimmed = val.trim();
      if (!trimmed) return false;
      const lowered = trimmed.toLowerCase();
      if (!POST_NOT_FOUND_CODES.has(lowered) && !STRICT_POST_ABSENT_TEXT_RE.test(trimmed)) {
        return false;
      }
      positiveEvidence += 1;
      continue;
    }

    if (key === 'platform') {
      if (typeof val !== 'string' || !val.trim()) return false;
      if (expected && !matchesExpectedProvider(val, expected.provider)) return false;
      continue;
    }

    if (key === 'post_id' || key === 'postId') {
      const id = normalizeIdentityPostId(val);
      if (!id) return false;
      if (seenPostId !== null && seenPostId !== id) return false;
      if (expected && id !== expected.postId) return false;
      seenPostId = id;
      continue;
    }

    if (key === 'success') {
      if (val !== false) return false;
      continue;
    }

    if (key === 'status') {
      if (val === 404) continue;
      if (typeof val === 'string' && SAFE_404_STATUS_VALUES.has(val.trim().toLowerCase())) continue;
      return false;
    }

    if (key === 'status_code' || key === 'statusCode') {
      if (val === 404) continue;
      return false;
    }

    if (SAFE_404_META_KEYS.has(key)) {
      if (typeof val === 'string' || typeof val === 'number') continue;
      return false;
    }

    // 任何白名单之外的字段（如 errors/reason/pending/subcode 等）一律拒绝判永久删除
    return false;
  }

  return positiveEvidence > 0;
}

function hasNonEmptyErrorField(body: Readonly<Record<string, unknown>>): boolean {
  for (const key of ['error', 'error_code', 'code'] as const) {
    const val = body[key];
    if (typeof val === 'string' && val.trim().length > 0) return true;
    if (val !== undefined && val !== null && val !== false && typeof val !== 'string') return true;
  }
  return false;
}

/**
 * R3 专用删帖返回分类（不与通用互动错误分类混用）：
 * 1. 先判鉴权/授权失效、403、限流，杜绝把 401/403 误标为已删除，且上游 401 转为 409 防止浏览器误判登录失效；
 * 2. 仅在 200 且 body.success === true、无 pending/错误字段/deleted:false 且 status 为空或处于终态成功白名单时判 deleted；
 * 3. 仅在 404 且全部错误码与说明字段均为字符串并严格匹配明确原帖不存在正向白名单、且身份字段与目标一致时判 deleted_missing；
 * 4. 空正文、非字符串/结构化错误、未知错误码、身份不一致或任意附加冲突说明均归为可恢复失败。
 */
export function classifyUnpublishResponse(
  status: number,
  body: Readonly<Record<string, unknown>>,
  _rateLimit?: UploadPostRateLimitInfo,
  expected?: UnpublishTargetIdentity,
): UnpublishClassification {
  const codes = extractNormalizedCodes(body);
  const hasCode = (c: string) => codes.includes(c);

  if (
    status === 401
    || body.reauth_required === true
    || body.needs_reconnect === true
    || hasCode('facebook_reconnect_required')
    || hasCode('x_reconnect_required')
    || hasCode('x_reauth_required')
    || hasCode('account_reauth_required')
  ) {
    const code = hasCode('x_reconnect_required') || hasCode('x_reauth_required')
      ? 'X_RECONNECT_REQUIRED'
      : 'ACCOUNT_REAUTH_REQUIRED';
    return { kind: 'failed', httpStatus: 409, code };
  }

  if (status === 403) {
    return { kind: 'failed', httpStatus: 403, code: 'UPSTREAM_ACTION_FORBIDDEN' };
  }

  if (
    status === 429
    || hasCode('x_daily_write_limit')
    || hasCode('facebook_rate_limited')
    || hasCode('x_rate_limited')
  ) {
    return {
      kind: 'failed',
      httpStatus: 429,
      code: hasCode('x_daily_write_limit') ? 'X_DAILY_WRITE_LIMIT' : 'UPSTREAM_RATE_LIMITED',
    };
  }

  if (status === 200 && body.success === true) {
    if (body.pending === true || body.deleted === false || hasNonEmptyErrorField(body)) {
      return { kind: 'failed', httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' };
    }
    if (expected) {
      if (body.platform !== undefined && !matchesExpectedProvider(body.platform, expected.provider)) {
        return { kind: 'failed', httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' };
      }
      let seen200PostId: string | null = null;
      for (const key of ['post_id', 'postId'] as const) {
        if (body[key] === undefined) continue;
        const id = normalizeIdentityPostId(body[key]);
        if (!id || id !== expected.postId || (seen200PostId !== null && seen200PostId !== id)) {
          return { kind: 'failed', httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' };
        }
        seen200PostId = id;
      }
    }
    if (body.status !== undefined && body.status !== null) {
      if (typeof body.status !== 'string') {
        return { kind: 'failed', httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' };
      }
      const normalizedStatus = body.status.trim().toLowerCase();
      if (normalizedStatus && !TERMINAL_UNPUBLISH_SUCCESS_STATUSES.has(normalizedStatus)) {
        return { kind: 'failed', httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' };
      }
    }
    return { kind: 'deleted' };
  }

  if (status === 404) {
    if (isStrictPostAbsent404(body, expected)) {
      return { kind: 'deleted_missing' };
    }
    return { kind: 'failed', httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' };
  }

  return { kind: 'failed', httpStatus: status >= 500 ? 503 : 502, code: 'UPSTREAM_UNAVAILABLE' };
}

function deleteFailureMessage(code: string): string {
  switch (code) {
    case 'ACCOUNT_REAUTH_REQUIRED':
    case 'X_RECONNECT_REQUIRED':
    case 'TIKTOK_RECONNECT_REQUIRED':
      return '该渠道账号授权已失效，请重新连接后再删除';
    case 'UPSTREAM_ACTION_FORBIDDEN':
      return '当前账号无权删除该平台帖子，请前往平台后台处理';
    case 'UPSTREAM_RATE_LIMITED':
    case 'X_DAILY_WRITE_LIMIT':
      return '平台接口调用频率受限，请稍后再试';
    default:
      return '平台删帖未能完成，请稍后重试或前往平台确认';
  }
}
