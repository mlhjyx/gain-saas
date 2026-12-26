/**
 * 卖家资料大画册上传器（≤200MB / 6MB 分片，复用净化老站线上已验证边界处理）。
 *
 * 严格对齐后端真实 BFF 契约（apps/server/src/bff/routes.ts & seller-document-upload.middleware.ts）：
 *  1) POST /api/companies/:companyId/seller-documents/presign       （带 Idempotency-Key）
 *  2) POST /api/companies/:companyId/seller-documents/:docId/multipart/init
 *  3) PUT  /api/companies/:companyId/seller-documents/:docId/parts/:partNumber?uploadId=... （≤6MB raw, 180s）
 *  4) POST /api/companies/:companyId/seller-documents/:docId/multipart/complete
 *  5) PUT  /api/companies/:companyId/seller-documents/:docId/content （直传 ≤partSizeBytes, 600s）
 *  6) POST /api/companies/:companyId/seller-documents/:docId/commit
 *  7) GET  /api/seller-documents/:docId
 *  8) POST /api/seller-documents/:docId/retry
 *
 * 红线约束：
 *  - 同源 Cookie（fetch credentials: 'same-origin' / 同源 XHR）；
 *  - XHR upload.onprogress 实时字节进度与速率估算；
 *  - 单片最多 3 次指数退避重试（1s → 2s → 4s）；
 *  - 遇到 401/403/404/410 或超过单片重试上限，立即终止旧分片循环并进入失效重走 presign 回调；
 *  - 识别 409 SELLER_DOCUMENT_QUOTA_EXCEEDED（含 dimension: workspace | company | both | bytes）；
 *  - 全流程支持 AbortController / AbortSignal（登出/换号/用户停止立即中止在途 XHR）。
 */

import { ApiError, httpGet, httpPost } from './http';

export const DEFAULT_PART_SIZE_BYTES = 5 * 1024 * 1024;
/** 后端 BFF 分片 raw parser 硬上限：6 MiB（超限 413 PAYLOAD_TOO_LARGE）。 */
export const MAX_PART_SIZE_BYTES = 6 * 1024 * 1024;
export const LARGE_PDF_HINT_BYTES = 30 * 1024 * 1024;
export const MAX_PDF_FILE_BYTES = 200 * 1024 * 1024;
export const MAX_BINARY_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;

const MAX_PART_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1_000;
const PART_TIMEOUT_MS = 180_000;
const DIRECT_TIMEOUT_MS = 600_000;
const SESSION_INVALID_STATUSES = new Set([401, 403, 404, 410]);

export type UploadQuotaDimension = 'workspace' | 'company' | 'both' | 'bytes';

export interface PresignSellerDocumentInput {
  filename: string;
  mime: string;
  sizeBytes: number;
  sha256?: string;
  category?: string;
}

export interface PresignSellerDocumentResult {
  documentId: string;
  uploadUrl: string;
  expiresAt: string;
  partSizeBytes: number;
  directUploadSupported: boolean;
  uploadMode?: 'direct' | 'multipart';
}

export interface InitMultipartResult {
  documentId: string;
  uploadId: string;
  partSizeBytes: number;
}

export interface MultipartCompletedPart {
  partNumber: number;
  etag: string;
}

export interface SellerDocumentProgressItem {
  id: string;
  filename: string;
  status: string;
  mime?: string;
  sizeBytes?: number | string;
  chunkCount?: number;
  createdAt?: string;
  processingErrorCode?: string | null;
  parsedMeta?: Record<string, unknown> | null;
}

export interface UploadProgressSnapshot {
  phase: 'presigning' | 'initializing' | 'uploading' | 'completing' | 'committing' | 'done';
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSecond: number;
  currentPart?: number;
  totalParts?: number;
  completedParts: number;
}

export interface UploadPresignInvalidationContext {
  reason: 'session_expired' | 'part_retries_exhausted';
  status?: number;
  code?: string;
  failedPartNumber?: number;
  documentId?: string;
  uploadId?: string;
  completedParts: readonly MultipartCompletedPart[];
  error: UploadApiError;
}

export interface UploadSellerDocumentOptions {
  companyId: string;
  file: File;
  operationId?: string;
  category?: string;
  signal?: AbortSignal;
  /** 允许在 403/404/410（非 401）失效时自动回调并重走 presign 的最大次数，默认 0（仅触发回调交由上层决定）。 */
  autoRepresignAttempts?: number;
  onProgress?: (snapshot: UploadProgressSnapshot) => void;
  /** 当旧分片上传遇到 401/403/404/410 或单片 3 次重试耗尽时立即触发。 */
  onPresignRequired?: (ctx: UploadPresignInvalidationContext) => void | Promise<void>;
}

export class UploadApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly title?: string;
  readonly why?: string;
  readonly next?: string;
  readonly quotaDimension?: UploadQuotaDimension;
  readonly requestId?: string;
  readonly isNetwork: boolean;
  readonly isAborted: boolean;
  readonly requiresPresign: boolean;

  constructor(
    message: string,
    opts: {
      status?: number;
      code?: string;
      title?: string;
      why?: string;
      next?: string;
      quotaDimension?: UploadQuotaDimension;
      requestId?: string;
      isNetwork?: boolean;
      isAborted?: boolean;
      requiresPresign?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'UploadApiError';
    this.status = opts.status;
    this.code = opts.code;
    this.title = opts.title;
    this.why = opts.why;
    this.next = opts.next;
    this.quotaDimension = opts.quotaDimension;
    this.requestId = opts.requestId;
    this.isNetwork = Boolean(opts.isNetwork);
    this.isAborted = Boolean(opts.isAborted);
    this.requiresPresign = Boolean(opts.requiresPresign);
  }
}

export const SELLER_DOC_MIME_BY_EXT: Record<string, string> = {
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  md: 'text/markdown',
  pdf: 'application/pdf',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const ALLOWED_MIMES = new Set(Object.values(SELLER_DOC_MIME_BY_EXT));
const TEXT_MIMES = new Set(['text/markdown', 'text/plain']);

export function detectDocumentMime(file: Pick<File, 'name' | 'type'>): string | null {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (ext && ext in SELLER_DOC_MIME_BY_EXT) return SELLER_DOC_MIME_BY_EXT[ext] ?? null;
  if (file.type && ALLOWED_MIMES.has(file.type)) return file.type;
  return null;
}

export type FileValidationResult =
  | { ok: false; code: 'UNSUPPORTED_TYPE' | 'FILE_TOO_LARGE' | 'TEXT_TOO_LARGE' }
  | { ok: true; mime: string; largePdfHint: boolean };

export function validateSellerDocumentFile(file: Pick<File, 'name' | 'size' | 'type'>): FileValidationResult {
  const mime = detectDocumentMime(file);
  if (!mime) return { ok: false, code: 'UNSUPPORTED_TYPE' };
  if (TEXT_MIMES.has(mime)) {
    if (file.size > MAX_TEXT_FILE_BYTES) return { ok: false, code: 'TEXT_TOO_LARGE' };
    return { ok: true, mime, largePdfHint: false };
  }
  const maxBytes = mime === 'application/pdf' ? MAX_PDF_FILE_BYTES : MAX_BINARY_FILE_BYTES;
  if (file.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE' };
  return { ok: true, mime, largePdfHint: mime === 'application/pdf' && file.size > LARGE_PDF_HINT_BYTES };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '—';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

function generateOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `upload-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function extractQuotaDimension(code: string | undefined, details: unknown): UploadQuotaDimension | undefined {
  if (code !== 'SELLER_DOCUMENT_QUOTA_EXCEEDED' || !details || typeof details !== 'object') return undefined;
  const dim = (details as { dimension?: unknown }).dimension;
  return dim === 'workspace' || dim === 'company' || dim === 'both' || dim === 'bytes' ? dim : undefined;
}

function publicRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value) ? value : undefined;
}

function convertApiError(err: unknown, requiresPresign = false): UploadApiError {
  if (err instanceof UploadApiError) {
    return requiresPresign && !err.requiresPresign
      ? new UploadApiError(err.message, { ...err, requiresPresign: true })
      : err;
  }
  if (err instanceof ApiError) {
    return new UploadApiError(err.message, {
      status: err.status || undefined,
      code: err.code,
      title: err.userCopy?.title,
      why: err.userCopy?.why,
      next: err.userCopy?.next,
      quotaDimension: extractQuotaDimension(err.code, err.details),
      requestId: err.requestId,
      isNetwork: err.isNetwork,
      isAborted: err.isAborted,
      requiresPresign,
    });
  }
  return new UploadApiError(err instanceof Error ? err.message : 'Upload failed', {
    isNetwork: true,
    requiresPresign,
  });
}

function parseXhrError(status: number, rawBody: unknown, headerId: string | null): UploadApiError {
  const body = (rawBody && typeof rawBody === 'object' ? rawBody : null) as {
    error?: { code?: string; message?: string; details?: unknown; userCopy?: { title?: string; why?: string; next?: string } };
    message?: string;
    meta?: { requestId?: unknown };
  } | null;
  const err = body?.error;
  const uc = err?.userCopy;
  const code = typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(err.code) ? err.code : undefined;
  return new UploadApiError(uc?.title ?? err?.message ?? body?.message ?? `HTTP ${status}`, {
    status,
    code,
    title: uc?.title,
    why: uc?.why,
    next: uc?.next,
    quotaDimension: extractQuotaDimension(code, err?.details),
    requestId: publicRequestId(body?.meta?.requestId) ?? publicRequestId(headerId),
    requiresPresign: SESSION_INVALID_STATUSES.has(status),
  });
}

function sendBinaryWithXhr<T>(params: {
  url: string;
  body: Blob;
  contentType: string;
  timeoutMs: number;
  signal?: AbortSignal;
  parseJsonResponse: boolean;
  onProgress?: (loaded: number, total: number) => void;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (params.signal?.aborted) {
      reject(new UploadApiError('Upload aborted', { isAborted: true }));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', params.url, true);
    // 同源 /api 请求自动携带同源 Cookie（不置跨站凭据）
    xhr.timeout = params.timeoutMs;
    xhr.setRequestHeader('Content-Type', params.contentType);

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      params.signal?.removeEventListener('abort', onAbort);
    };

    if (xhr.upload && params.onProgress) {
      xhr.upload.onprogress = (ev: ProgressEvent) => {
        const total = ev.lengthComputable && ev.total > 0 ? ev.total : params.body.size;
        params.onProgress?.(Math.min(ev.loaded, total), total);
      };
    }

    xhr.onload = () => {
      cleanup();
      let parsed: unknown = null;
      if (xhr.responseText) {
        try {
          parsed = JSON.parse(xhr.responseText);
        } catch {
          parsed = null;
        }
      }
      const hasErr = Boolean(parsed && typeof parsed === 'object' && 'error' in parsed);
      if (xhr.status >= 200 && xhr.status < 300 && !hasErr) {
        params.onProgress?.(params.body.size, params.body.size);
        const data =
          parsed && typeof parsed === 'object' && 'data' in (parsed as Record<string, unknown>)
            ? (parsed as { data: T }).data
            : (parsed as T);
        if (params.parseJsonResponse && (!data || typeof data !== 'object')) {
          reject(
            new UploadApiError('Incomplete part response', {
              isNetwork: true,
              requestId: publicRequestId(xhr.getResponseHeader('x-request-id')),
            }),
          );
          return;
        }
        resolve(data);
        return;
      }
      reject(parseXhrError(xhr.status, parsed, xhr.getResponseHeader('x-request-id')));
    };

    xhr.onerror = () => {
      cleanup();
      reject(new UploadApiError('Network error during upload', { isNetwork: true }));
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(new UploadApiError('Upload timed out', { isNetwork: true }));
    };

    xhr.onabort = () => {
      cleanup();
      reject(new UploadApiError('Upload aborted', { isAborted: true }));
    };

    xhr.send(params.body);
  });
}

function clampPartSize(size: unknown): number {
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
    return DEFAULT_PART_SIZE_BYTES;
  }
  return Math.min(Math.floor(size), MAX_PART_SIZE_BYTES);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadApiError('Upload aborted', { isAborted: true }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadApiError('Upload aborted', { isAborted: true }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 底层原子接口，全部对齐 /api/companies/:companyId/seller-documents/* 真实 BFF 路由。 */
export const sellerDocumentUploadClient = {
  async presign(
    companyId: string,
    input: PresignSellerDocumentInput,
    operationId: string,
    signal?: AbortSignal,
  ): Promise<PresignSellerDocumentResult> {
    try {
      const raw = await httpPost<PresignSellerDocumentResult>(
        `/companies/${encodeURIComponent(companyId)}/seller-documents/presign`,
        input,
        { idempotencyKey: operationId, signal },
      );
      if (!raw?.documentId) throw new UploadApiError('Missing documentId in presign response', { isNetwork: true });
      return {
        ...raw,
        partSizeBytes: clampPartSize(raw.partSizeBytes),
        directUploadSupported: Boolean(raw.directUploadSupported),
      };
    } catch (err) {
      throw convertApiError(err);
    }
  },

  async initMultipart(companyId: string, documentId: string, signal?: AbortSignal): Promise<InitMultipartResult> {
    try {
      const raw = await httpPost<InitMultipartResult>(
        `/companies/${encodeURIComponent(companyId)}/seller-documents/${encodeURIComponent(documentId)}/multipart/init`,
        {},
        { signal },
      );
      return {
        documentId: raw.documentId || documentId,
        uploadId: raw.uploadId,
        partSizeBytes: clampPartSize(raw.partSizeBytes),
      };
    } catch (err) {
      throw convertApiError(err);
    }
  },

  uploadPart(params: {
    companyId: string;
    documentId: string;
    uploadId: string;
    partNumber: number;
    blob: Blob;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  }): Promise<MultipartCompletedPart> {
    const url =
      `/api/companies/${encodeURIComponent(params.companyId)}/seller-documents/` +
      `${encodeURIComponent(params.documentId)}/parts/${params.partNumber}?uploadId=${encodeURIComponent(params.uploadId)}`;
    return sendBinaryWithXhr<{ etag: string; partNumber?: number }>({
      url,
      body: params.blob,
      contentType: 'application/octet-stream',
      timeoutMs: PART_TIMEOUT_MS,
      signal: params.signal,
      parseJsonResponse: true,
      onProgress: params.onProgress,
    }).then((res) => ({
      etag: res.etag,
      partNumber: res.partNumber ?? params.partNumber,
    }));
  },

  async completeMultipart(
    companyId: string,
    documentId: string,
    payload: { uploadId: string; parts: MultipartCompletedPart[] },
    signal?: AbortSignal,
  ): Promise<SellerDocumentProgressItem> {
    try {
      return await httpPost<SellerDocumentProgressItem>(
        `/companies/${encodeURIComponent(companyId)}/seller-documents/${encodeURIComponent(documentId)}/multipart/complete`,
        payload,
        { signal },
      );
    } catch (err) {
      const converted = convertApiError(err);
      if (converted.status && SESSION_INVALID_STATUSES.has(converted.status)) {
        throw convertApiError(converted, true);
      }
      throw converted;
    }
  },

  uploadDirectContent(params: {
    companyId: string;
    documentId: string;
    file: Blob;
    mime: string;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  }): Promise<SellerDocumentProgressItem | undefined> {
    const url =
      `/api/companies/${encodeURIComponent(params.companyId)}/seller-documents/` +
      `${encodeURIComponent(params.documentId)}/content`;
    return sendBinaryWithXhr<SellerDocumentProgressItem | undefined>({
      url,
      body: params.file,
      contentType: params.mime,
      timeoutMs: DIRECT_TIMEOUT_MS,
      signal: params.signal,
      parseJsonResponse: false,
      onProgress: params.onProgress,
    });
  },

  async commit(companyId: string, documentId: string, signal?: AbortSignal): Promise<SellerDocumentProgressItem> {
    try {
      return await httpPost<SellerDocumentProgressItem>(
        `/companies/${encodeURIComponent(companyId)}/seller-documents/${encodeURIComponent(documentId)}/commit`,
        {},
        { signal },
      );
    } catch (err) {
      throw convertApiError(err);
    }
  },

  fetchDocument(documentId: string, signal?: AbortSignal): Promise<SellerDocumentProgressItem> {
    return httpGet<SellerDocumentProgressItem>(`/seller-documents/${encodeURIComponent(documentId)}`, { signal });
  },

  retryProcessing(documentId: string, signal?: AbortSignal): Promise<SellerDocumentProgressItem> {
    return httpPost<SellerDocumentProgressItem>(`/seller-documents/${encodeURIComponent(documentId)}/retry`, {}, { signal });
  },
};

/**
 * 完整文件上传状态机（直传 ≤partSizeBytes 或 ≤6MB 分片上传 + 单片 3 次退避重试 + 失效即刻终止并回调重走 presign）。
 */
export async function uploadSellerDocument(options: UploadSellerDocumentOptions): Promise<SellerDocumentProgressItem> {
  const validation = validateSellerDocumentFile(options.file);
  if (!validation.ok) {
    throw new UploadApiError(`File validation failed: ${validation.code}`, { code: validation.code });
  }

  const maxPresignCycles = Math.max(0, options.autoRepresignAttempts ?? 0);
  const totalBytes = options.file.size;
  let cycle = 0;

  while (true) {
    if (options.signal?.aborted) {
      throw new UploadApiError('Upload aborted', { isAborted: true });
    }

    const opId = cycle === 0 && options.operationId ? options.operationId : generateOperationId();
    const startedAt = Date.now();
    const emitProgress = (
      phase: UploadProgressSnapshot['phase'],
      loadedBytes: number,
      extra: { currentPart?: number; totalParts?: number; completedParts?: number } = {},
    ) => {
      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      options.onProgress?.({
        phase,
        loadedBytes,
        totalBytes,
        percent: totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 100,
        bytesPerSecond: Math.round(loadedBytes / elapsedSec),
        currentPart: extra.currentPart,
        totalParts: extra.totalParts,
        completedParts: extra.completedParts ?? 0,
      });
    };

    emitProgress('presigning', 0);
    const presign = await sellerDocumentUploadClient.presign(
      options.companyId,
      {
        filename: options.file.name,
        mime: validation.mime,
        sizeBytes: totalBytes,
        ...(options.category ? { category: options.category } : {}),
      },
      opId,
      options.signal,
    );

    const useDirect =
      presign.uploadMode === 'direct' ||
      (presign.uploadMode !== 'multipart' && presign.directUploadSupported && totalBytes <= presign.partSizeBytes);

    if (useDirect) {
      emitProgress('uploading', 0, { currentPart: 1, totalParts: 1, completedParts: 0 });
      await sellerDocumentUploadClient.uploadDirectContent({
        companyId: options.companyId,
        documentId: presign.documentId,
        file: options.file,
        mime: validation.mime,
        signal: options.signal,
        onProgress: (loaded) => emitProgress('uploading', loaded, { currentPart: 1, totalParts: 1, completedParts: 0 }),
      });
      emitProgress('committing', totalBytes, { currentPart: 1, totalParts: 1, completedParts: 1 });
      const committed = await sellerDocumentUploadClient.commit(options.companyId, presign.documentId, options.signal);
      emitProgress('done', totalBytes, { currentPart: 1, totalParts: 1, completedParts: 1 });
      return committed;
    }

    emitProgress('initializing', 0);
    const init = await sellerDocumentUploadClient.initMultipart(options.companyId, presign.documentId, options.signal);
    const partSize = clampPartSize(init.partSizeBytes || presign.partSizeBytes);
    const totalParts = Math.max(1, Math.ceil(totalBytes / partSize));
    const completedParts: MultipartCompletedPart[] = [];
    let uploadedBytesBeforeCurrent = 0;

    let invalidatedCtx: UploadPresignInvalidationContext | null = null;

    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      const start = (partNumber - 1) * partSize;
      const end = Math.min(totalBytes, start + partSize);
      const slice = options.file.slice(start, end);

      let partResult: MultipartCompletedPart | null = null;
      let lastError: UploadApiError | null = null;

      for (let attempt = 0; attempt <= MAX_PART_RETRIES; attempt += 1) {
        if (options.signal?.aborted) {
          throw new UploadApiError('Upload aborted', { isAborted: true });
        }
        try {
          partResult = await sellerDocumentUploadClient.uploadPart({
            companyId: options.companyId,
            documentId: presign.documentId,
            uploadId: init.uploadId,
            partNumber,
            blob: slice,
            signal: options.signal,
            onProgress: (loaded) => {
              emitProgress('uploading', uploadedBytesBeforeCurrent + loaded, {
                currentPart: partNumber,
                totalParts,
                completedParts: completedParts.length,
              });
            },
          });
          break;
        } catch (err) {
          const uploadErr = convertApiError(err);
          if (uploadErr.isAborted) throw uploadErr;

          // 401/403/404/410 立即终止旧分片循环并进入失效重走 presign 回调
          if (uploadErr.status && SESSION_INVALID_STATUSES.has(uploadErr.status)) {
            const invalidErr = convertApiError(uploadErr, true);
            invalidatedCtx = {
              reason: 'session_expired',
              status: invalidErr.status,
              code: invalidErr.code,
              failedPartNumber: partNumber,
              documentId: presign.documentId,
              uploadId: init.uploadId,
              completedParts: [...completedParts],
              error: invalidErr,
            };
            break;
          }

          lastError = uploadErr;
          if (attempt < MAX_PART_RETRIES) {
            const delayMs = RETRY_BASE_DELAY_MS * Math.pow(2, attempt); // 1s -> 2s -> 4s
            await sleepWithAbort(delayMs, options.signal);
          }
        }
      }

      if (invalidatedCtx) break;

      if (!partResult) {
        const exhaustedErr = convertApiError(lastError ?? new UploadApiError('Part upload retries exhausted'), true);
        invalidatedCtx = {
          reason: 'part_retries_exhausted',
          status: exhaustedErr.status,
          code: exhaustedErr.code,
          failedPartNumber: partNumber,
          documentId: presign.documentId,
          uploadId: init.uploadId,
          completedParts: [...completedParts],
          error: exhaustedErr,
        };
        break;
      }

      completedParts.push(partResult);
      uploadedBytesBeforeCurrent += slice.size;
      emitProgress('uploading', uploadedBytesBeforeCurrent, {
        currentPart: partNumber,
        totalParts,
        completedParts: completedParts.length,
      });
    }

    if (invalidatedCtx) {
      await options.onPresignRequired?.(invalidatedCtx);
      // 401 属于会话鉴权失效，绝不盲目自动重走 presign；仅对非 401 且允许自动重走时重启周期
      if (invalidatedCtx.status !== 401 && cycle < maxPresignCycles) {
        cycle += 1;
        continue;
      }
      throw invalidatedCtx.error;
    }

    try {
      emitProgress('completing', totalBytes, { currentPart: totalParts, totalParts, completedParts: totalParts });
      await sellerDocumentUploadClient.completeMultipart(
        options.companyId,
        presign.documentId,
        { uploadId: init.uploadId, parts: completedParts },
        options.signal,
      );
    } catch (err) {
      const completeErr = convertApiError(err);
      if (completeErr.requiresPresign) {
        const ctx: UploadPresignInvalidationContext = {
          reason: 'session_expired',
          status: completeErr.status,
          code: completeErr.code,
          documentId: presign.documentId,
          uploadId: init.uploadId,
          completedParts: [...completedParts],
          error: completeErr,
        };
        await options.onPresignRequired?.(ctx);
        if (completeErr.status !== 401 && cycle < maxPresignCycles) {
          cycle += 1;
          continue;
        }
      }
      throw completeErr;
    }

    emitProgress('committing', totalBytes, { currentPart: totalParts, totalParts, completedParts: totalParts });
    const committed = await sellerDocumentUploadClient.commit(options.companyId, presign.documentId, options.signal);
    emitProgress('done', totalBytes, { currentPart: totalParts, totalParts, completedParts: totalParts });
    return committed;
  }
}
