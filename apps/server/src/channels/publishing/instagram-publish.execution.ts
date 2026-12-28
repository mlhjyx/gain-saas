import { setTimeout as pause } from 'node:timers/promises';
import { decryptPii, encryptPii, type PiiKeyring } from '../../shared/pii-crypto.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { assertInstagramImageDimensions } from './publish-platform-contracts.js';
import { inferPublishForm, instagramPublishDefinition, type PlatformOptions } from './publish-batch-policy.js';
import {
  invalidResult, matchesSubmission, platformResult, preparedFailure, publicationReceipt, publishedReference,
  rejected, safeString, unknownResult,
} from './publish-execution-result.js';
import {
  PublishPreparationError, type FrozenPublishAsset, type PublishCompletion, type PublishExecution,
  type PublishExecutionRoute, type PublishStatusInspection, type PublishStatusRequest, type PublishWork,
  type VerifiedPublishImage, type VerifiedPublishVideo,
} from './publish-execution.types.js';
import { isRecord, UploadPostPublishClient } from './upload-post-publish-client.js';

export const instagramPublishRoute: PublishExecutionRoute = Object.freeze({
  provider: instagramPublishDefinition.provider,
  executionAdapter: instagramPublishDefinition.executionAdapter,
  capabilityVersion: instagramPublishDefinition.constraintVersion,
});

const publishResultPurpose = 'channels:publishing:result';
const pendingStatuses = ['pending', 'queued', 'processing', 'in_progress', 'publishing'] as const;

/**
 * Instagram（Upload-Post）执行合同：
 * - instagram_image：单张 JPEG/PNG 发布到动态，`media_type=IMAGE`，说明走 `instagram_description`；
 * - instagram_reel：单条 MP4 发布为普通 Reel，`media_type=REELS`、默认 `share_to_feed=true`；
 * - AI 标记开启时传 `is_ai_generated=true`；
 * - 作品链接命中 instagram.com /p/、/reel/ 白名单时公开可读；私密成功保留私有引用。
 */
export class InstagramPublishExecution implements PublishExecution {
  readonly route = instagramPublishRoute;

  constructor(private readonly client: UploadPostPublishClient, private readonly keyring: PiiKeyring) {}

  validate(work: PublishWork, assets: readonly FrozenPublishAsset[]): void {
    try {
      const structureValid = assets.every((asset, index) => asset.order === index + 1
        && Boolean(asset.objectId && channelWorkspaceId(asset.objectId) && asset.sha256Hex
          && /^[a-f0-9]{64}$/.test(asset.sha256Hex))
        && (asset.role === 'video'
          ? asset.mimeType === 'video/mp4'
          : asset.role === 'image' && (asset.mimeType === 'image/jpeg' || asset.mimeType === 'image/png')));
      if (!structureValid) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      if (!isRecord(work.platformOptions)) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      instagramPublishDefinition.validate({
        text: work.body,
        contentType: work.contentType,
        options: work.platformOptions as PlatformOptions,
        linksReleased: true,
        assets: assets.map((asset) => ({
          kind: asset.role === 'video' ? 'video' : 'image',
          mimeType: asset.mimeType ?? '',
          byteLength: asset.byteLength,
          durationMs: asset.durationMs,
          width: asset.width,
          height: asset.height,
          videoCodec: asset.videoCodec,
          audioCodec: asset.audioCodec,
        })),
      });
    } catch (error) {
      throw preparedFailure(error);
    }
  }

  prepare(work: PublishWork, images: readonly VerifiedPublishImage[], video?: VerifiedPublishVideo) {
    const form = inferPublishForm({ provider: this.route.provider, contentType: work.contentType });
    if (form === 'instagram_reel' ? !(video && images.length === 0)
      : !(form === 'instagram_image' && images.length === 1 && !video)) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    if (form === 'instagram_image') {
      // 执行期用已验证图片的解析尺寸再核对一次 IG 规格。
      try {
        const image = images[0]!;
        assertInstagramImageDimensions(image.width ?? Number.NaN, image.height ?? Number.NaN);
      } catch (error) {
        throw preparedFailure(error);
      }
    }
    const target = this.decodeTarget(work.workspaceId, work.frozenTarget);
    const options = isRecord(work.platformOptions) ? work.platformOptions : {};
    const description = work.body;
    const ai = options.isAiGenerated === true;
    const fields = {
      user: target.profile,
      'platform[]': this.route.provider,
      title: description,
      async_upload: 'true',
      instagram_description: description,
      ...(ai ? { is_ai_generated: 'true' } : {}),
      ...(form === 'instagram_reel'
        ? { media_type: 'REELS', share_to_feed: options.shareToFeed === false ? 'false' : 'true' }
        : { media_type: 'IMAGE' }),
    };
    return {
      submit: async (requestId: string, signal: AbortSignal): Promise<PublishCompletion> => {
        if (requestId !== work.attemptId) return invalidResult;
        const reply = video
          ? await this.client.submitVideo(requestId, fields, video, signal)
          : await this.client.submitPhotos(requestId, fields, images, signal);
        if (!matchesSubmission(reply.body, this.route.provider, requestId, target.profile)) return invalidResult;
        if (reply.status < 200 || reply.status >= 300) return rejected(reply.status, reply.body);
        if (reply.body.request_id === undefined) {
          const mapped = this.mapPlatform(work.workspaceId, requestId, reply.body, target.profile);
          return mapped.kind === 'pending' ? unknownResult : mapped;
        }
        if (reply.body.request_id !== requestId) return invalidResult;
        if (reply.body.status === 'completed') {
          const mapped = this.mapPlatform(work.workspaceId, requestId, reply.body, target.profile);
          if (mapped.kind !== 'pending') return mapped;
        }

        for (;;) {
          await pause(5_000, undefined, { signal });
          const result = await this.readStatus(work.workspaceId, requestId, target.profile, signal);
          if (result.kind !== 'pending') return result;
        }
      },
    };
  }

  async inspectResult(original: PublishStatusRequest, signal: AbortSignal): Promise<PublishStatusInspection> {
    const { workspaceId, requestId, frozenTarget } = original;
    let profile: string;
    try {
      profile = this.decodeTarget(workspaceId, frozenTarget).profile;
    } catch (error) {
      if (error instanceof PublishPreparationError) return invalidResult;
      throw error;
    }
    return this.readStatus(workspaceId, requestId, profile, signal);
  }

  private decodeTarget(workspaceId: string, target: unknown) {
    if (!isRecord(target) || !safeString(target.upstreamProfileUsername, 128)
      || !channelWorkspaceId(typeof target.authorizationId === 'string' ? target.authorizationId : '')) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    if (typeof target.destinationRefCiphertext === 'string') {
      try {
        const decoded: unknown = JSON.parse(decryptPii(
          this.keyring, workspaceId, target.destinationRefCiphertext, destinationPurpose('instagram'),
        ));
        if (!isRecord(decoded) || decoded.provider !== 'instagram' || !safeString(decoded.destinationRef, 512)) {
          throw new Error('INSTAGRAM_DESTINATION_INVALID');
        }
      } catch {
        throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
      }
    }
    return { profile: target.upstreamProfileUsername };
  }

  private async readStatus(
    workspaceId: string, requestId: string, profile: string, signal: AbortSignal,
  ): Promise<PublishStatusInspection> {
    const { status, body } = await this.client.status(requestId, signal);
    if (status >= 500) throw new Error('UPLOAD_POST_STATUS_UNAVAILABLE');
    if (status < 200 || status >= 300) return unknownResult;
    if (body.request_id !== requestId || !matchesSubmission(body, this.route.provider, requestId, profile)) return invalidResult;
    if (typeof body.status === 'string'
      && (pendingStatuses as readonly string[]).includes(body.status)) return { kind: 'pending' } as const;
    return body.status === 'completed' ? this.mapPlatform(workspaceId, requestId, body, profile) : unknownResult;
  }

  private mapPlatform(
    workspaceId: string, requestId: string, body: Record<string, unknown>, profile: string,
  ): PublishCompletion | { kind: 'pending' } {
    const platform = platformResult(body, 'instagram');
    if (!platform || (platform.platform !== undefined && platform.platform !== 'instagram')) return invalidResult;
    const status = platform.status;
    // Reel 容器可能仍在处理：继续用原 request_id 回查，不能当失败或成功。
    if (typeof status === 'string' && (pendingStatuses as readonly string[]).includes(status)) {
      if (platform.success !== undefined || platform.published === true) return invalidResult;
      return { kind: 'pending' } as const;
    }
    const receipt = publicationReceipt('instagram', body, platform);
    if (receipt.issue) return receipt.issue;
    const reference = publishedReference(receipt, 'instagram', requestId, profile);
    if (!reference) return invalidResult;
    const { publicUrl } = receipt;
    if (receipt.suppliedUrl && !publicUrl) return invalidResult;
    const referenceCiphertext = encryptPii(
      this.keyring, workspaceId, 'instagram:' + reference,
      publishResultPurpose,
    );
    // 私密/无公开链接的发布成功保留私有引用，不能用临时 ID 冒充公开链接。
    return { kind: 'succeeded', referenceCiphertext, publicUrl };
  }
}
