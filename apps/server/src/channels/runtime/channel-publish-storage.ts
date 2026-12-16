import { addAbortSignal, Readable } from 'node:stream';
import {
  DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { DeclaredAsset } from '../assets/publish-asset-media.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';

export type ChannelStorageStatus = 'not_configured' | 'ready' | 'unavailable';

export class ChannelAssetObjectError extends Error {
  constructor(
    readonly code:
      | 'ASSET_OBJECT_ALREADY_EXISTS'
      | 'ASSET_OBJECT_BAD_DIGEST'
      | 'ASSET_OBJECT_RANGE_INVALID'
      | 'ASSET_OBJECT_UNAVAILABLE',
  ) {
    super(code);
  }
}

@Injectable()
export class ChannelPublishStorage implements OnModuleDestroy {
  private readonly bucket: string | undefined;
  private readonly client: S3Client | undefined;

  constructor(@Inject(CHANNEL_CONFIG) { publishingStorage }: ChannelConfig) {
    const { bucket, region, endpoint, forcePathStyle, accessKeyId, secretAccessKey, sessionToken } = publishingStorage;
    this.bucket = bucket;
    if (!bucket || Boolean(accessKeyId) !== Boolean(secretAccessKey)) return;
    this.client = new S3Client({
      region,
      endpoint,
      forcePathStyle,
      maxAttempts: 1,
      credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : undefined,
    });
  }

  get configured() {
    return this.client !== undefined;
  }

  async check(): Promise<ChannelStorageStatus> {
    if (!this.bucket) return 'not_configured';
    if (!this.client) return 'unavailable';
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), {
        abortSignal: AbortSignal.timeout(3_000),
      });
      return 'ready';
    } catch {
      return 'unavailable';
    }
  }

  async put(workspaceId: string, objectId: string, body: Readable, asset: DeclaredAsset, signal: AbortSignal): Promise<void> {
    const target = this.object(workspaceId, objectId);
    try {
      await target.client.send(new PutObjectCommand({
        Bucket: target.bucket,
        Key: target.key,
        Body: body,
        ContentLength: asset.byteLength,
        ContentType: asset.mimeType,
        ChecksumSHA256: Buffer.from(asset.sha256Hex, 'hex').toString('base64'),
        IfNoneMatch: '*',
      }), { abortSignal: signal });
    } catch (error) {
      const name = this.errorName(error);
      if (name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') {
        throw new ChannelAssetObjectError('ASSET_OBJECT_ALREADY_EXISTS');
      }
      if (name === 'BadDigest' || name === 'ChecksumMismatch') {
        throw new ChannelAssetObjectError('ASSET_OBJECT_BAD_DIGEST');
      }
      throw new ChannelAssetObjectError('ASSET_OBJECT_UNAVAILABLE');
    }
  }

  async read(workspaceId: string, objectId: string, signal: AbortSignal) {
    const { client, bucket, key } = this.object(workspaceId, objectId);
    try {
      const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
      if (!(object.Body instanceof Readable)) throw new ChannelAssetObjectError('ASSET_OBJECT_UNAVAILABLE');
      return {
        body: addAbortSignal(signal, object.Body),
        reportedMimeType: object.ContentType,
        reportedSize: object.ContentLength,
      };
    } catch {
      throw new ChannelAssetObjectError('ASSET_OBJECT_UNAVAILABLE');
    }
  }

  /** 支持图片整包读取与 MP4 视频 HTTP Range 分段读取（仅接受合法单区间 bytes=start-end）。 */
  async readRange(workspaceId: string, objectId: string, signal: AbortSignal, range?: string) {
    const { client, bucket, key } = this.object(workspaceId, objectId);
    try {
      const object = await client.send(new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(range ? { Range: range } : {}),
      }), { abortSignal: signal });
      if (!(object.Body instanceof Readable)) throw new ChannelAssetObjectError('ASSET_OBJECT_UNAVAILABLE');
      return {
        body: addAbortSignal(signal, object.Body),
        contentLength: object.ContentLength,
        contentRange: object.ContentRange,
        reportedMimeType: object.ContentType,
        partial: Boolean(range && object.ContentRange),
      };
    } catch (error) {
      const name = this.errorName(error);
      const httpStatus = typeof error === 'object' && error !== null
        ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
        : undefined;
      if (name === 'InvalidRange' || httpStatus === 416) {
        throw new ChannelAssetObjectError('ASSET_OBJECT_RANGE_INVALID');
      }
      throw new ChannelAssetObjectError('ASSET_OBJECT_UNAVAILABLE');
    }
  }

  async delete(workspaceId: string, objectId: string): Promise<void> {
    const { client, bucket, key } = this.object(workspaceId, objectId);
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(15_000) });
    } catch (error) {
      if (this.errorName(error) !== 'NoSuchKey') throw new ChannelAssetObjectError('ASSET_OBJECT_UNAVAILABLE');
    }
  }

  onModuleDestroy(): void {
    this.client?.destroy();
  }

  private object(rawWorkspaceId: string, rawObjectId: string) {
    const workspaceId = channelWorkspaceId(rawWorkspaceId);
    const objectId = channelWorkspaceId(rawObjectId);
    if (!this.client || !this.bucket || !workspaceId || !objectId) {
      throw new ChannelAssetObjectError('ASSET_OBJECT_UNAVAILABLE');
    }
    return { client: this.client, bucket: this.bucket, key: `publishing/${workspaceId}/${objectId}` };
  }

  private errorName(error: unknown) {
    return typeof error === 'object' && error !== null ? (error as { name?: string }).name : undefined;
  }
}
