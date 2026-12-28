import { createHash } from 'node:crypto';
import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { AuditService } from '../../shared/audit.service.js';
import { IDEMPOTENCY_KEY_PATTERN } from '../../shared/idempotency.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { ChannelTenantWrite, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import {
  channelWorkspaceId,
  isChannelPlatformProvider,
  type ChannelPlatformProvider,
} from '../persistence/channel.repository.js';
import { ChannelAssetObjectError, ChannelPublishStorage } from '../runtime/channel-publish-storage.js';
import { publishBatchError, publishingDisabled, rejectedAssets } from './publish-batch-errors.js';
import { displayActorName } from './publish-batch.service.js';
import {
  normalizePublishDraftInput,
  parseSingleByteRange,
  publishDraftRequestHash,
} from './publish-draft.policy.js';
import {
  PublishDraftRepository,
  type DraftListCursor,
  type PublicPublishDraft,
} from './publish-draft.repository.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_SEARCH_LENGTH = 200;

export interface PublishDraftListQuery {
  cursor?: unknown;
  limit?: unknown;
  mine?: unknown;
  provider?: unknown;
  q?: unknown;
}

function draftNotFound() {
  return publishBatchError(404, 'PUBLISH_DRAFT_NOT_FOUND', '草稿不存在或已被删除');
}

function draftForbidden() {
  return publishBatchError(403, 'PUBLISH_DRAFT_FORBIDDEN', '仅草稿作者或管理员可以修改或删除该草稿');
}

function draftVersionConflict(currentVersion: number) {
  return new HttpException(
    {
      error: {
        code: 'PUBLISH_DRAFT_VERSION_CONFLICT',
        currentVersion,
        message: '该草稿已被更新，请载入最新版本或另存为新草稿',
      },
    },
    409,
  );
}

function rangeNotSatisfiable(byteLength: number, message: string) {
  return new HttpException(
    {
      error: {
        byteLength,
        code: 'RANGE_NOT_SATISFIABLE',
        message,
      },
    },
    416,
  );
}

const CURSOR_UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function parseDraftListCursor(raw: unknown): DraftListCursor | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 160 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw publishBatchError(400, 'VALIDATION_ERROR', 'cursor 参数无效');
  }
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const sep = decoded.indexOf('|');
  if (sep <= 0) throw publishBatchError(400, 'VALIDATION_ERROR', 'cursor 参数无效');
  const updatedAt = decoded.slice(0, sep);
  const rawId = decoded.slice(sep + 1);
  const id = channelWorkspaceId(rawId);
  if (!id || !CURSOR_UTC_ISO_RE.test(updatedAt) || Number.isNaN(Date.parse(updatedAt))) {
    throw publishBatchError(400, 'VALIDATION_ERROR', 'cursor 参数无效');
  }
  return { id, updatedAt };
}

function parseDraftSearchQuery(raw: unknown): string | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || /\x00|\p{Surrogate}/u.test(raw)) {
    throw publishBatchError(400, 'VALIDATION_ERROR', 'q 参数无效');
  }
  const rawTrimmed = raw.trim();
  if (!rawTrimmed) return null;
  if (rawTrimmed.length > MAX_SEARCH_LENGTH * 8) {
    throw publishBatchError(400, 'VALIDATION_ERROR', `q 参数最多 ${MAX_SEARCH_LENGTH} 个字符`);
  }
  const trimmed = rawTrimmed.normalize('NFC');
  let count = 0;
  for (const _char of trimmed) {
    if (++count > MAX_SEARCH_LENGTH) {
      throw publishBatchError(400, 'VALIDATION_ERROR', `q 参数最多 ${MAX_SEARCH_LENGTH} 个字符`);
    }
  }
  return trimmed;
}

function draftIdParam(raw: string): string {
  const id = channelWorkspaceId(raw);
  if (!id) throw draftNotFound();
  return id;
}

function optionalIdempotencyKeyHash(rawKey: unknown): string | null {
  if (rawKey === undefined || rawKey === '') return null;
  if (typeof rawKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(rawKey)) {
    throw publishBatchError(400, 'IDEMPOTENCY_KEY_INVALID', '请提供 8–128 位的有效 Idempotency-Key');
  }
  return createHash('sha256').update(rawKey).digest('hex');
}

function parseExpectedVersion(raw: unknown, required: boolean): number | undefined {
  if (raw === undefined || raw === null || raw === '') {
    if (required) {
      throw publishBatchError(422, 'DRAFT_VALIDATION_FAILED', '缺少草稿版本号 expectedResourceVersion');
    }
    return undefined;
  }
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw publishBatchError(422, 'DRAFT_VALIDATION_FAILED', '草稿版本号无效');
  }
  return value;
}

@Injectable()
export class PublishDraftService {
  private readonly logger = new Logger(PublishDraftService.name);

  constructor(
    private readonly repository: PublishDraftRepository,
    private readonly tenantWrite: ChannelTenantWrite,
    private readonly storage: ChannelPublishStorage,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  async list(workspaceId: string, currentUserId: string, query: PublishDraftListQuery) {
    const cursor = parseDraftListCursor(query.cursor);
    const search = parseDraftSearchQuery(query.q);
    const mine = query.mine === 'true' || query.mine === true;
    let provider: ChannelPlatformProvider | null = null;
    if (typeof query.provider === 'string' && query.provider.trim()) {
      const normalized = query.provider.trim().toLowerCase();
      if (!isChannelPlatformProvider(normalized)) {
        throw publishBatchError(400, 'VALIDATION_ERROR', 'provider 参数无效');
      }
      provider = normalized;
    }
    const rawLimit = query.limit;
    const limit = rawLimit === undefined || rawLimit === ''
      ? DEFAULT_LIMIT
      : typeof rawLimit === 'string' && /^[1-9][0-9]{0,2}$/.test(rawLimit)
        ? Number(rawLimit)
        : Number.NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw publishBatchError(400, 'VALIDATION_ERROR', `limit 需要 1–${MAX_LIMIT} 的整数`);
    }

    const page = await this.read(() => this.repository.list(workspaceId, {
      actorId: mine ? currentUserId : null,
      cursor,
      limit,
      provider,
      search,
    }));
    const items = await this.hydrateDraftActors(workspaceId, page.items);
    return { items, nextCursor: page.nextCursor, total: page.total };
  }

  async get(workspaceId: string, rawId: string) {
    const id = draftIdParam(rawId);
    const draft = await this.read(() => this.repository.get(workspaceId, id));
    if (!draft) throw draftNotFound();
    const [hydrated] = await this.hydrateDraftActors(workspaceId, [draft]);
    return hydrated!;
  }

  async create(actor: ChannelWriteActor, body: unknown, rawKey?: unknown) {
    const keyHash = optionalIdempotencyKeyHash(rawKey);
    const normalized = normalizePublishDraftInput(body);
    const requestHash = publishDraftRequestHash(normalized);

    if (!(await this.read(() => this.repository.isReady()))) {
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '草稿存储尚未就绪，请稍后再试');
    }

    if (keyHash) {
      const early = await this.read(() => this.repository.findByIdempotencyKey(actor.workspaceId, keyHash));
      if (early) {
        if (early.requestHash !== requestHash) {
          throw publishBatchError(409, 'IDEMPOTENCY_CONFLICT', '相同的请求幂等键对应了不同的草稿内容');
        }
        const [hydrated] = await this.hydrateDraftActors(actor.workspaceId, [early.draft]);
        return { draft: hydrated!, replayed: true };
      }
    }

    const result = await this.tenantWrite.run(actor, async (client, binding) => {
      if (!binding.publishing_enabled) throw publishingDisabled();
      if (keyHash) {
        const raced = await this.repository.findByIdempotencyKey(actor.workspaceId, keyHash, client);
        if (raced) {
          if (raced.requestHash !== requestHash) {
            throw publishBatchError(409, 'IDEMPOTENCY_CONFLICT', '相同的请求幂等键对应了不同的草稿内容');
          }
          return { draft: raced.draft, replayed: true };
        }
      }

      const assetIds = normalized.assets.map((a) => a.assetId);
      const verifiedSet = await this.repository.lockVerifiedAssets(client, actor.workspaceId, assetIds);
      if (assetIds.some((id) => !verifiedSet.has(id))) throw rejectedAssets();

      const resolvedSnapshots = await this.repository.loadWorkspaceAccountSnapshots(
        client,
        actor.workspaceId,
        normalized.editorState.targetAccountIds,
      );
      // 拒绝跨空间或完全不存在于本空间的非法账号 ID（本空间曾绑定、现已解绑的记录在 channel_accounts 仍保留，允许保留提示）
      if (normalized.editorState.targetAccountIds.some((id) => !resolvedSnapshots.has(id))) {
        throw publishBatchError(422, 'DRAFT_VALIDATION_FAILED', '所选目标账号不属于当前工作空间');
      }

      const created = await this.repository.create(client, actor.workspaceId, {
        actorId: actor.userId,
        draft: normalized,
        keyHash,
        requestHash,
        resolvedSnapshots,
      });
      return { draft: created, replayed: false };
    }, { requireAdmin: false, disabled: publishingDisabled });

    if (!result.replayed) {
      await this.audit?.record({
        realm: 'tenant',
        actorId: actor.userId,
        workspaceId: actor.workspaceId,
        action: 'publish_draft.created',
        target: result.draft.draftId,
        detail: {
          assetCount: result.draft.assets.length,
          providers: result.draft.providers,
        },
      }, () => {
        this.logger.warn(`租户审计写入失败 action=publish_draft.created workspace=${actor.workspaceId} target=${result.draft.draftId}`);
      });
    }

    const [hydrated] = await this.hydrateDraftActors(actor.workspaceId, [result.draft]);
    return { draft: hydrated!, replayed: result.replayed };
  }

  async update(actor: ChannelWriteActor, rawId: string, body: unknown) {
    const id = draftIdParam(rawId);
    const expectedResourceVersion = parseExpectedVersion(
      body && typeof body === 'object' ? (body as Record<string, unknown>).expectedResourceVersion : undefined,
      true,
    )!;
    const normalized = normalizePublishDraftInput(body);

    if (!(await this.read(() => this.repository.isReady()))) {
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '草稿存储尚未就绪，请稍后再试');
    }

    const updated = await this.tenantWrite.run(actor, async (client, binding) => {
      if (!binding.publishing_enabled) throw publishingDisabled();
      const locked = await this.repository.lockDraftForUpdate(client, actor.workspaceId, id);
      if (!locked) throw draftNotFound();
      if (binding.actorRole !== 'admin' && locked.created_by !== actor.userId) {
        throw draftForbidden();
      }
      const currentVersion = Number(locked.resource_version);
      if (currentVersion !== expectedResourceVersion) {
        throw draftVersionConflict(currentVersion);
      }

      const assetIds = normalized.assets.map((a) => a.assetId);
      const verifiedSet = await this.repository.lockVerifiedAssets(client, actor.workspaceId, assetIds);
      if (assetIds.some((assetId) => !verifiedSet.has(assetId))) throw rejectedAssets();

      const resolvedSnapshots = await this.repository.loadWorkspaceAccountSnapshots(
        client,
        actor.workspaceId,
        normalized.editorState.targetAccountIds,
      );
      if (normalized.editorState.targetAccountIds.some((accId) => !resolvedSnapshots.has(accId))) {
        throw publishBatchError(422, 'DRAFT_VALIDATION_FAILED', '所选目标账号不属于当前工作空间');
      }

      const saved = await this.repository.update(client, actor.workspaceId, id, {
        actorId: actor.userId,
        draft: normalized,
        expectedResourceVersion,
        resolvedSnapshots,
      });
      if (!saved) throw draftVersionConflict(currentVersion);
      return saved;
    }, { requireAdmin: false, disabled: publishingDisabled });

    await this.audit?.record({
      realm: 'tenant',
      actorId: actor.userId,
      workspaceId: actor.workspaceId,
      action: 'publish_draft.updated',
      target: updated.draftId,
      detail: {
        assetCount: updated.assets.length,
        providers: updated.providers,
        resourceVersion: updated.resourceVersion,
      },
    }, () => {
      this.logger.warn(`租户审计写入失败 action=publish_draft.updated workspace=${actor.workspaceId} target=${updated.draftId}`);
    });

    const [hydrated] = await this.hydrateDraftActors(actor.workspaceId, [updated]);
    return hydrated!;
  }

  async remove(actor: ChannelWriteActor, rawId: string, rawExpectedVersion?: unknown) {
    const id = draftIdParam(rawId);
    const expectedVersion = parseExpectedVersion(rawExpectedVersion, false);

    if (!(await this.read(() => this.repository.isReady()))) {
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '草稿存储尚未就绪，请稍后再试');
    }

    const detachedCount = await this.tenantWrite.run(actor, async (client, binding) => {
      const locked = await this.repository.lockDraftForUpdate(client, actor.workspaceId, id);
      if (!locked) throw draftNotFound();
      if (binding.actorRole !== 'admin' && locked.created_by !== actor.userId) {
        throw draftForbidden();
      }
      const currentVersion = Number(locked.resource_version);
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw draftVersionConflict(currentVersion);
      }
      const detached = await this.repository.delete(client, actor.workspaceId, id);
      return detached.length;
    }, { requireAdmin: false, disabled: draftNotFound });

    await this.audit?.record({
      realm: 'tenant',
      actorId: actor.userId,
      workspaceId: actor.workspaceId,
      action: 'publish_draft.deleted',
      target: id,
      detail: { detachedAssetCount: detachedCount },
    }, () => {
      this.logger.warn(`租户审计写入失败 action=publish_draft.deleted workspace=${actor.workspaceId} target=${id}`);
    });

    return { deleted: true, draftId: id };
  }

  async openAssetPreview(
    workspaceId: string,
    rawDraftId: string,
    rawAssetId: string,
    rangeHeader: string | undefined,
    signal: AbortSignal,
  ) {
    const draftId = draftIdParam(rawDraftId);
    const assetId = channelWorkspaceId(rawAssetId);
    if (!assetId) throw draftNotFound();

    const asset = await this.read(() => this.repository.findPreviewAsset(workspaceId, draftId, assetId));
    if (!asset) throw publishBatchError(404, 'PUBLISH_ASSET_NOT_FOUND', '素材不存在或已失效');

    const parsedRange = parseSingleByteRange(rangeHeader);
    if (!parsedRange.valid) {
      throw rangeNotSatisfiable(asset.byteLength, '请求的字节范围无效');
    }
    if (parsedRange.start !== undefined && (asset.byteLength <= 0 || parsedRange.start >= asset.byteLength)) {
      throw rangeNotSatisfiable(asset.byteLength, '请求的字节范围超出文件大小');
    }

    try {
      const stream = await this.storage.readRange(workspaceId, asset.objectId, signal, parsedRange.normalized);
      return {
        body: stream.body,
        byteLength: asset.byteLength,
        contentLength: stream.contentLength ?? (stream.partial ? undefined : asset.byteLength),
        contentRange: stream.contentRange,
        mimeType: asset.mimeType,
        partial: stream.partial,
      };
    } catch (error) {
      if (error instanceof ChannelAssetObjectError && error.code === 'ASSET_OBJECT_RANGE_INVALID') {
        throw rangeNotSatisfiable(asset.byteLength, '请求的字节范围超出文件大小');
      }
      this.logger.warn(`草稿素材预览读取失败 workspace=${workspaceId} draft=${draftId} asset=${assetId}`);
      throw publishBatchError(503, 'ASSET_STORAGE_UNAVAILABLE', '素材存储暂不可用，请稍后重试');
    }
  }

  private async hydrateDraftActors(
    workspaceId: string,
    drafts: PublicPublishDraft[],
  ): Promise<PublicPublishDraft[]> {
    if (!this.prisma || !drafts.length) return drafts;
    const actorIds = [...new Set(drafts.flatMap((d) => [d.createdBy, d.updatedBy]).filter(Boolean))];
    if (!actorIds.length) return drafts;
    try {
      const memberships = await this.prisma.withWorkspace(workspaceId, (tx) => tx.membership.findMany({
        where: { workspaceId, userId: { in: actorIds } },
        select: { userId: true, user: { select: { email: true } } },
      }));
      const names = new Map(memberships.map((m) => [m.userId, displayActorName(null, m.user.email)]));
      return drafts.map((draft) => ({
        ...draft,
        createdByName: names.get(draft.createdBy) ?? null,
        updatedByName: names.get(draft.updatedBy) ?? null,
      }));
    } catch {
      this.logger.warn(`草稿作者姓名查询失败 workspace=${workspaceId}`);
      return drafts;
    }
  }

  private async read<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('草稿读取失败 ' + channelDatabaseErrorCode(error));
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '渠道存储暂不可用');
    }
  }
}
