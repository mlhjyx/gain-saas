import { setTimeout as pause } from 'node:timers/promises';
import { decryptPii, encryptPii, type PiiKeyring } from '../../shared/pii-crypto.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { linkedinOrganizationId, type UploadPostAccountClient } from '../accounts/upload-post-account-client.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { linkedinPublishDefinition, type PlatformOptions } from './publish-batch-policy.js';
import {
  firstString, invalidResult, platformResult, preparedFailure, rejected, safePublicResultUrl, safeString, unknownResult,
} from './publish-execution-result.js';
import {
  PublishPreparationError, type FrozenPublishAsset, type PublishCompletion, type PublishExecution,
  type PublishExecutionRoute, type PublishStatusInspection, type PublishStatusRequest, type PublishWork,
  type VerifiedPublishImage, type VerifiedPublishVideo,
} from './publish-execution.types.js';
import { MAX_LINKEDIN_IMAGES } from './publish-platform-contracts.js';
import { isRecord, UploadPostPublishClient } from './upload-post-publish-client.js';

export const linkedinPublishRoute: PublishExecutionRoute = Object.freeze({
  provider: linkedinPublishDefinition.provider,
  executionAdapter: linkedinPublishDefinition.executionAdapter,
  capabilityVersion: linkedinPublishDefinition.constraintVersion,
});

type CompanyTarget = { profile: string; destination: string };
const completedStatuses = ['completed', 'success', 'succeeded', 'published'];

export class LinkedInPublishExecution implements PublishExecution {
  readonly route = linkedinPublishRoute;

  constructor(
    private readonly client: UploadPostPublishClient,
    private readonly keyring: PiiKeyring,
    private readonly accounts: Pick<UploadPostAccountClient, 'isLinkedInPageAvailable'>,
  ) {}

  validate(work: PublishWork, assets: readonly FrozenPublishAsset[]): void {
    if (!isRecord(work.platformOptions) || Object.keys(work.platformOptions).some((key) => key !== 'form')
      || !assets.every((asset, i) => asset.order === i + 1 && asset.objectId && channelWorkspaceId(asset.objectId)
        && asset.sha256Hex && /^[a-f0-9]{64}$/.test(asset.sha256Hex)
        && (asset.role === 'image' || asset.role === 'video'))) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    try {
      linkedinPublishDefinition.validate({
        text: work.body, contentType: work.contentType, options: work.platformOptions as PlatformOptions,
        linksReleased: false,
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

  // Upload-Post 的固定主页可覆盖 target_linkedin_page_id。只在首次提交前查证，原单核对不依赖当前授权。
  async preflight(work: PublishWork, signal: AbortSignal): Promise<void> {
    const { profile, destination } = this.decodeTarget(work.workspaceId, work.frozenTarget);
    let available: boolean;
    try {
      available = await this.accounts.isLinkedInPageAvailable(profile, destination, signal);
    } catch {
      throw new PublishPreparationError('UPSTREAM_UNAVAILABLE', 'retryable');
    }
    if (!available) throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
  }

  prepare(work: PublishWork, images: readonly VerifiedPublishImage[], video?: VerifiedPublishVideo) {
    const validMedia = work.contentType === 'text' ? !images.length && !video
      : work.contentType === 'photos' ? images.length > 0 && images.length <= MAX_LINKEDIN_IMAGES && !video
        : work.contentType === 'video' && !images.length && Boolean(video);
    if (!validMedia) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    const target = this.decodeTarget(work.workspaceId, work.frozenTarget);
    const fields: Record<string, string> = {
      user: target.profile,
      'platform[]': this.route.provider,
      target_linkedin_page_id: target.destination,
      async_upload: 'true',
      // 媒体标题有独立上限，正文应完整放入 commentary，不能让供应商截取它作为标题。
      ...(work.contentType === 'text' ? { title: work.body } : { linkedin_description: work.body }),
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
        if (reply.body.request_id === undefined) {
          return this.mapPlatform(work.workspaceId, requestId, target, reply.body, signal);
        }
        if (reply.body.request_id !== requestId) return invalidResult;
        if (reply.body.status === 'completed') {
          return this.mapPlatform(work.workspaceId, requestId, target, reply.body, signal);
        }
        for (;;) {
          await pause(5_000, undefined, { signal });
          const result = await this.readStatus(work.workspaceId, requestId, target, signal);
          if (result.kind !== 'pending') return result;
        }
      },
    };
  }

  async inspectResult(original: PublishStatusRequest, signal: AbortSignal): Promise<PublishStatusInspection> {
    const { workspaceId, requestId, frozenTarget } = original;
    let target: CompanyTarget;
    try {
      target = this.decodeTarget(workspaceId, frozenTarget);
    } catch (error) {
      if (error instanceof PublishPreparationError) return invalidResult;
      throw error;
    }
    return this.readStatus(workspaceId, requestId, target, signal);
  }

  private decodeTarget(workspaceId: string, target: unknown): CompanyTarget {
    if (!isRecord(target) || !safeString(target.upstreamProfileUsername, 64)
      || typeof target.authorizationId !== 'string' || !channelWorkspaceId(target.authorizationId)
      || typeof target.destinationRefCiphertext !== 'string') {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    try {
      const decoded: unknown = JSON.parse(decryptPii(
        this.keyring, workspaceId, target.destinationRefCiphertext, destinationPurpose('linkedin'),
      ));
      if (!isRecord(decoded) || decoded.provider !== 'linkedin' || typeof decoded.destinationRef !== 'string'
        || linkedinOrganizationId(decoded.destinationRef) !== decoded.destinationRef) {
        throw new Error('LINKEDIN_DESTINATION_INVALID');
      }
      return { profile: target.upstreamProfileUsername, destination: decoded.destinationRef };
    } catch {
      throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
    }
  }

  private async readStatus(
    workspaceId: string, requestId: string, target: CompanyTarget, signal: AbortSignal,
  ): Promise<PublishStatusInspection> {
    const { status, body } = await this.client.status(requestId, signal);
    if (status >= 500) throw new Error('UPLOAD_POST_STATUS_UNAVAILABLE');
    if (status < 200 || status >= 300) return unknownResult;
    if (body.request_id !== requestId) return invalidResult;
    if (typeof body.status === 'string' && ['pending', 'queued', 'processing', 'in_progress'].includes(body.status)) {
      return { kind: 'pending' };
    }
    return body.status === 'completed' ? this.mapPlatform(workspaceId, requestId, target, body, signal) : unknownResult;
  }

  private async mapPlatform(
    workspaceId: string, requestId: string, target: CompanyTarget, body: Record<string, unknown>, signal: AbortSignal,
  ): Promise<PublishCompletion> {
    const platform = platformResult(body, 'linkedin');
    if (!platform || (platform.platform !== undefined && platform.platform !== 'linkedin')) return invalidResult;
    if (platform.skipped === true || platform.status === 'skipped') {
      return { kind: 'action_required', errorCode: 'ACCOUNT_REAUTH_REQUIRED' };
    }
    if (platform.success === false || platform.status === 'failed' || platform.status === 'retryable') {
      return rejected(400, platform);
    }
    if (platform.success !== true || body.success === false || body.published === false || platform.published === false
      || (body.status !== undefined && body.status !== 'completed')
      || (platform.status !== undefined && (typeof platform.status !== 'string' || !completedStatuses.includes(platform.status)))) {
      return invalidResult;
    }

    // 仅有 HTTP 成功或一条个人动态地址，不能证明已发布到本次冻结的公司主页。
    if ([body, platform].some((row) => (row.profile_username !== undefined && row.profile_username !== target.profile)
      || (row.request_id !== undefined && row.request_id !== requestId))) return invalidResult;
    const pages = [...pageIds(body), ...pageIds(platform)];
    if (pages.some((id) => linkedinOrganizationId(id) !== target.destination)) return invalidResult;
    const publicUrl = safePublicResultUrl('linkedin', platform.url)
      ?? safePublicResultUrl('linkedin', platform.post_url) ?? safePublicResultUrl('linkedin', platform.permalink_url);
    const postId = firstString(platform, ['platform_post_id', 'post_id'], 480);
    const post = postId ?? publicUrl;
    if (!post) return invalidResult;
    if (!pages.length && !await this.historyMatches(requestId, target, postId, publicUrl, signal)) return invalidResult;
    const referenceCiphertext = encryptPii(this.keyring, workspaceId, 'linkedin:' + post, 'channels:publishing:result');
    return { kind: 'succeeded', referenceCiphertext, publicUrl };
  }

  // 异步状态的通用结果不保证返回主页字段。只用原请求对应的唯一历史行补证，不能覆盖冲突回执。
  private async historyMatches(
    requestId: string, target: CompanyTarget, postId: string | undefined, publicUrl: string | null, signal: AbortSignal,
  ): Promise<boolean> {
    const { status, body } = await this.client.linkedinHistory(requestId, target.profile, signal);
    if (status !== 200 || !Array.isArray(body.history) || body.history.length !== 1
      || (body.total !== undefined && body.total !== 1)) return false;
    const [row] = body.history;
    if (!isRecord(row) || row.success !== true || row.request_id !== requestId || row.profile_username !== target.profile
      || row.platform !== 'linkedin' || linkedinOrganizationId(row.target_linkedin_page_id) !== target.destination
      || pageIds(row).some((id) => linkedinOrganizationId(id) !== target.destination)) return false;
    if (postId && row.platform_post_id !== postId) return false;
    if (publicUrl && safePublicResultUrl('linkedin', row.post_url) !== publicUrl) return false;
    return true;
  }
}

function pageIds(row: Record<string, unknown>): unknown[] {
  return [row.target_linkedin_page_id, row.linkedin_page_id, row.page_id].filter((id) => id !== undefined);
}
