import { setTimeout as pause } from 'node:timers/promises';
import { decryptPii, encryptPii, type PiiKeyring } from '../../shared/pii-crypto.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { isPublishImageMime } from '../assets/publish-asset-media.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import {
  inferPublishForm, MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS, TIKTOK_PRIVACY_LEVELS, tiktokPublishDefinition,
  type PlatformOptions, type TikTokPrivacyLevel,
} from './publish-batch-policy.js';
import {
  containsInboxFallback, invalidResult, matchesSubmission, platformResult, preparedFailure, publishedReference,
  publicationReceipt, rejected, safeString, unknownResult,
} from './publish-execution-result.js';
import {
  PublishPreparationError, type FrozenPublishAsset, type PublishCompletion, type PublishExecution,
  type PublishExecutionRoute, type PublishStatusInspection, type PublishStatusRequest, type PublishWork,
  type VerifiedPublishImage, type VerifiedPublishVideo,
} from './publish-execution.types.js';
import { isRecord, UploadPostPublishClient } from './upload-post-publish-client.js';

export const tiktokPublishRoute: PublishExecutionRoute = Object.freeze({
  provider: tiktokPublishDefinition.provider,
  executionAdapter: tiktokPublishDefinition.executionAdapter,
  capabilityVersion: tiktokPublishDefinition.constraintVersion,
});

const publishResultPurpose = 'channels:publishing:result';
const inboxFallback = { kind: 'action_required', errorCode: 'TIKTOK_INBOX_FALLBACK_REJECTED' } as const;

/**
 * TikTok（Upload-Post）执行合同：
 * - 旧 tiktok_images：单图直发，保留原图片路径行为；
 * - 新 tiktok_video：单条 MP4，`post_mode=DIRECT_POST` 且 `disable_inbox_fallback=true`，
 *   发送已确认的可见范围、互动、AI 与商业披露字段；隐私值绝不默认公开；
 * - 只进入草稿箱/收件箱的回退必须失败；
 * - 作品链接命中 tiktok.com 白名单时公开可读，私密成功保留私有引用。
 */
export class TikTokPublishExecution implements PublishExecution {
  readonly route = tiktokPublishRoute;

  constructor(private readonly client: UploadPostPublishClient, private readonly keyring: PiiKeyring) {}

  validate(work: PublishWork, assets: readonly FrozenPublishAsset[]): void {
    try {
      const structureValid = assets.every((asset, index) => asset.order === index + 1
        && Boolean(asset.objectId && channelWorkspaceId(asset.objectId) && asset.sha256Hex
          && /^[a-f0-9]{64}$/.test(asset.sha256Hex))
        && (asset.role === 'video'
          ? asset.mimeType === 'video/mp4'
          : asset.role === 'image' && isPublishImageMime(asset.mimeType)));
      if (!structureValid) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      if (!isRecord(work.platformOptions)) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      tiktokPublishDefinition.validate({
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
    if (form === 'tiktok_video' ? !(video && images.length === 0)
      : !(form === 'tiktok_images' && images.length === 1 && !video)) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    const target = this.decodeTarget(work.workspaceId, work.frozenTarget);
    if (!isRecord(work.platformOptions)) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    const options = work.platformOptions;
    const rawPrivacyLevel = options.privacyLevel;
    if (rawPrivacyLevel === undefined) {
      throw new PublishPreparationError('PUBLISH_SETTINGS_REQUIRED', 'failed');
    }
    if (typeof rawPrivacyLevel !== 'string'
      || !(TIKTOK_PRIVACY_LEVELS as readonly string[]).includes(rawPrivacyLevel)) {
      throw new PublishPreparationError('PLATFORM_CONSTRAINT_REJECTED', 'failed');
    }
    const privacyLevel = rawPrivacyLevel as TikTokPrivacyLevel;
    if (options.brandContent === true && privacyLevel === 'SELF_ONLY') {
      throw new PublishPreparationError('PUBLISH_SETTINGS_CONFLICT', 'failed');
    }
    const booleans = {
      disable_comment: booleanField(options.disableComment),
      disable_duet: booleanField(options.disableDuet),
      disable_stitch: booleanField(options.disableStitch),
    };
    if (form === 'tiktok_video') {
      const fields = {
        user: target.profile,
        'platform[]': this.route.provider,
        title: work.body,
        async_upload: 'true',
        tiktok_title: work.body,
        post_mode: 'DIRECT_POST',
        disable_inbox_fallback: 'true',
        privacy_level: privacyLevel,
        ...booleans,
        is_aigc: booleanField(options.isAiGenerated),
        brand_content_toggle: booleanField(options.brandContent),
        brand_organic_toggle: booleanField(options.brandOrganic),
      };
      return {
        submit: async (requestId: string, signal: AbortSignal): Promise<PublishCompletion> => {
          if (requestId !== work.attemptId) return invalidResult;
          const reply = await this.client.submitVideo(requestId, fields, video!, signal);
          if (!matchesSubmission(reply.body, this.route.provider, requestId, target.profile)) return invalidResult;
          if (reply.status < 200 || reply.status >= 300) return this.rejectedReply(reply.status, reply.body);
          if (containsInboxFallback(reply.body)) return inboxFallback;
          if (reply.body.request_id === undefined) return this.mapPlatform(work.workspaceId, requestId, reply.body, target.profile);
          if (reply.body.request_id !== requestId) return invalidResult;
          if (reply.body.status === 'completed') return this.mapPlatform(work.workspaceId, requestId, reply.body, target.profile);

          for (;;) {
            await pause(5_000, undefined, { signal });
            const result = await this.readStatus(work.workspaceId, requestId, target.profile, signal);
            if (result.kind !== 'pending') return result;
          }
        },
      };
    }

    if (form === 'tiktok_images' && work.body.length > MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS) {
      throw new PublishPreparationError('PLATFORM_CONSTRAINT_REJECTED', 'failed');
    }

    const fields = {
      user: target.profile,
      'platform[]': this.route.provider,
      title: work.body,
      async_upload: 'true',
      tiktok_title: work.body,
      post_mode: 'DIRECT_POST',
      disable_inbox_fallback: 'true',
      privacy_level: privacyLevel,
      disable_comment: booleanField(options.disableComment),
      is_ai_generated: booleanField(options.isAiGenerated),
      brand_content_toggle: booleanField(options.brandContent),
      brand_organic_toggle: booleanField(options.brandOrganic),
    };
    return {
      submit: async (requestId: string, signal: AbortSignal): Promise<PublishCompletion> => {
        if (requestId !== work.attemptId) return invalidResult;
        const reply = await this.client.submitPhotos(requestId, fields, images, signal);
        if (!matchesSubmission(reply.body, this.route.provider, requestId, target.profile)) return invalidResult;
        if (reply.status < 200 || reply.status >= 300) return this.rejectedReply(reply.status, reply.body);
        if (containsInboxFallback(reply.body)) return inboxFallback;
        if (reply.body.request_id === undefined) return this.mapPlatform(work.workspaceId, requestId, reply.body, target.profile);
        if (reply.body.request_id !== requestId) return invalidResult;
        if (reply.body.status === 'completed') return this.mapPlatform(work.workspaceId, requestId, reply.body, target.profile);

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
          this.keyring, workspaceId, target.destinationRefCiphertext, destinationPurpose('tiktok'),
        ));
        if (!isRecord(decoded) || decoded.provider !== 'tiktok' || !safeString(decoded.destinationRef, 512)) {
          throw new Error('TIKTOK_DESTINATION_INVALID');
        }
      } catch {
        throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
      }
    }
    return { profile: target.upstreamProfileUsername };
  }

  private rejectedReply(status: number, body: Readonly<Record<string, unknown>>): PublishCompletion {
    if (containsInboxFallback(body)) return inboxFallback;
    return rejected(status, body);
  }

  private async readStatus(
    workspaceId: string, requestId: string, profile: string, signal: AbortSignal,
  ): Promise<PublishStatusInspection> {
    const { status, body } = await this.client.status(requestId, signal);
    if (status >= 500) throw new Error('UPLOAD_POST_STATUS_UNAVAILABLE');
    if (status < 200 || status >= 300) return unknownResult;
    if (body.request_id !== requestId || !matchesSubmission(body, this.route.provider, requestId, profile)) return invalidResult;
    if (containsInboxFallback(body)) return inboxFallback;
    if (typeof body.status === 'string' && ['pending', 'queued', 'processing', 'in_progress'].includes(body.status)) {
      return { kind: 'pending' } as const;
    }
    return body.status === 'completed' ? this.mapPlatform(workspaceId, requestId, body, profile) : unknownResult;
  }

  private mapPlatform(workspaceId: string, requestId: string, body: Record<string, unknown>, profile: string): PublishCompletion {
    const platform = platformResult(body, 'tiktok');
    if (!platform || (platform.platform !== undefined && platform.platform !== 'tiktok')) return invalidResult;
    if (containsInboxFallback(platform)) return inboxFallback;
    const receipt = publicationReceipt('tiktok', body, platform);
    if (receipt.issue) return receipt.issue;
    const reference = publishedReference(receipt, 'tiktok', requestId, profile);
    if (!reference) return invalidResult;
    const { publicUrl } = receipt;
    if (receipt.suppliedUrl && !publicUrl) return invalidResult;
    const referenceCiphertext = encryptPii(
      this.keyring, workspaceId, 'tiktok:' + reference,
      publishResultPurpose,
    );
    // 私密/仅本人可见的直发成功没有公开链接，保留私有引用并按“私密成功”展示。
    return { kind: 'succeeded', referenceCiphertext, publicUrl };
  }
}

function booleanField(value: unknown): string {
  return value === true ? 'true' : 'false';
}
