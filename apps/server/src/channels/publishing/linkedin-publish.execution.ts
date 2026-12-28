import { setTimeout as pause } from 'node:timers/promises';
import { decryptPii, encryptPii, type PiiKeyring } from '../../shared/pii-crypto.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { linkedinOrganizationId, type UploadPostAccountClient } from '../accounts/upload-post-account-client.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { linkedinPublishDefinition, type PlatformOptions } from './publish-batch-policy.js';
import {
  invalidResult, matchesSubmission, platformResult, preparedFailure, publicationReceipt, rejected, safeString, unknownResult,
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
        if (!matchesSubmission(reply.body, this.route.provider, requestId, target.profile)) return invalidResult;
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
    if (body.request_id !== requestId || !matchesSubmission(body, this.route.provider, requestId, target.profile)) return invalidResult;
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
    const pages = [...pageIds(body), ...pageIds(platform)];
    if (pages.some((id) => linkedinOrganizationId(id) !== target.destination)) return invalidResult;
    const receipt = publicationReceipt('linkedin', body, platform);
    if (receipt.issue) return receipt.issue;
    // 仅有 HTTP 成功或一条个人动态地址，不能证明已发布到本次冻结的公司主页。
    const { postId, publicUrl } = receipt;
    if (postId === requestId || !sameLinkedInPost(postId, receipt.links)) return invalidResult;
    const post = postId ?? publicUrl;
    if (!post) return invalidResult;
    if (!pages.length && !await this.historyMatches(requestId, target, receipt, signal)) return invalidResult;
    const referenceCiphertext = encryptPii(this.keyring, workspaceId, 'linkedin:' + post, 'channels:publishing:result');
    return { kind: 'succeeded', referenceCiphertext, publicUrl };
  }

  // 异步状态的通用结果不保证返回主页字段。只用原请求对应的唯一历史行补证，不能覆盖冲突回执。
  private async historyMatches(
    requestId: string, target: CompanyTarget, original: ReturnType<typeof publicationReceipt>, signal: AbortSignal,
  ): Promise<boolean> {
    const { status, body } = await this.client.linkedinHistory(requestId, target.profile, signal);
    if (status !== 200 || !Array.isArray(body.history) || body.history.length !== 1
      || (body.total !== undefined && body.total !== 1)) return false;
    const [row] = body.history;
    if (!isRecord(row) || row.success !== true || row.request_id !== requestId || row.profile_username !== target.profile
      || row.platform !== 'linkedin' || linkedinOrganizationId(row.target_linkedin_page_id) !== target.destination
      || [body, row].some(value => !matchesSubmission(value, 'linkedin', requestId, target.profile)
        || pageIds(value).some(id => linkedinOrganizationId(id) !== target.destination))) return false;
    const history = publicationReceipt('linkedin', body, row);
    if (history.issue || history.postId === requestId
      || !sameLinkedInPost(history.postId, [...original.links, ...history.links])) return false;
    if (original.postId && history.postId !== original.postId) return false;
    // Both URLs have already passed the LinkedIn host and path policy.
    // The optional www host and trailing slash are not publication identity.
    const linkPath = (url: string) => new URL(url).pathname.replace(/\/$/, '');
    if (original.publicUrl && (!history.publicUrl || linkPath(history.publicUrl) !== linkPath(original.publicUrl))) return false;
    return true;
  }
}

function pageIds(row: Record<string, unknown>): unknown[] {
  return [row.target_linkedin_page_id, row.linkedin_page_id, row.page_id,
    row.targetLinkedinPageId, row.targetLinkedInPageId, row.linkedinPageId, row.linkedInPageId, row.pageId]
    .filter(id => id !== undefined);
}

function sameLinkedInPost(postId: string | undefined, links: readonly string[]): boolean {
  // The activity and its underlying share can legitimately have different IDs. Compare like URNs only.
  const ids = new Map<string, string>();
  for (const value of [postId, ...links]) {
    if (!value) continue;
    const urn = /(?:^|\/feed\/update\/)urn:li:(share|activity|ugcPost):(\d+)\/?$/i.exec(value);
    const activity = /\/posts\/[a-z0-9_-]+-activity-(\d+)-[a-z0-9_-]+\/?$/i.exec(value);
    const kind = urn?.[1]?.toLowerCase() ?? 'activity';
    const id = urn?.[2] ?? activity?.[1];
    if (!id) continue;
    if (ids.has(kind) && ids.get(kind) !== id) return false;
    ids.set(kind, id);
  }
  return true;
}
