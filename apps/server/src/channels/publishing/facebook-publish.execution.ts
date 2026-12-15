import { setTimeout as pause } from 'node:timers/promises';
import { decryptPii, encryptPii, type PiiKeyring } from '../../shared/pii-crypto.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { isPublishImageMime } from '../assets/publish-asset-media.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { facebookPublishDefinition, type PlatformOptions } from './publish-batch-policy.js';
import {
  PublishPreparationError, type FrozenPublishAsset, type PublishCompletion, type PublishExecution,
  type PublishExecutionRoute, type PublishStatusInspection, type PublishStatusRequest, type PublishWork,
  type VerifiedPublishImage, type VerifiedPublishVideo,
} from './publish-execution.types.js';
import {
  invalidResult, rejected, safePublicResultUrl, safeString, unknownResult,
} from './publish-execution-result.js';
import { isRecord, UploadPostPublishClient } from './upload-post-publish-client.js';

export const facebookPublishRoute: PublishExecutionRoute = Object.freeze({
  provider: facebookPublishDefinition.provider,
  executionAdapter: facebookPublishDefinition.executionAdapter,
  capabilityVersion: facebookPublishDefinition.constraintVersion,
});

export const publishResultPurpose = 'channels:publishing:result';

export class FacebookPublishExecution implements PublishExecution {
  readonly route = facebookPublishRoute;

  constructor(private readonly client: UploadPostPublishClient, private readonly keyring: PiiKeyring) {}

  validate(work: PublishWork, assets: readonly FrozenPublishAsset[]): void {
    const isText = work.contentType === 'text';
    const isPhoto = work.contentType === 'photos';
    const isVideo = work.contentType === 'video';
    if (!isRecord(work.platformOptions)
      || (isText && assets.length !== 0)
      || ((isPhoto || isVideo) && assets.length !== 1)) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    if (isPhoto) {
      const asset = assets[0]!;
      if (asset.order !== 1 || asset.role !== 'image' || !isPublishImageMime(asset.mimeType)
        || !asset.sha256Hex || !/^[a-f0-9]{64}$/.test(asset.sha256Hex)
        || !asset.objectId || !channelWorkspaceId(asset.objectId)) {
        throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      }
    }
    if (isVideo) {
      const asset = assets[0]!;
      if (asset.order !== 1 || asset.role !== 'video' || asset.mimeType !== 'video/mp4'
        || !asset.sha256Hex || !/^[a-f0-9]{64}$/.test(asset.sha256Hex)
        || !asset.objectId || !channelWorkspaceId(asset.objectId)) {
        throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
      }
    }
    try {
      facebookPublishDefinition.validate({
        text: work.body, contentType: work.contentType, options: work.platformOptions as PlatformOptions, linksReleased: true,
        assets: assets.map((asset) => ({
          kind: asset.role === 'video' ? 'video' : 'image',
          mimeType: asset.mimeType!,
          byteLength: asset.byteLength,
          ...(asset.durationMs === null || asset.durationMs === undefined ? {} : { durationMs: asset.durationMs }),
        })),
      });
    } catch {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
  }

  prepare(work: PublishWork, images: readonly VerifiedPublishImage[], video?: VerifiedPublishVideo) {
    const target = this.decodeTarget(work.workspaceId, work.frozenTarget);
    const [image] = images;
    const options = isRecord(work.platformOptions) ? work.platformOptions : {};
    const targetCountries = stringArray(options.targetCountries);
    const feedTargetCountries = stringArray(options.feedTargetCountries);
    const sponsorId = typeof options.sponsorId === 'string' && /^[0-9]{1,32}$/.test(options.sponsorId)
      ? options.sponsorId
      : null;
    const fields: Record<string, string> = {
      user: target.profile,
      'platform[]': this.route.provider,
      title: work.body,
      async_upload: 'true',
      facebook_page_id: target.destination,
      facebook_title: work.body,
      ...(video ? {
        facebook_description: work.body,
        facebook_media_type: 'VIDEO',
        video_state: 'PUBLISHED',
      } : image ? { facebook_media_type: 'POSTS' } : {}),
      ...(targetCountries.length
        ? { facebook_targeting: JSON.stringify({ geo_locations: { countries: targetCountries } }) }
        : {}),
      ...(feedTargetCountries.length
        ? { facebook_feed_targeting: JSON.stringify({ geo_locations: { countries: feedTargetCountries } }) }
        : {}),
      ...(sponsorId ? { facebook_sponsor_id: sponsorId } : {}),
    };
    return {
      submit: async (requestId: string, signal: AbortSignal): Promise<PublishCompletion> => {
        if (requestId !== work.attemptId) return invalidResult;
        const reply = video
          ? await this.client.submitVideo(requestId, fields, video, signal)
          : await this.client.submit(requestId, fields, image, signal);
        if (reply.status < 200 || reply.status >= 300) return rejected(reply.status, reply.body);
        if (reply.body.request_id === undefined) return this.mapPlatform(work.workspaceId, requestId, reply.body, target.destination);
        if (reply.body.request_id !== requestId) return invalidResult;

        for (;;) {
          await pause(5_000, undefined, { signal });
          const result = await this.readStatus(work.workspaceId, requestId, target.destination, signal);
          if (result.kind !== 'pending') return result;
        }
      },
    };
  }

  async inspectResult(original: PublishStatusRequest, signal: AbortSignal): Promise<PublishStatusInspection> {
    const { workspaceId, requestId, frozenTarget } = original;
    let destination: string;
    try {
      destination = this.decodeTarget(workspaceId, frozenTarget).destination;
    } catch (error) {
      if (error instanceof PublishPreparationError) return invalidResult;
      throw error;
    }
    return this.readStatus(workspaceId, requestId, destination, signal);
  }

  private decodeTarget(workspaceId: string, target: unknown) {
    if (!isRecord(target) || !safeString(target.upstreamProfileUsername, 128) || !channelWorkspaceId(
      typeof target.authorizationId === 'string' ? target.authorizationId : '',
    ) || typeof target.destinationRefCiphertext !== 'string') {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    let destination: string;
    try {
      const decoded: unknown = JSON.parse(decryptPii(
        this.keyring, workspaceId, target.destinationRefCiphertext, destinationPurpose('facebook'),
      ));
      if (!isRecord(decoded) || decoded.provider !== 'facebook' || !safeString(decoded.destinationRef, 512)) {
        throw new Error('FACEBOOK_DESTINATION_INVALID');
      }
      destination = decoded.destinationRef;
    } catch {
      throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
    }
    return { profile: target.upstreamProfileUsername, destination };
  }

  private async readStatus(
    workspaceId: string, requestId: string, destination: string, signal: AbortSignal,
  ): Promise<PublishStatusInspection> {
    const { status, body } = await this.client.status(requestId, signal);
    if (status >= 500) throw new Error('UPLOAD_POST_STATUS_UNAVAILABLE');
    if (status < 200 || status >= 300) return unknownResult;
    if (body.request_id !== requestId) return invalidResult;
    if (typeof body.status === 'string' && ['pending', 'queued', 'processing', 'in_progress'].includes(body.status)) {
      return { kind: 'pending' } as const;
    }
    return body.status === 'completed' ? this.mapPlatform(workspaceId, requestId, body, destination) : unknownResult;
  }

  private mapPlatform(
    workspaceId: string, requestId: string, body: Record<string, unknown>, destination: string,
  ): PublishCompletion {
    const result = body.results;
    const matching = Array.isArray(result)
      ? result.filter((row) => isRecord(row) && row.platform === 'facebook')
      : isRecord(result) ? [result.facebook] : [];
    const platform = matching.length === 1 && isRecord(matching[0]) ? matching[0] : null;
    if (!platform || (platform.platform !== undefined && platform.platform !== 'facebook')
      || !matchesPage(body, destination) || !matchesPage(platform, destination)) return invalidResult;
    if (platform.skipped === true || platform.status === 'skipped') {
      return { kind: 'action_required', errorCode: 'ACCOUNT_REAUTH_REQUIRED' };
    }
    if (platform.success === false || platform.status === 'failed' || platform.status === 'retryable') {
      return rejected(400, platform);
    }
    const resultStatus = platform.status;
    if (platform.success !== true || body.published === false || platform.published === false
      || (resultStatus !== undefined && resultStatus !== null
        && (typeof resultStatus !== 'string' || !['completed', 'success', 'succeeded', 'published'].includes(resultStatus)))) {
      return invalidResult;
    }

    // Facebook post references remain private, but when Upload-Post returns a
    // safe public Page post URL expose it so the user can open the work.
    const suppliedUrl = [platform.url, platform.post_url, platform.permalink_url]
      .find((value) => typeof value === 'string');
    const publicUrl = safePublicResultUrl('facebook', suppliedUrl);
    const suppliedRef = [platform.post_id, platform.platform_post_id, platform.publish_id, platform.id].find((value) =>
      safeString(value, 480),
    );
    const referenceCiphertext = encryptPii(
      this.keyring, workspaceId, 'facebook:' + (suppliedRef ?? requestId), publishResultPurpose,
    );
    return { kind: 'succeeded', referenceCiphertext, publicUrl };
  }
}

function matchesPage(data: Record<string, unknown>, destination: string): boolean {
  return [data.facebook_page_id, data.page_id].every((value) =>
    value === undefined || value === null || value === destination
    || (typeof value === 'number' && Number.isSafeInteger(value) && String(value) === destination));
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && /^[A-Z]{2}$/.test(item));
}
