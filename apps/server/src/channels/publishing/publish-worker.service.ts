import { ContentEvidenceService } from '../../content-evidence/content-evidence.service.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream, type WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { Readable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { AssetValidationError, isPublishImageMime, verifyAssetMedia } from '../assets/publish-asset-media.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { ChannelPublishStorage } from '../runtime/channel-publish-storage.js';
import { publishLeaseTtlMs, PublishingSubmissionService } from '../submission/publishing-submission.service.js';
import type { SubmissionDenial } from '../submission/workspace-submission-gate.js';
import { PublishExecutionRegistry } from './publish-execution.registry.js';
import {
  PublishPreparationError, type FrozenPublishAsset, type PreparedPublication,
  type PublishCompletion, type PublishWork, type VerifiedPublishImage, type VerifiedPublishVideo,
} from './publish-execution.types.js';
import { Mp4Inspector, assertVideoStreamContract, PlatformContractError } from './publish-platform-contracts.js';
import { preparedFailure } from './publish-execution-result.js';
import { PublishWorkRepository } from './publish-work.repository.js';

const unknownResult = { kind: 'result_unknown', errorCode: 'PUBLISH_RESULT_UNKNOWN' } as const;
const videoTemporaryPrefix = 'gain-publish-video-';
const durationDriftToleranceMs = 1_000;

@Injectable()
export class PublishWorker {
  private readonly logger = new Logger(PublishWorker.name);
  private readonly renewalMs: number;
  private readonly submissionDatabaseConfigured: boolean;

  constructor(
    private readonly evidence: ContentEvidenceService,
    private readonly repository: PublishWorkRepository,
    private readonly registry: PublishExecutionRegistry,
    private readonly storage: ChannelPublishStorage,
    private readonly submission: PublishingSubmissionService,
    private readonly changes: ChannelChanges,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
  ) {
    this.submissionDatabaseConfigured = config.submissionDatabaseConfigured;
    this.renewalMs = Math.min(config.worker.heartbeatMs, publishLeaseTtlMs / 3);
  }

  executionRoutes() {
    return this.storage.configured && this.submissionDatabaseConfigured ? this.registry.routes() : [];
  }

  async tick(workerId: string, shutdown: AbortSignal): Promise<void> {
    if (shutdown.aborted) return;
    const recovered = await this.repository.recoverNextExpired();
    if (recovered) {
      this.changes.task(recovered.workspaceId, recovered.taskId);
      return;
    }
    const work = await this.repository.claimNext(workerId, this.executionRoutes());
    if (!work) return;
    this.changes.task(work.workspaceId, work.taskId);
    try {
      await this.execute(work, shutdown);
    } finally {
      this.changes.task(work.workspaceId, work.taskId);
    }
  }

  private async execute(work: PublishWork, shutdown: AbortSignal): Promise<void> {
    const lostLease = new AbortController();
    const finished = new AbortController();
    const deadline = AbortSignal.timeout(work.remainingMs);
    const signal = AbortSignal.any([shutdown, lostLease.signal, deadline]);
    const renewal = this.renew(work, lostLease, finished.signal);
    let video: VerifiedPublishVideo | undefined;
    try {
      let publication: PreparedPublication;
      try {
        signal.throwIfAborted();
        const execution = this.registry.find(work);
        if (!execution) {
          await this.repository.finishUnsubmitted(work, 'defer', 'PUBLISH_CONTRACT_UNAVAILABLE');
          return;
        }
        const assets = await this.repository.assets(work);
        execution.validate(work, assets);
        if (!await this.repository.startPreparingMedia(work)) return;
        this.changes.task(work.workspaceId, work.taskId);
        const media = await this.readVerifiedMedia(work.workspaceId, assets, signal);
        video = media.video;
        const { evidenceRequired, ...destination } = work.frozenTarget as Record<string, unknown>;
        try {
          await this.evidence.verify(work.workspaceId, {
            purpose: 'social', id: work.taskId, text: work.body, required: evidenceRequired === true,
            target: [work.accountId, work.provider, destination, work.platformOptions],
            attachments: assets.map(asset => [asset.objectId, asset.sha256Hex]),
          });
        } catch (error) {
          if (!(error instanceof ConflictException)) {
            await this.repository.finishUnsubmitted(work, 'defer', 'CONTENT_EVIDENCE_UNAVAILABLE');
            return;
          }
          await this.repository.finishUnsubmitted(work, 'action_required', 'CONTENT_EVIDENCE_REVIEW_REQUIRED');
          return;
        }
        publication = execution.prepare(work, media.images, media.video);
        signal.throwIfAborted();
        await execution.preflight?.(work, signal);
        if (!execution.preflight) await this.registry.verifyFrozenTarget(work, signal);
        signal.throwIfAborted();
      } catch (error) {
        if (shutdown.aborted) {
          await this.repository.finishUnsubmitted(work, 'defer', 'PUBLISH_WORKER_STOPPING');
        } else if (!lostLease.signal.aborted) {
          const failure = deadline.aborted
            ? new PublishPreparationError('PUBLISH_EXECUTION_TIMEOUT', 'failed')
            : error instanceof PublishPreparationError ? error : new PublishPreparationError('PUBLISH_WORKER_UNAVAILABLE', 'retryable');
          await this.repository.finishUnsubmitted(work, failure.disposition, failure.code);
        }
        return;
      }

      if (await this.repository.isPublishQuotaPaused(work.provider, work.accountId)) {
        await this.repository.finishUnsubmitted(work, 'failed', 'UPSTREAM_RATE_LIMITED');
        return;
      }
      if (signal.aborted) {
        if (shutdown.aborted) await this.repository.finishUnsubmitted(work, 'defer', 'PUBLISH_WORKER_STOPPING');
        else if (deadline.aborted) await this.repository.finishUnsubmitted(work, 'failed', 'PUBLISH_EXECUTION_TIMEOUT');
        return;
      }

      const decision = await this.submission.markStarted(work);
      if (decision.status === 'unavailable') {
        // The channel transaction may have committed even if confirming the main transaction failed.
        // Only retry after proving there is no marker. If it exists, retain it with an unknown result.
        const retry = await this.repository.finishUnsubmitted(work, 'retryable', 'PUBLISH_SUBMISSION_CHECK_UNAVAILABLE');
        if (!retry) await this.repository.finishSubmitted(work, unknownResult);
        return;
      }
      if (decision.status === 'denied') {
        await this.applyDenial(work, decision.reason);
        return;
      }

      this.changes.task(work.workspaceId, work.taskId);
      let outcome: PublishCompletion;
      try {
        outcome = await publication.submit(decision.value.upstreamRequestId, signal);
      } catch {
        outcome = unknownResult;
      }
      if (outcome.kind === 'failed' && outcome.dailyQuotaTripped) {
        await this.repository.pauseDailyPublishQuota(work.provider, work.accountId).catch((error: unknown) => {
          this.logger.warn('发布日配额熔断记录失败 ' + (error instanceof Error ? error.message : 'UNKNOWN'));
        });
      }
      await this.repository.finishSubmitted(work, outcome);
    } finally {
      finished.abort();
      await renewal;
      // 视频临时文件在提交完成、失败、取消、关停或租约丢失后都必须清理。
      if (video) await video.dispose().catch((error: unknown) => {
        this.logger.warn('分发视频临时文件清理失败 ' + (error instanceof Error ? error.message : 'UNKNOWN'));
      });
    }
  }

  private async applyDenial(work: PublishWork, reason: SubmissionDenial): Promise<void> {
    if (reason === 'publisher_unavailable') {
      await this.repository.finishUnsubmitted(work, 'action_required', 'PUBLISH_ACTOR_REAUTH_REQUIRED');
      return;
    }
    if (reason === 'publish_quota_exhausted') {
      await this.repository.finishUnsubmitted(work, 'failed', 'UPSTREAM_RATE_LIMITED');
      return;
    }
    if (reason === 'account_unavailable') {
      await this.repository.finishUnsubmitted(work, 'action_required', 'ACCOUNT_REAUTH_REQUIRED');
    } else if (reason === 'workspace_not_found' || reason === 'invalid_workspace') {
      await this.repository.finishUnsubmitted(work, 'failed', 'PUBLISH_WORKSPACE_UNAVAILABLE');
    } else if (['workspace_inactive', 'channel_workspace_inactive', 'publishing_disabled', 'contract_unavailable'].includes(reason)) {
      await this.repository.finishUnsubmitted(work, 'defer', 'PUBLISH_EXECUTION_PAUSED');
    }
  }

  private async renew(work: PublishWork, lostLease: AbortController, finished: AbortSignal): Promise<void> {
    try {
      while (!finished.aborted) {
        await pause(this.renewalMs, undefined, { signal: finished });
        if (!await this.repository.heartbeat(work)) {
          lostLease.abort();
          return;
        }
      }
    } catch {
      if (!finished.aborted) lostLease.abort();
    }
  }

  private async readVerifiedMedia(
    workspaceId: string, assets: readonly FrozenPublishAsset[], signal: AbortSignal,
  ): Promise<{ images: VerifiedPublishImage[]; video?: VerifiedPublishVideo }> {
    const images: VerifiedPublishImage[] = [];
    let video: VerifiedPublishVideo | undefined;
    try {
      for (const asset of assets) {
        if (asset.role === 'video' || asset.mimeType === 'video/mp4') {
          if (video) throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
          video = await this.readVerifiedVideo(workspaceId, asset, signal);
        } else {
          images.push(await this.readVerifiedImage(workspaceId, asset, signal));
        }
      }
      return { images, ...(video ? { video } : {}) };
    } catch (error) {
      // 后续素材失败时也必须清掉已写入的视频临时文件。
      if (video) await video.dispose().catch(() => undefined);
      throw error;
    }
  }

  private async readVerifiedImage(
    workspaceId: string, asset: FrozenPublishAsset, signal: AbortSignal,
  ): Promise<VerifiedPublishImage> {
    const { objectId, mimeType, sha256Hex, byteLength } = asset;
    if (!objectId || !isPublishImageMime(mimeType) || !sha256Hex) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }

    let source: Readable | undefined;
    try {
      const stored = await this.storage.read(workspaceId, objectId, signal);
      source = stored.body;
      if (stored.reportedSize !== undefined && stored.reportedSize !== byteLength) throw new AssetValidationError();

      // Facebook v1 / X 多图 / TikTok 单图 / Instagram 单图：提交这些已验证的精确字节。
      const chunks: Buffer[] = [];
      const checked = Readable.from((async function* () {
        for await (const chunk of stored.body) {
          if (Buffer.isBuffer(chunk)) chunks.push(chunk);
          yield chunk;
        }
      })());
      const verified = await verifyAssetMedia(
        checked, { kind: 'image', mimeType, sha256Hex, byteLength }, stored.reportedMimeType, signal,
      );
      return { mimeType, bytes: Buffer.concat(chunks, byteLength), width: verified.width, height: verified.height };
    } catch (error) {
      if (error instanceof AssetValidationError) {
        throw new PublishPreparationError('PUBLISH_ASSET_INTEGRITY_INVALID', 'failed');
      }
      throw new PublishPreparationError('PUBLISH_ASSET_STORAGE_UNAVAILABLE', 'retryable');
    } finally {
      if (source && !source.readableEnded) source.destroy();
    }
  }

  /**
   * 视频：只做一次流式读取——边校验 SHA-256/字节数/MP4 结构，边写入唯一临时文件。
   * 提交时 Upload-Post 客户端用 fs.openAsBlob 从临时文件流式发送，100MB 视频不进入内存。
   * 校验失败、取消、关停、租约丢失或执行结束时删除临时文件。
   */
  private async readVerifiedVideo(
    workspaceId: string, asset: FrozenPublishAsset, signal: AbortSignal,
  ): Promise<VerifiedPublishVideo> {
    const { objectId, mimeType, sha256Hex, byteLength } = asset;
    if (!objectId || mimeType !== 'video/mp4' || !sha256Hex
      || !/^[a-f0-9]{64}$/.test(sha256Hex) || !Number.isSafeInteger(byteLength)) {
      throw new PublishPreparationError('PUBLISH_WORK_ITEM_INVALID', 'failed');
    }
    let source: Readable | undefined;
    let sink: WriteStream | undefined;
    let directory: string | undefined;
    let committed = false;
    try {
      const stored = await this.storage.read(workspaceId, objectId, signal);
      source = stored.body;
      if (stored.reportedSize !== undefined && stored.reportedSize !== byteLength) throw new AssetValidationError();

      directory = await mkdtemp(join(tmpdir(), videoTemporaryPrefix));
      const filePath = join(directory, 'asset-1.mp4');
      const target = createWriteStream(filePath, { flags: 'wx' });
      sink = target;
      const writeFailure = { error: undefined as Error | undefined };
      target.on('error', (error: Error) => { writeFailure.error = error; });
      const inspector = new Mp4Inspector();
      const checked = Readable.from(teeToFile(stored.body, target, inspector, writeFailure));

      await verifyAssetMedia(
        checked, { kind: 'video', mimeType, sha256Hex, byteLength }, stored.reportedMimeType, signal,
      );
      await endStream(target, writeFailure);
      if (sink === target) sink = undefined;
      if (writeFailure.error) throw writeFailure.error;
      const parsed = inspector.finish();
      assertVideoStreamContract({ mimeType, byteLength, parsed });
      if (asset.durationMs !== undefined && asset.durationMs !== null && parsed.durationMs !== null
        && Math.abs(asset.durationMs - parsed.durationMs) > durationDriftToleranceMs) {
        throw new AssetValidationError();
      }

      committed = true;
      let disposed = false;
      const disposeTarget = directory;
      return {
        mimeType: 'video/mp4',
        byteLength,
        durationMs: parsed.durationMs ?? 0,
        width: parsed.width,
        height: parsed.height,
        filePath,
        async dispose() {
          if (disposed) return;
          disposed = true;
          await rm(disposeTarget, { recursive: true, force: true, maxRetries: 3 });
        },
      };
    } catch (error) {
      if (error instanceof AssetValidationError) {
        throw new PublishPreparationError('PUBLISH_ASSET_INTEGRITY_INVALID', 'failed');
      }
      if (error instanceof PlatformContractError) {
        throw preparedFailure(error);
      }
      if (error instanceof PublishPreparationError) throw error;
      throw new PublishPreparationError('PUBLISH_ASSET_STORAGE_UNAVAILABLE', 'retryable');
    } finally {
      if (source && !source.readableEnded) source.destroy();
      if (sink) {
        sink.destroy();
      }
      if (!committed && directory) {
        await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      }
    }
  }
}

/** 边把块写入临时文件（带背压），边喂给 MP4 结构检查器，再把块交给校验器。 */
async function* teeToFile(
  source: Readable, sink: WriteStream, inspector: Mp4Inspector,
  writeFailure: { error: Error | undefined },
) {
  try {
    for await (const chunk of source) {
      if (!Buffer.isBuffer(chunk)) throw new AssetValidationError();
      inspector.feed(chunk);
      if (!sink.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            sink.off('drain', onDrain);
            sink.off('error', onError);
          };
          const onDrain = () => { cleanup(); if (writeFailure.error) reject(writeFailure.error); else resolve(); };
          const onError = (error: Error) => { cleanup(); reject(error); };
          sink.once('drain', onDrain);
          sink.once('error', onError);
        });
      }
      if (writeFailure.error) throw writeFailure.error;
      yield chunk;
    }
  } finally {
    if (!source.readableEnded) source.destroy();
  }
}

function endStream(sink: WriteStream, writeFailure: { error: Error | undefined }): Promise<void> {
  return new Promise((resolve, reject) => {
    if (writeFailure.error) {
      reject(writeFailure.error);
      return;
    }
    sink.once('error', reject);
    sink.end(() => {
      if (writeFailure.error) reject(writeFailure.error);
      else resolve();
    });
  });
}
