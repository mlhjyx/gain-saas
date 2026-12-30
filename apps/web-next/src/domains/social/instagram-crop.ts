/**
 * 从发布工作台 S-129 复用。Instagram 静态图合规检查与用户确认裁剪副本生成工具。
 * 规则与服务端 publish-platform-contracts.ts 对齐：
 * - 格式：image/jpeg 或 image/png
 * - 宽度：320–1440 px
 * - 宽高比：2:3（0.6667）至 1.91:1
 * - 单图体积：≤ 8 MB
 */

export const IG_MIN_WIDTH = 320;
export const IG_MAX_WIDTH = 1440;
export const IG_MIN_ASPECT = 2 / 3;
export const IG_MAX_ASPECT = 1.91;
export const IG_ASPECT_EPSILON = 0.001;
export const IG_MAX_BYTES = 8_000_000;
export const IG_ALLOWED_MIMES = ['image/jpeg', 'image/png'] as const;

export type InstagramCropPresetKey = 'portrait' | 'square' | 'landscape';
export type InstagramCropAnchor = 'center' | 'top' | 'bottom';
export type InstagramComplianceIssue = 'aspect' | 'format' | 'size' | 'width';

export interface InstagramCropPreset {
  key: InstagramCropPresetKey;
  aspect: number;
  width: number;
  height: number;
  ratioLabel: string;
}

export const INSTAGRAM_CROP_PRESETS: readonly InstagramCropPreset[] = Object.freeze([
  { key: 'portrait', aspect: 4 / 5, width: 1080, height: 1350, ratioLabel: '4:5 (1080×1350)' },
  { key: 'square', aspect: 1, width: 1080, height: 1080, ratioLabel: '1:1 (1080×1080)' },
  { key: 'landscape', aspect: 1.91, width: 1080, height: 566, ratioLabel: '1.91:1 (1080×566)' },
]);

export interface InstagramAssessment {
  compliant: boolean;
  issues: InstagramComplianceIssue[];
  width: number;
  height: number;
  aspect: number;
}

export function assessInstagramImage(
  mimeType: string,
  byteLength: number,
  width: number,
  height: number,
): InstagramAssessment {
  const issues: InstagramComplianceIssue[] = [];
  if (!IG_ALLOWED_MIMES.includes(mimeType as (typeof IG_ALLOWED_MIMES)[number])) {
    issues.push('format');
  }
  if (byteLength > IG_MAX_BYTES) {
    issues.push('size');
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < IG_MIN_WIDTH || width > IG_MAX_WIDTH) {
    issues.push('width');
  }
  const aspect = height > 0 ? width / height : 0;
  if (aspect < IG_MIN_ASPECT - IG_ASPECT_EPSILON || aspect > IG_MAX_ASPECT + IG_ASPECT_EPSILON) {
    issues.push('aspect');
  }
  return {
    compliant: issues.length === 0,
    issues,
    width,
    height,
    aspect,
  };
}

export function pickRecommendedPreset(width: number, height: number): InstagramCropPresetKey {
  if (!width || !height) return 'square';
  const ratio = width / height;
  if (ratio < 0.9) return 'portrait';
  if (ratio > 1.25) return 'landscape';
  return 'square';
}

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  outW: number;
  outH: number;
}

/** 根据原图尺寸、目标预设和裁切锚点计算源裁切区与合规输出尺寸（纯函数）。 */
export function computeInstagramCropRect(
  srcW: number,
  srcH: number,
  presetKey: InstagramCropPresetKey,
  anchor: InstagramCropAnchor = 'center',
): CropRect {
  const preset = INSTAGRAM_CROP_PRESETS.find((item) => item.key === presetKey) ?? INSTAGRAM_CROP_PRESETS[1]!;
  const targetAspect = preset.aspect;
  const srcAspect = srcW / srcH;

  let sw = srcW;
  let sh = srcH;
  if (srcAspect > targetAspect) {
    // 原图偏宽：裁切左右
    sw = Math.max(1, Math.round(srcH * targetAspect));
  } else {
    // 原图偏高：裁切上下
    sh = Math.max(1, Math.round(srcW / targetAspect));
  }

  let sx = Math.round((srcW - sw) / 2);
  let sy = Math.round((srcH - sh) / 2);
  if (anchor === 'top') {
    sy = 0;
    sx = 0;
  } else if (anchor === 'bottom') {
    sy = Math.max(0, srcH - sh);
    sx = Math.max(0, srcW - sw);
  }
  sx = Math.max(0, Math.min(srcW - sw, sx));
  sy = Math.max(0, Math.min(srcH - sh, sy));

  // 输出宽度落在 320..1440 之间，尽量不无谓放大低分辨率图（低于 320px 时至少拉到 320px 或 preset 宽度）
  const desiredW = Math.min(IG_MAX_WIDTH, Math.max(IG_MIN_WIDTH, Math.min(preset.width, Math.max(sw, IG_MIN_WIDTH))));
  const outW = Math.min(IG_MAX_WIDTH, Math.max(IG_MIN_WIDTH, Math.round(desiredW)));
  // At narrow widths rounding down can cross the 1.91:1 maximum.
  const outH = presetKey === 'landscape' ? Math.ceil(outW / targetAspect) : Math.round(outW / targetAspect);

  return { sx, sy, sw, sh, outW, outH };
}

export async function probeImageFile(
  file: File,
  signal?: AbortSignal,
): Promise<{ img: HTMLImageElement; objectUrl: string; width: number; height: number }> {
  const objectUrl = URL.createObjectURL(file);
  const img = new Image();
  try {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        img.onload = img.onerror = null;
        if (error) reject(error);
        else resolve();
      };
      const abort = () => finish(new DOMException('Cancelled', 'AbortError'));
      const timer = window.setTimeout(() => finish(new Error('timeout')), 15_000);
      signal?.addEventListener('abort', abort, { once: true });
      img.onload = () => finish();
      img.onerror = () => finish(new Error('invalid'));
      img.src = objectUrl;
    });
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('invalid');
    return { img, objectUrl, width: img.naturalWidth, height: img.naturalHeight };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}

export interface RenderedInstagramCopy {
  file: File;
  previewUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
}

/** 将用户确认的裁切区域渲染为合规 JPEG 副本，保持体积 ≤ 8 MB。 */
export async function renderInstagramCompliantCopy(
  img: HTMLImageElement,
  presetKey: InstagramCropPresetKey,
  anchor: InstagramCropAnchor,
  originalName: string,
): Promise<RenderedInstagramCopy> {
  const rect = computeInstagramCropRect(img.naturalWidth, img.naturalHeight, presetKey, anchor);
  const canvas = document.createElement('canvas');
  canvas.width = rect.outW;
  canvas.height = rect.outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas unavailable');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, rect.outW, rect.outH);
  ctx.drawImage(img, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.outW, rect.outH);

  let blob: Blob | null = null;
  for (const quality of [0.92, 0.85, 0.78, 0.7]) {
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= IG_MAX_BYTES) break;
  }
  if (!blob?.size || !assessInstagramImage(blob.type, blob.size, rect.outW, rect.outH).compliant) {
    throw new Error('encode failed');
  }
  const baseName = originalName.replace(/\.[^.]+$/, '') || 'instagram-image';
  const file = new File([blob], `${baseName}-ig-${presetKey}.jpg`, {
    type: 'image/jpeg',
    lastModified: Date.now(),
  });
  return {
    file,
    previewUrl: URL.createObjectURL(file),
    width: rect.outW,
    height: rect.outH,
    sizeBytes: file.size,
  };
}
