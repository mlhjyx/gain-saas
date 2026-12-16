import { setTimeout as pause } from 'node:timers/promises';
import { decryptPii, encryptPii, type PiiKeyring } from '../../shared/pii-crypto.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { inferPublishForm, xPublishDefinition, type PlatformOptions } from './publish-batch-policy.js';
import {
  invalidResult, platformResult, preparedFailure, rejected, safeString, safePublicResultUrl, unknownResult,
} from './publish-execution-result.js';
import {
  PublishPreparationError, type FrozenPublishAsset, type PublishCompletion, type PublishExecution,
  type PublishExecutionRoute, type PublishStatusInspection, type PublishStatusRequest, type PublishWork,
  type VerifiedPublishImage, type VerifiedPublishVideo,
} from './publish-execution.types.js';
import { isRecord, UploadPostPublishClient } from './upload-post-publish-client.js';

export const xPublishRoute: PublishExecutionRoute = Object.freeze({
  provider: xPublishDefinition.provider,
  executionAdapter: xPublishDefinition.executionAdapter,
  capabilityVersion: xPublishDefinition.constraintVersion,
});

const publishResultPurpose = 'channels:publishing:result';
const completedStatuses = ['completed', 'success', 'succeeded', 'published'] as const;

/**
 * X（Upload-Post）执行合同：
 * - x_text：≤280 码点；未批准链接在受理期硬拦截、绝不静默删改正文；
 * - x_images：1–4 张有序静态图，说明可空、同样遵守未批准链接硬拦截；
 * - x_video：单条 MP4，说明可空、同样遵守未批准链接硬拦截；
 * - 成功必须带回经白名单校验的公开作品链接（AC-PLT-04）。
 */
export class XPublishExecution implements PublishExecution {
  readonly route = xPublishRoute;

  constructor(private readonly client: UploadPostPublishClient, private readonly keyring: PiiKeyring) {}

  validate(work: PublishWork, assets: readonly FrozenPublishAsset[]): void {
    try {
      const structureValid = assets.every((asset, index) => asset.order === index + 1
        && Boolean(asset.objectId && channelWorkspaceId(asset.objectId) && asset.sha256Hex
          && /^[a-f0-9]{64}$/.test(asset.sha256Hex))
        && (asset.mimeType === 'video/mp4' ? asset.role === 'video'
          : asset.role === 'image' && ['image/jpeg', 'image/png', 'image/webp'].includes(asset.mimeType ?? '')));
      if (!structureValid) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      if (!isRecord(work.platformOptions)) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      xPublishDefinition.validate({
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
    const mediaOk = form === 'x_text' ? images.length === 0 && !video
      : form === 'x_images' ? images.length > 0 && !video
        : form === 'x_video' ? images.length === 0 && Boolean(video) : false;
    if (!mediaOk) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    const target = this.decodeTarget(work.workspaceId, work.frozenTarget);
    const options = isRecord(work.platformOptions) ? work.platformOptions : {};
    const replySettings = typeof options.replySettings === 'string' && options.replySettings !== 'everyone'
      ? options.replySettings
      : null;
    const isAiGenerated = form !== 'x_text' && options.isAiGenerated === true;
    const paidPartnership = options.paidPartnership === true;
    const fields: Record<string, string> = {
      user: target.profile,
      'platform[]': this.route.provider,
      title: work.body,
      async_upload: 'true',
      x_title: work.body,
      ...(replySettings ? { reply_settings: replySettings } : {}),
      ...(isAiGenerated ? { made_with_ai: 'true' } : {}),
      ...(paidPartnership ? { x_paid_partnership: 'true' } : {}),
    };
    return {
      submit: async (requestId: string, signal: AbortSignal): Promise<PublishCompletion> => {
        if (requestId !== work.attemptId) return invalidResult;
        const reply = video
          ? await this.client.submitVideo(requestId, fields, video, signal)
          : images.length
            ? await this.client.submitPhotos(requestId, fields, images, signal)
            : await this.client.submit(requestId, fields, undefined, signal);
        if (reply.status < 200 || reply.status >= 300) return rejected(reply.status, reply.body);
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
          this.keyring, workspaceId, target.destinationRefCiphertext, destinationPurpose('x'),
        ));
        if (!isRecord(decoded) || decoded.provider !== 'x' || !safeString(decoded.destinationRef, 512)) {
          throw new Error('X_DESTINATION_INVALID');
        }
      } catch {
        throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
      }
    }
    return { profile: target.upstreamProfileUsername };
  }

  private async readStatus(
    workspaceId: string, requestId: string, signal: AbortSignal,
  ): Promise<PublishStatusInspection> {
    const { status, body } = await this.client.status(requestId, signal);
    if (status >= 500) throw new Error('UPLOAD_POST_STATUS_UNAVAILABLE');
    if (status < 200 || status >= 300) return unknownResult;
    if (body.request_id !== requestId) return invalidResult;
    if (typeof body.status === 'string' && ['pending', 'queued', 'processing', 'in_progress'].includes(body.status)) {
      return { kind: 'pending' } as const;
    }
    return body.status === 'completed' ? this.mapPlatform(workspaceId, requestId, body) : unknownResult;
  }

  private mapPlatform(workspaceId: string, requestId: string, body: Record<string, unknown>): PublishCompletion {
    const platform = platformResult(body, 'x');
    if (!platform || (platform.platform !== undefined && platform.platform !== 'x')) return invalidResult;
    if (platform.skipped === true || platform.status === 'skipped') {
      return { kind: 'action_required', errorCode: 'ACCOUNT_REAUTH_REQUIRED' };
    }
    if (platform.success === false || platform.status === 'failed' || platform.status === 'retryable') {
      return rejected(400, platform);
    }
    const status = platform.status;
    const accepted = platform.success === true || body.published === true
      || (typeof status === 'string' && (completedStatuses as readonly string[]).includes(status));
    if (!accepted || platform.published === false || body.published === false) return invalidResult;

    // X 必须有可公开读回的作品链接；缺链接不能算成功。
    const publicUrl = safePublicResultUrl('x', platform.url) ?? safePublicResultUrl('x', platform.post_url)
      ?? safePublicResultUrl('x', platform.post_link);
    if (!publicUrl) return invalidResult;
    const suppliedRef = [platform.post_id, platform.platform_post_id, platform.publish_id, platform.id]
      .find((value) => safeString(value, 480));
    const referenceCiphertext = encryptPii(
      this.keyring, workspaceId, 'x:' + (typeof suppliedRef === 'string' ? suppliedRef : requestId), publishResultPurpose,
    );
    return { kind: 'succeeded', referenceCiphertext, publicUrl };
  }
}
