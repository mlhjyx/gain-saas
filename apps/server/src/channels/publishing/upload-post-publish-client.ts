import { openAsBlob } from 'node:fs';
import { uploadPostConfiguredUrl } from '../upload-post-url.js';
import type { VerifiedPublishImage } from './publish-execution.types.js';

type UploadPostStatus = Readonly<{ status: number; body: Record<string, unknown> }>;

export interface VerifiedVideoFile {
  mimeType: 'video/mp4';
  byteLength: number;
  filePath: string;
}

const maximumResponseBytes = 64 * 1024;
/** 文本/图片请求保持现有 20 秒超时。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
/** 视频上传必须显著长于 20 秒；仍会与 Worker 的截止/关停信号合并。 */
export const VIDEO_UPLOAD_TIMEOUT_MS = 10 * 60_000;
const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const;

/**
 * Upload-Post 发布客户端。使用全局 fetch，以便在受控环境通过标准
 * HTTP(S)_PROXY / NODE_USE_ENV_PROXY 走企业出口，而不是依赖进程内直连。
 * 单次请求语义保持不变：禁止重定向重放、响应大小上限、显式超时。
 *
 * 图片按顺序以 `photos[]` 多部分字段提交；视频使用 Worker 已验证的临时文件，
 * 通过 fs.openAsBlob 交给 fetch 以流方式读取，避免把 100MB 级视频整体放入内存。
 */
export class UploadPostPublishClient {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly apiKey: string) {
    this.baseUrl = uploadPostConfiguredUrl(baseUrl);
    if (!apiKey || /[\x00-\x1f\x7f]/.test(apiKey)) throw new Error('UPLOAD_POST_CREDENTIAL_INVALID');
  }

  /** 兼容旧调用：纯文本走 upload_text，单图走 upload_photos。 */
  submit(
    requestId: string, fields: Readonly<Record<string, string>>, image: VerifiedPublishImage | undefined,
    signal: AbortSignal,
  ) {
    if (image) return this.submitPhotos(requestId, fields, [image], signal);
    return this.send('/api/upload_text', signal, { requestId, form: this.form(fields, requestId) });
  }

  /** 多图（1–4 张，按数组顺序）提交；X 图片与 Instagram 单图使用。 */
  submitPhotos(
    requestId: string, fields: Readonly<Record<string, string>>, photos: readonly VerifiedPublishImage[],
    signal: AbortSignal,
  ) {
    const form = this.form(fields, requestId);
    for (const [index, photo] of photos.entries()) {
      const filename = `asset-${index + 1}.` + extensions[photo.mimeType];
      const blob = new Blob([photo.bytes as unknown as BlobPart], { type: photo.mimeType });
      form.append('photos[]', blob, filename);
    }
    return this.send('/api/upload_photos', signal, { requestId, form });
  }

  /** 单条视频提交；文件由 Worker 预热校验并落临时文件，fetch 流式读取。 */
  async submitVideo(
    requestId: string, fields: Readonly<Record<string, string>>, video: VerifiedVideoFile, signal: AbortSignal,
  ) {
    const blob = await openAsBlob(video.filePath, { type: video.mimeType });
    if (blob.size !== video.byteLength) throw new Error('UPLOAD_POST_MEDIA_INVALID');
    const form = this.form(fields, requestId);
    form.append('video', blob, 'asset-1.mp4');
    return this.send('/api/upload', signal, { requestId, form }, VIDEO_UPLOAD_TIMEOUT_MS);
  }

  status(requestId: string, signal: AbortSignal) {
    return this.send('/api/uploadposts/status?' + new URLSearchParams({ request_id: requestId }), signal);
  }

  /** 限定一个请求、档案和平台。取两行以识别含糊结果，不回读整个档案的历史。 */
  linkedinHistory(requestId: string, profile: string, signal: AbortSignal) {
    const query = new URLSearchParams({
      request_id: requestId, profile_username: profile, platform: 'linkedin', limit: '2',
    });
    return this.send('/api/uploadposts/history?' + query, signal);
  }

  private form(fields: Readonly<Record<string, string>>, requestId: string): FormData {
    const form = new FormData();
    for (const [name, value] of Object.entries({ ...fields, request_id: requestId })) form.append(name, value);
    return form;
  }

  private async send(
    path: string,
    signal: AbortSignal,
    submission?: Readonly<{ requestId: string; form: FormData }>,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<UploadPostStatus> {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin) throw new Error('UPLOAD_POST_PATH_INVALID');
    const headers: Record<string, string> = { Authorization: 'Apikey ' + this.apiKey, Accept: 'application/json' };
    if (submission) {
      headers['Idempotency-Key'] = submission.requestId;
      headers['X-Request-Id'] = submission.requestId;
    }
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    requestSignal.throwIfAborted();
    // Use one HTTP request. A redirect, reset or misdirected response must not replay the POST.
    const response = await fetch(url, {
      method: submission ? 'POST' : 'GET',
      headers,
      ...(submission ? { body: submission.form } : {}),
      redirect: 'error',
      signal: requestSignal,
    });
    // A non-JSON error body must not turn a definitive payment refusal into an unknown delivery.
    if (response.status === 402) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, body: {} };
    }
    return { status: response.status, body: await readResponse(response) };
  }
}

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > maximumResponseBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('UPLOAD_POST_RESPONSE_INVALID');
    }
    chunks.push(Buffer.from(value));
  }
  const text = Buffer.concat(chunks, size).toString('utf8');
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error('UPLOAD_POST_RESPONSE_INVALID');
  return parsed;
}

export function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}
