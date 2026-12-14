import { copyForError } from '@gain-saas/shared';
import expressLib from 'express';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { SESSION_COOKIE, type SessionService } from '../tenant/session.service.js';

export const SELLER_DOCUMENT_CONTENT_UPLOAD_PATH =
  '/api/companies/:companyId/seller-documents/:documentId/content';

export const SELLER_DOCUMENT_PART_UPLOAD_PATH =
  '/api/companies/:companyId/seller-documents/:documentId/parts/:partNumber';

export const SELLER_DOCUMENT_MAX_BYTES = 200 * 1024 * 1024;
export const SELLER_DOCUMENT_PART_MAX_BYTES = 6 * 1024 * 1024;

export type SessionVerifier = Pick<SessionService, 'verify'> &
  Partial<Pick<SessionService, 'clearCookieOptions'>>;

function sendUploadError(
  req: Request,
  res: Response,
  status: number,
  code: string,
  message: string,
): void {
  const acceptLanguage =
    typeof req.headers?.['accept-language'] === 'string'
      ? req.headers['accept-language']
      : undefined;
  const copy = copyForError(code, acceptLanguage);
  res.status(status).json({
    error: {
      code,
      userCopy: { title: copy.title, why: copy.why, next: copy.next },
    },
    meta: { engineCode: code, engineMessage: message },
  });
}

export function isSellerDocumentContentUploadPath(path: unknown): boolean {
  if (typeof path !== 'string' || !path.startsWith('/api/')) return false;
  const parts = path.split('/').filter(Boolean);
  return (
    parts.length === 6 &&
    parts[0] === 'api' &&
    parts[1] === 'companies' &&
    parts[2].length > 0 &&
    parts[3] === 'seller-documents' &&
    parts[4].length > 0 &&
    parts[5] === 'content'
  );
}

export function isSellerDocumentPartUploadPath(path: unknown): boolean {
  if (typeof path !== 'string' || !path.startsWith('/api/')) return false;
  const parts = path.split('/').filter(Boolean);
  return (
    parts.length === 7 &&
    parts[0] === 'api' &&
    parts[1] === 'companies' &&
    parts[2].length > 0 &&
    parts[3] === 'seller-documents' &&
    parts[4].length > 0 &&
    parts[5] === 'parts' &&
    parts[6].length > 0
  );
}

function isPayloadTooLarge(error: unknown): boolean {
  const record = error as { status?: number; statusCode?: number; type?: string } | null;
  return (
    record?.status === 413 ||
    record?.statusCode === 413 ||
    record?.type === 'entity.too.large'
  );
}

function clientRawBodyErrorStatus(error: unknown): number | null {
  const record = error as { status?: unknown; statusCode?: unknown } | null;
  const status =
    typeof record?.status === 'number'
      ? record.status
      : typeof record?.statusCode === 'number'
        ? record.statusCode
        : null;
  return status !== null && status >= 400 && status < 500 ? status : null;
}

function clientRawBodyErrorCode(status: number, error: unknown): string {
  const type = (error as { type?: unknown } | null)?.type;
  if (status === 415 || type === 'encoding.unsupported' || type === 'charset.unsupported') {
    return 'UNSUPPORTED_CONTENT_ENCODING';
  }
  return 'VALIDATION_ERROR';
}

/**
 * 资料库文件上传前置鉴权与大小门禁（作用于整文件 PUT .../content（流式透传 ≤200MB）与分片 PUT .../parts/:partNumber（6MB））：
 * - 使用与 `bff.module.ts:matchRoute()` 同构的路径分段规范化，消除 `//` 绕过与前缀过度匹配；
 * - 先校验真实 `saas_session` JWT 与 DB 会话未吊销，防止未登录请求触发大流/缓冲 DoS；
 * - 注册在全局 `express.json()` 之前；整文件 PUT .../content 不做整包缓冲，直接以原始流交由 BFF 流式转发至引擎；
 * - 对超过对应大小上限的请求按 Content-Length 快速返回 413，分片继续使用 6MB raw parser 并将 4xx 映射为标准 JSON。
 */
export function createSellerDocumentUploadMiddleware(
  sessionService: SessionVerifier,
  _legacyRawParser?: RequestHandler,
  partRawParser: RequestHandler = expressLib.raw({ type: () => true, limit: '6mb' }),
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const isContentUpload = req.method === 'PUT' && isSellerDocumentContentUploadPath(req.path);
    const isPartUpload = !isContentUpload && req.method === 'PUT' && isSellerDocumentPartUploadPath(req.path);
    if (!isContentUpload && !isPartUpload) {
      next();
      return;
    }

    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token !== 'string' || token.length === 0) {
      sendUploadError(req, res, 401, 'AUTH_REQUIRED', '请先登录');
      return;
    }

    let claims: Awaited<ReturnType<SessionVerifier['verify']>> = null;
    try {
      claims = await sessionService.verify(token);
    } catch {
      claims = null;
    }
    if (!claims) {
      const clearOpts = sessionService.clearCookieOptions?.();
      if (clearOpts) res.clearCookie?.(SESSION_COOKIE, clearOpts);
      else res.clearCookie?.(SESSION_COOKIE);
      sendUploadError(req, res, 401, 'AUTH_REQUIRED', '会话已过期,请重新登录');
      return;
    }

    const maxBytes = isPartUpload ? SELLER_DOCUMENT_PART_MAX_BYTES : SELLER_DOCUMENT_MAX_BYTES;
    const limitMessage = isPartUpload ? '上传分片超过 6MB 限制' : '上传文件超过 200MB 限制';
    const rawContentLength = req.headers?.['content-length'];
    const contentLength =
      typeof rawContentLength === 'string' && rawContentLength.trim() !== ''
        ? Number(rawContentLength)
        : Number.NaN;
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      sendUploadError(req, res, 413, 'PAYLOAD_TOO_LARGE', limitMessage);
      return;
    }

    if (isContentUpload) {
      // 整文件上传不缓冲进内存：放行原始 IncomingMessage，由 BffHandler + EngineHttp.uploadStream 流式转发至引擎。
      next();
      return;
    }

    partRawParser(req, res, (err?: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (isPayloadTooLarge(err)) {
        const message =
          err instanceof Error && err.message ? err.message : limitMessage;
        sendUploadError(req, res, 413, 'PAYLOAD_TOO_LARGE', message);
        return;
      }
      const clientStatus = clientRawBodyErrorStatus(err);
      if (clientStatus !== null) {
        const message =
          err instanceof Error && err.message ? err.message : '上传请求体格式无效';
        sendUploadError(
          req,
          res,
          clientStatus,
          clientRawBodyErrorCode(clientStatus, err),
          message,
        );
        return;
      }
      next(err);
    });
  };
}

export function registerSellerDocumentUploadMiddleware(
  expressInstance: Pick<Express, 'use'>,
  sessionService: SessionVerifier,
): void {
  expressInstance.use(createSellerDocumentUploadMiddleware(sessionService));
}
