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
  containsInboxFallback, invalidResult, platformResult, preparedFailure, rejected, safeString,
  safePublicResultUrl, unknownResult,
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
const privateSuccess = { kind: 'action_required', errorCode: 'TIKTOK_INBOX_FALLBACK_REJECTED' } as const;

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
          if (reply.status < 200 || reply.status >= 300) return this.rejectedReply(reply.status, reply.body);
          if (containsInboxFallback(reply.body)) return privateSuccess;
          if (reply.body.request_id === undefined) return this.mapPlatform(work.workspaceId, requestId, reply.body);
          if (reply.body.request_id !== requestId) return invalidResult;

          for (;;) {
            await pause(5_000, undefined, { signal });
            const result = await this.readStatus(work.workspaceId, requestId, signal);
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
        if (reply.status < 200 || reply.status >= 300) return this.rejectedReply(reply.status, reply.body);
        if (containsInboxFallback(reply.body)) return privateSuccess;
        if (reply.body.request_id === undefined) return this.mapPlatform(work.workspaceId, requestId, reply.body);
        if (reply.body.request_id !== requestId) return invalidResult;

        for (;;) {
          await pause(5_000, undefined, { signal });
          const result = await this.readStatus(work.workspaceId, requestId, signal);
          if (result.kind !== 'pending') return result;
        }
      },
    };
  }

  async inspectResult(original: PublishStatusRequest, signal: AbortSignal): Promise<PublishStatusInspection> {
    const { workspaceId, requestId, frozenTarget } = original;
    try {
      this.decodeTarget(workspaceId, frozenTarget);
    } catch (error) {
      if (error instanceof PublishPreparationError) return invalidResult;
      throw error;
    }
    return this.readStatus(workspaceId, requestId, signal);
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
    if (containsInboxFallback(body)) return privateSuccess;
    return rejected(status, body);
  }

  private async readStatus(
    workspaceId: string, requestId: string, signal: AbortSignal,
  ): Promise<PublishStatusInspection> {
    const { status, body } = await this.client.status(requestId, signal);
    if (status >= 500) throw new Error('UPLOAD_POST_STATUS_UNAVAILABLE');
    if (status < 200 || status >= 300) return this.rejectedReply(status, body);
    if (body.request_id !== requestId || containsInboxFallback(body)) {
      return containsInboxFallback(body) ? privateSuccess : invalidResult;
    }
    if (typeof body.status === 'string' && ['pending', 'queued', 'processing', 'in_progress'].includes(body.status)) {
      return { kind: 'pending' } as const;
    }
    return body.status === 'completed' ? this.mapPlatform(workspaceId, requestId, body) : unknownResult;
  }

  private mapPlatform(workspaceId: string, requestId: string, body: Record<string, unknown>): PublishCompletion {
    const platform = platformResult(body, 'tiktok');
    if (!platform || (platform.platform !== undefined && platform.platform !== 'tiktok')) return invalidResult;
    if (containsInboxFallback(platform)) return privateSuccess;
    if (platform.skipped === true || platform.status === 'skipped') {
      return { kind: 'action_required', errorCode: 'ACCOUNT_REAUTH_REQUIRED' };
    }
    if (platform.success === false || platform.status === 'failed' || platform.status === 'retryable') {
      return rejected(400, platform);
    }
    const status = platform.status;
    const accepted = platform.success === true || body.published === true
      || status === 'completed' || status === 'success' || status === 'succeeded' || status === 'published';
    if (!accepted || platform.published === false || body.published === false) return invalidResult;

    // 供应商在公开作品 ID 未释放前会显式返回 null；空值按“私密成功”处理，不能当作非法链接。
    const suppliedUrl = [platform.url, platform.post_url].find((value) => typeof value === 'string');
    const publicUrl = safePublicResultUrl('tiktok', suppliedUrl);
    if (suppliedUrl !== undefined && publicUrl === null) return invalidResult;
    const suppliedRef = [platform.post_id, platform.platform_post_id, platform.publish_id, platform.id]
      .find((value) => safeString(value, 480));
    const referenceCiphertext = encryptPii(
      this.keyring, workspaceId, 'tiktok:' + (typeof suppliedRef === 'string' ? suppliedRef : requestId),
      publishResultPurpose,
    );
    // 私密/仅本人可见的直发成功没有公开链接，保留私有引用并按“私密成功”展示。
    return { kind: 'succeeded', referenceCiphertext, publicUrl };
  }
}

function booleanField(value: unknown): string {
  return value === true ? 'true' : 'false';
}
