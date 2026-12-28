import { HttpException, Injectable, Logger } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { ChannelAssetObjectError, ChannelPublishStorage } from '../runtime/channel-publish-storage.js';
import { assetError, assetNotFound, assetStorageUnavailable } from './channel-asset-errors.js';
import { assetDeclaration, ChannelAssetRepository, publicAsset, type AssetRow } from './channel-asset.repository.js';
import { meterAssetUpload } from './metered-asset-upload.js';
import {
  AssetValidationError, isPublishImageMime, isPublishVideoMime, MAX_PUBLISH_VIDEO_BYTES,
  P0_PUBLISH_IMAGE_BYTES, verifyAssetMedia, type PublishAssetKind, type PublishAssetMime,
} from './publish-asset-media.js';

type UploadHeaders = Readonly<{ length?: string; mimeType?: string; encoding?: string }>;
type DeclareBody = Readonly<{ kind?: unknown; mimeType?: unknown; byteLength?: unknown; sha256Hex?: unknown }>;

const uploadTimeoutMs = 35_000;

function publicId(value: string): string {
  const id = channelWorkspaceId(value);
  if (!id) throw assetNotFound();
  return id;
}

function validationError() {
  return assetError(422, 'ASSET_VALIDATION_FAILED', '上传的素材与声明不符或媒体格式无效');
}

function invalidAssetState() {
  return assetError(409, 'ASSET_STATE_INVALID', '素材当前无法上传，请读取最新状态');
}

@Injectable()
export class ChannelAssetService {
  private readonly logger = new Logger(ChannelAssetService.name);

  constructor(
    private readonly repository: ChannelAssetRepository,
    private readonly storage: ChannelPublishStorage,
  ) {}

  async declare(workspaceId: string, body: DeclareBody) {
    const { mimeType, byteLength, sha256Hex } = body;
    const rawKind = body.kind === undefined ? 'image' : body.kind;
    if (rawKind !== 'image' && rawKind !== 'video') {
      throw assetError(422, 'ASSET_DECLARATION_INVALID', '素材类型仅支持图片或 MP4 视频');
    }
    const kind: PublishAssetKind = rawKind;
    if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 1
      || typeof sha256Hex !== 'string' || !/^[a-f0-9]{64}$/.test(sha256Hex)) {
      throw assetError(422, 'ASSET_DECLARATION_INVALID', '请声明有效的素材类型、字节数和 SHA-256');
    }
    const declaredMime: PublishAssetMime | undefined = kind === 'image'
      ? (isPublishImageMime(mimeType) ? mimeType : undefined)
      : (isPublishVideoMime(mimeType) ? mimeType : undefined);
    if (!declaredMime) {
      throw assetError(422, 'ASSET_DECLARATION_INVALID', kind === 'image'
        ? '图片仅支持 JPEG、PNG 或 WebP'
        : '视频仅支持 video/mp4');
    }
    const limit = kind === 'image' ? P0_PUBLISH_IMAGE_BYTES : MAX_PUBLISH_VIDEO_BYTES;
    if (byteLength > limit) {
      throw assetError(413, 'ASSET_SIZE_EXCEEDED', kind === 'image'
        ? '图片超过 10,000,000 字节单图上传上限'
        : '视频超过 100,000,000 字节单视频上限');
    }
    const row = await this.database(() => this.repository.declare(workspaceId, {
      kind, mimeType: declaredMime, byteLength, sha256Hex,
    }));
    return publicAsset(row);
  }

  async get(workspaceId: string, rawId: string) {
    return publicAsset(await this.requireAsset(workspaceId, publicId(rawId)));
  }

  async cancel(workspaceId: string, rawId: string, userId: string) {
    const asset = await this.database(() => this.repository.cancel(workspaceId, publicId(rawId), userId));
    return { ...publicAsset(asset), cleanupRequestId: asset.id };
  }

  async upload(workspaceId: string, rawId: string, source: Readable, headers: UploadHeaders, caller: AbortSignal) {
    const id = publicId(rawId);
    const row = await this.requireAsset(workspaceId, id);
    const declaration = assetDeclaration(row);
    this.checkHeaders(headers, row);
    if (caller.aborted) throw invalidAssetState();
    if (row.status === 'verified') return this.verifyReplay(source, row, caller);
    if (row.status !== 'pending_upload') throw invalidAssetState();
    if (!this.storage.configured) throw assetStorageUnavailable();

    const claimed = await this.database(() => this.repository.claim(workspaceId, row));
    if (!claimed?.upload_claim_id) {
      const latest = await this.requireAsset(workspaceId, id);
      if (latest.status === 'verified') return this.verifyReplay(source, latest, caller);
      throw invalidAssetState();
    }

    const claimId = claimed.upload_claim_id;
    if (caller.aborted) {
      // 领取期间客户端已断开，没有发起 PUT，清理无需等上传租约到期。
      await this.rejectAndRead(workspaceId, id, claimId, true);
      throw invalidAssetState();
    }
    const timeout = AbortSignal.timeout(uploadTimeoutMs);
    const stopped = new AbortController();
    const signal = AbortSignal.any([caller, timeout, stopped.signal]);
    const metered = meterAssetUpload(source, declaration, signal);
    let acknowledgedPut = false;
    try {
      const stored = this.storage.put(workspaceId, claimed.object_id, metered.stream, declaration, signal)
        .then(() => { acknowledgedPut = true; });
      await Promise.all([stored, finished(metered.stream, { cleanup: true })]);

      const storedObject = await this.storage.read(workspaceId, claimed.object_id, signal);
      if (storedObject.reportedSize !== undefined && storedObject.reportedSize !== declaration.byteLength) {
        storedObject.body.destroy();
        throw new AssetValidationError();
      }
      const actual = await verifyAssetMedia(storedObject.body, declaration, storedObject.reportedMimeType, signal);
      signal.throwIfAborted();
      const verified = await this.database(() => this.repository.markVerified(workspaceId, id, claimId, actual));
      if (!verified) throw invalidAssetState();
      return publicAsset(verified);
    } catch (error) {
      stopped.abort();
      metered.close();
      const outcome = await this.rejectAndRead(workspaceId, id, claimId, acknowledgedPut);
      if (outcome?.status === 'verified' && outcome.object_id === claimed.object_id) return publicAsset(outcome);
      this.throwUploadError(error, metered.invalid(), timeout.aborted);
    } finally {
      metered.close();
    }
  }

  private async verifyReplay(source: Readable, row: AssetRow, caller: AbortSignal) {
    // 抢占未成功时还会查询最新状态，等待期间请求可能已经断开。
    if (caller.aborted) throw invalidAssetState();
    const timeout = AbortSignal.timeout(uploadTimeoutMs);
    const signal = AbortSignal.any([caller, timeout]);
    const declaration = assetDeclaration(row);
    const metered = meterAssetUpload(source, declaration, signal);
    try {
      await verifyAssetMedia(metered.stream, declaration, undefined, signal);
      // 重传校验期间孤立素材可能已被回收，不能用读取请求体之前的状态确认成功。
      const latest = await this.requireAsset(row.workspace_id, row.id);
      if (latest.status !== 'verified' || latest.cleanup_required || latest.object_id !== row.object_id) {
        throw invalidAssetState();
      }
      return publicAsset(latest);
    } catch (error) {
      this.throwUploadError(error, metered.invalid(), timeout.aborted);
    } finally {
      metered.close();
    }
  }

  private checkHeaders(headers: UploadHeaders, row: AssetRow): void {
    const limit = row.kind === 'image' ? P0_PUBLISH_IMAGE_BYTES : MAX_PUBLISH_VIDEO_BYTES;
    const mimeMatchesKind = row.kind === 'image'
      ? isPublishImageMime(row.declared_mime_type)
      : isPublishVideoMime(row.declared_mime_type);
    if (!mimeMatchesKind || Number(row.declared_size) > limit) {
      throw assetError(422, 'ASSET_DECLARATION_INVALID', '此素材不符合当前素材上传规则');
    }
    if (headers.length === undefined) {
      throw assetError(411, 'CONTENT_LENGTH_REQUIRED', '上传时需要 Content-Length');
    }
    if (!/^[1-9][0-9]*$/.test(headers.length) || Number(headers.length) !== Number(row.declared_size)
      || headers.mimeType !== row.declared_mime_type || (headers.encoding !== undefined && headers.encoding !== 'identity')) {
      throw validationError();
    }
  }

  private async requireAsset(workspaceId: string, id: string) {
    const row = await this.database(() => this.repository.find(workspaceId, id));
    if (!row || row.status === 'deleted') throw assetNotFound();
    return row;
  }

  private async rejectAndRead(workspaceId: string, id: string, claimId: string, canReleaseClaim: boolean) {
    try {
      await this.repository.markRejected(workspaceId, id, claimId, canReleaseClaim);
      return await this.repository.find(workspaceId, id);
    } catch (error) {
      // The upload claim already makes the object eligible for cleanup after its lease.
      this.logger.warn('素材回收状态待确认 ' + channelDatabaseErrorCode(error));
      return undefined;
    }
  }

  private throwUploadError(error: unknown, invalid: boolean, timedOut: boolean): never {
    if (invalid || error instanceof AssetValidationError
      || (error instanceof ChannelAssetObjectError && error.code === 'ASSET_OBJECT_BAD_DIGEST')) {
      throw validationError();
    }
    if (timedOut) throw assetError(504, 'ASSET_UPLOAD_DEADLINE_EXCEEDED', '素材上传超过处理时限');
    if (error instanceof ChannelAssetObjectError && error.code === 'ASSET_OBJECT_ALREADY_EXISTS') {
      throw invalidAssetState();
    }
    if (error instanceof HttpException) throw error;
    throw assetStorageUnavailable();
  }

  private async database<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('渠道素材事务失败 ' + channelDatabaseErrorCode(error));
      throw assetError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '渠道素材记录暂不可用');
    }
  }
}
