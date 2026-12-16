import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ImageStreamValidator } from './image-stream-validator.js';
import {
  VideoStreamValidator, type PublishAudioCodec, type PublishVideoCodec,
} from './video-stream-validator.js';

export type PublishImageMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type PublishVideoMime = 'video/mp4';
export type PublishAssetMime = PublishImageMime | PublishVideoMime;
export type PublishAssetKind = 'image' | 'video';

export type DeclaredAsset = Readonly<{
  kind: PublishAssetKind;
  mimeType: PublishAssetMime;
  byteLength: number;
  sha256Hex: string;
}>;

export type VerifiedAsset = Readonly<{
  mimeType: PublishAssetMime;
  byteLength: number;
  sha256Hex: string;
  width?: number;
  height?: number;
  durationMs?: number;
  videoCodec?: PublishVideoCodec;
  audioCodec?: PublishAudioCodec;
}>;

export const MAX_PUBLISH_IMAGE_BYTES = 20 * 1024 * 1024;
/** 已确认现行单视频上限：单个 MP4 不超过 100,000,000 字节。 */
export const MAX_PUBLISH_VIDEO_BYTES = 100_000_000;
/** 单图素材上传层统一上限（覆盖 Facebook Feed 4 MB、X 5 MB、Instagram 8 MB、TikTok 10 MB）。 */
export const MAX_PUBLISH_UPLOAD_IMAGE_BYTES = 10_000_000;
/** Facebook 普通 Feed 静态图上限：4 MB（Stories 为 10 MB，当前未开放 Stories 形态）。 */
export const FACEBOOK_IMAGE_BYTES = 4_000_000;
export const P0_PUBLISH_IMAGE_BYTES = Math.min(MAX_PUBLISH_IMAGE_BYTES, MAX_PUBLISH_UPLOAD_IMAGE_BYTES);
const imageMimes: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);

export class AssetValidationError extends Error {
  constructor() {
    super('ASSET_VALIDATION_FAILED');
  }
}

export function isPublishImageMime(value: unknown): value is PublishImageMime {
  return typeof value === 'string' && imageMimes.has(value);
}

export function isPublishVideoMime(value: unknown): value is PublishVideoMime {
  return value === 'video/mp4';
}

/** Reads the stored bytes to verify the media independently of request headers and object metadata. */
export async function verifyAssetMedia(
  source: Readable,
  declared: DeclaredAsset,
  reportedMimeType?: string,
  signal?: AbortSignal,
): Promise<VerifiedAsset> {
  const limit = declared.kind === 'image' ? MAX_PUBLISH_IMAGE_BYTES : MAX_PUBLISH_VIDEO_BYTES;
  const image = declared.kind === 'image' ? new ImageStreamValidator() : undefined;
  const video = declared.kind === 'video' ? new VideoStreamValidator() : undefined;
  const dispose = () => {
    image?.dispose();
    video?.dispose();
  };
  signal?.addEventListener('abort', dispose, { once: true });
  const hash = createHash('sha256');
  let byteLength = 0;
  try {
    signal?.throwIfAborted();
    const mimeTypeValid = declared.kind === 'image'
      ? isPublishImageMime(declared.mimeType)
      : isPublishVideoMime(declared.mimeType);
    if (!mimeTypeValid || declared.byteLength < 1 || declared.byteLength > limit
      || (reportedMimeType !== undefined && reportedMimeType !== declared.mimeType)) {
      throw new AssetValidationError();
    }
    for await (const chunk of source) {
      signal?.throwIfAborted();
      if (!Buffer.isBuffer(chunk) || chunk.length > declared.byteLength - byteLength) {
        throw new AssetValidationError();
      }
      byteLength += chunk.length;
      hash.update(chunk);
      if (image) await image.feed(chunk);
      else video!.feed(chunk);
    }

    const sha256Hex = hash.digest('hex');
    if (byteLength !== declared.byteLength || sha256Hex !== declared.sha256Hex) {
      throw new AssetValidationError();
    }
    if (image) {
      const parsed = await image.finish();
      signal?.throwIfAborted();
      if (!parsed || parsed.mimeType !== declared.mimeType) throw new AssetValidationError();
      return { ...parsed, byteLength, sha256Hex };
    }
    const parsed = video!.finish();
    signal?.throwIfAborted();
    if (!parsed || parsed.mimeType !== declared.mimeType) throw new AssetValidationError();
    return { ...parsed, byteLength, sha256Hex };
  } finally {
    signal?.removeEventListener('abort', dispose);
    dispose();
    if (!source.readableEnded) source.destroy();
  }
}
