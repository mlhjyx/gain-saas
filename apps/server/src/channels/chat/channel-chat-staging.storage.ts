import {
  DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Readable } from 'node:stream';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';

/**
 * CH-23 聊天命令附件暂存：复用渠道 S3 凭据，但使用独立命名空间
 * `ws/<workspaceId>/chat-staging/<commandId>/<attachmentId>`，与发布素材隔离。
 * 暂存对象在命令终态（CH-24 投递完成）或清理债务处理时删除。
 */
@Injectable()
export class ChannelChatStagingStorage implements OnModuleDestroy {
  private readonly bucket: string | undefined;
  private readonly client: S3Client | undefined;

  constructor(@Inject(CHANNEL_CONFIG) { publishingStorage }: ChannelConfig) {
    const { bucket, region, endpoint, forcePathStyle, accessKeyId, secretAccessKey, sessionToken } = publishingStorage;
    this.bucket = bucket;
    if (!bucket || Boolean(accessKeyId) !== Boolean(secretAccessKey)) return;
    this.client = new S3Client({
      region, endpoint, forcePathStyle, maxAttempts: 1,
      credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : undefined,
    });
  }

  get configured(): boolean {
    return this.client !== undefined;
  }

  async put(workspaceId: string, commandId: string, attachmentId: string, body: Buffer, mimeType: string, sha256Hex: string): Promise<string> {
    const target = this.target(workspaceId, commandId, attachmentId);
    await target.client.send(new PutObjectCommand({
      Bucket: target.bucket,
      Key: target.key,
      Body: body,
      ContentLength: body.length,
      ContentType: mimeType,
      ChecksumSHA256: Buffer.from(sha256Hex, 'hex').toString('base64'),
      IfNoneMatch: '*',
    }), { abortSignal: AbortSignal.timeout(10_000) });
    return target.key;
  }

  async read(workspaceId: string, objectKey: string): Promise<{ body: Readable; mimeType?: string; size?: number }> {
    const parsed = this.parseKey(workspaceId, objectKey);
    const object = await parsed.client.send(new GetObjectCommand({ Bucket: parsed.bucket, Key: objectKey }), {
      abortSignal: AbortSignal.timeout(10_000),
    });
    if (!(object.Body instanceof Readable)) throw new Error('CHAT_STAGING_UNAVAILABLE');
    return { body: object.Body, mimeType: object.ContentType, size: object.ContentLength };
  }

  /** CH-R07：列出超过保留期的聊天暂存对象，仅限本空间 chat-staging 前缀。 */
  async listStaleObjects(workspaceId: string, olderThan: Date): Promise<Array<{ key: string; lastModified: Date }>> {
    if (!this.client || !this.bucket) throw new Error('CHAT_STAGING_NOT_CONFIGURED');
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) throw new Error('CHAT_STAGING_KEY_INVALID');
    const prefix = `ws/${workspaceId}/chat-staging/`;
    const result: Array<{ key: string; lastModified: Date }> = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000,
      }), { abortSignal: AbortSignal.timeout(10_000) });
      for (const object of page.Contents ?? []) {
        if (!object.Key || !object.LastModified || object.LastModified >= olderThan) continue;
        result.push({ key: object.Key, lastModified: object.LastModified });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return result;
  }

  async deleteObject(workspaceId: string, objectKey: string): Promise<void> {
    const parsed = this.parseKey(workspaceId, objectKey);
    await parsed.client.send(new DeleteObjectCommand({ Bucket: parsed.bucket, Key: objectKey }), {
      abortSignal: AbortSignal.timeout(10_000),
    });
  }

  private target(workspaceId: string, commandId: string, attachmentId: string) {
    if (!this.client || !this.bucket) throw new Error('CHAT_STAGING_NOT_CONFIGURED');
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId) || !/^[0-9a-f-]{36}$/i.test(commandId) || !/^[0-9a-f-]{36}$/i.test(attachmentId)) {
      throw new Error('CHAT_STAGING_KEY_INVALID');
    }
    return { client: this.client, bucket: this.bucket, key: `ws/${workspaceId}/chat-staging/${commandId}/${attachmentId}` };
  }

  private parseKey(workspaceId: string, objectKey: string) {
    if (!this.client || !this.bucket) throw new Error('CHAT_STAGING_NOT_CONFIGURED');
    if (!objectKey.startsWith(`ws/${workspaceId}/chat-staging/`)) throw new Error('CHAT_STAGING_KEY_INVALID');
    return { client: this.client, bucket: this.bucket };
  }

  onModuleDestroy(): void {
    this.client?.destroy();
  }
}
