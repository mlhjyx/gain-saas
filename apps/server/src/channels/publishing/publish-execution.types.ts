import type { PublishImageMime } from '../assets/publish-asset-media.js';
import type { PublishingSubmissionLease } from '../submission/publishing-submission.service.js';
import type { BatchContentType } from './publish-batch-policy.js';

export interface PublishExecutionRoute {
  provider: string;
  executionAdapter: string;
  capabilityVersion: string;
}

export interface PublishWork extends PublishingSubmissionLease {
  batchId: string;
  attemptNo: number;
  remainingMs: number;
  contentType: BatchContentType;
  body: string;
  platformOptions: unknown;
  frozenTarget: unknown;
}

/**
 * 任务受理时冻结的素材引用。durationMs/width/height 从 publish_assets 实时读取，
 * 作为执行期只读复核依据；旧任务/旧素材缺失时保持 undefined。
 */
export interface FrozenPublishAsset {
  objectId: string | null;
  mimeType: string | null;
  sha256Hex: string | null;
  byteLength: number;
  order: number;
  role: string;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
  videoCodec?: string | null;
  audioCodec?: string | null;
}

export interface VerifiedPublishImage {
  mimeType: PublishImageMime;
  bytes: Buffer;
  width?: number;
  height?: number;
}

/**
 * 已验证的视频（MP4/H.264，必要时 AAC）。���实字节已流式校验并写入唯一临时文件，
 * 提交时由 Node fetch 以文件流方式读取，避免 100MB 级视频整体进入 Worker 内存。
 * dispose() 必须在本次执行结束时调用（成功、失败、取消、关停、租约丢失）。
 */
export interface VerifiedPublishVideo {
  mimeType: 'video/mp4';
  byteLength: number;
  durationMs: number;
  width: number | null;
  height: number | null;
  filePath: string;
  /** 准备失败/关闭后清理临时文件；幂等。 */
  dispose(): Promise<void>;
}

export type PublishCompletion =
  | { kind: 'succeeded'; referenceCiphertext: string; publicUrl?: string | null }
  | { kind: 'failed' | 'action_required' | 'result_unknown'; errorCode: string; dailyQuotaTripped?: boolean };

export interface PublishStatusRequest {
  workspaceId: string;
  requestId: string;
  frozenTarget: unknown;
}

export type PublishStatusInspection = PublishCompletion | { kind: 'pending' };

export class PublishPreparationError extends Error {
  constructor(
    readonly code: string,
    readonly disposition: 'retryable' | 'failed' | 'action_required',
  ) {
    super(code);
  }
}

export interface PreparedPublication {
  submit(requestId: string, signal: AbortSignal): Promise<PublishCompletion>;
}

export interface PublishExecution {
  readonly route: PublishExecutionRoute;
  /** 只用冻结元数据做结构复核；不得读取媒体字节。 */
  validate(work: PublishWork, assets: readonly FrozenPublishAsset[]): void;
  /**
   * 图片以已验证 bytes 传入；视频以已验证临时文件句柄传入。旧执行器可只声明前两个参数。
   */
  prepare(
    work: PublishWork,
    images: readonly VerifiedPublishImage[],
    video?: VerifiedPublishVideo,
  ): PreparedPublication;
  /** 远端目标可能在授权后发生变化。写提交标记前只读核对。 */
  preflight?(work: PublishWork, signal: AbortSignal): Promise<void>;
  inspectResult?(original: PublishStatusRequest, signal: AbortSignal): Promise<PublishStatusInspection>;
}
