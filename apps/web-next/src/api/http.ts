import { broadcastAuthSync } from '../realtime/auth-sync';
import { isAuth401ExemptApiPath } from '../router/navigation';

export interface ApiErrorUserCopy { title: string; why?: string; next?: string }
export interface ApiErrorInit {
  status: number; code: string; message: string; userCopy?: ApiErrorUserCopy; details?: unknown;
  retryAfterSeconds?: number; requestId?: string; engineCode?: string;
  isNetwork?: boolean; isAborted?: boolean; isTimeout?: boolean;
}
export class ApiError extends Error {
  readonly status!: number; readonly code!: string; readonly userCopy?: ApiErrorUserCopy; readonly details?: unknown;
  readonly retryAfterSeconds?: number; readonly requestId?: string; readonly engineCode?: string;
  readonly isNetwork: boolean; readonly isAborted: boolean; readonly isTimeout: boolean;
  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = 'ApiError';
    Object.assign(this, init);
    this.isNetwork = Boolean(init.isNetwork);
    this.isAborted = Boolean(init.isAborted);
    this.isTimeout = Boolean(init.isTimeout);
  }
}

export interface PagedEnvelope<T> {
  data: T[];
  page?: {
    nextCursor: string | null; hasMore: boolean; total?: number;
    next_cursor?: string | null; has_more?: boolean; truncated?: boolean; limit?: number;
  };
}
export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  params?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown; headers?: Record<string, string>; idempotencyKey?: string; dncEmailCheckId?: string;
  /** Required identifier on write receipts after removing the data envelope. */
  requiredReceiptId?: string;
  allowEmptyResponse?: boolean;
  responseType?: 'csv';
  /** Ordered probes apply maintenance only after validating their sequence. */
  deferRecovery?: boolean;
  signal?: AbortSignal; timeoutMs?: number; rawEnvelope?: boolean; noStore?: boolean;
}
export interface HttpClientConfig {
  baseUrl: string; getLocale?: () => string | undefined;
  onSessionInvalidated?: (reason: string) => void;
  onRecoveryHold?: (retryAfterSeconds: number, error: ApiError) => void;
}

export const LONG_TASK_TIMEOUT_MS = 240_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RECOVERY_RETRY_SECONDS = 60;
const config: HttpClientConfig = { baseUrl: '/api' };
let singleFlight401: Promise<void> | null = null;
let authEpoch = 0;
let sessionInvalidatedNotified = false;

export const configureHttp = (partial: Partial<HttpClientConfig>): void => { Object.assign(config, partial); };
export const resetSessionInvalidationState = (): void => { authEpoch++; singleFlight401 = null; sessionInvalidatedNotified = false; };

export function isAuth401Exempt(rawPath: string): boolean {
  const path = rawPath.split('?')[0]!;
  const apiPath = path.startsWith('/api/') || path === '/api' ? path : `/api${path.startsWith('/') ? path : `/${path}`}`;
  return isAuth401ExemptApiPath(apiPath);
}

function buildUrl(path: string, params?: HttpRequestOptions['params']): string {
  const base = config.baseUrl.replace(/\/$/, '');
  const norm = path.startsWith('/api/') ? path : `${base}${path.startsWith('/') ? path : `/${path}`}`;
  if (!params) return norm;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const suffix = qs.toString();
  return suffix ? `${norm}${norm.includes('?') ? '&' : '?'}${suffix}` : norm;
}

function parseRetryAfter(header: string | null, bodyVal?: unknown): number | undefined {
  if (typeof bodyVal === 'number' && Number.isFinite(bodyVal) && bodyVal > 0) return Math.ceil(bodyVal);
  const sec = header ? Number(header.trim()) : Number.NaN;
  return Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : undefined;
}

export function publicRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value) ? value : undefined;
}

function toApiError(status: number, body: unknown, res: Response): ApiError {
  const rec = (body && typeof body === 'object' ? body : null) as Record<string, unknown> | null;
  const err = (rec?.error && typeof rec.error === 'object' ? rec.error : null) as Record<string, unknown> | null;
  const meta = (rec?.meta && typeof rec.meta === 'object' ? rec.meta : null) as Record<string, unknown> | null;
  const uc = (err?.userCopy && typeof err.userCopy === 'object' ? err.userCopy : null) as Record<string, unknown> | null;
  const code = typeof err?.code === 'string' ? err.code : typeof rec?.code === 'string' ? rec.code : `HTTP_${status}`;
  const title = typeof uc?.title === 'string' ? uc.title : undefined;
  return new ApiError({
    status, code,
    message: title ?? (typeof err?.message === 'string' ? err.message : typeof rec?.message === 'string' ? rec.message : `HTTP ${status}`),
    userCopy: title ? { title, why: typeof uc?.why === 'string' ? uc.why : undefined, next: typeof uc?.next === 'string' ? uc.next : undefined } : undefined,
    details: err?.details,
    retryAfterSeconds: parseRetryAfter(res.headers.get('retry-after'), err?.retryAfterSeconds),
    requestId: publicRequestId(meta?.requestId) ?? publicRequestId(res.headers.get('x-request-id')),
    engineCode: typeof meta?.engineCode === 'string' ? meta.engineCode : undefined,
  });
}

export async function notifyUnauthorized(reason: string, confirmed = false): Promise<void> {
  const epoch = authEpoch;
  if (sessionInvalidatedNotified) return;
  if (!singleFlight401) {
    singleFlight401 = (async () => {
      try {
        if (!confirmed) {
          const res = await fetch(buildUrl('/auth/session'), { credentials: 'same-origin', cache: 'no-store' });
          if (res.status !== 401) return;
        }
      } catch { return; }
      if (epoch === authEpoch && !sessionInvalidatedNotified) {
        sessionInvalidatedNotified = true;
        if (config.onSessionInvalidated) {
          config.onSessionInvalidated(reason);
        } else {
          broadcastAuthSync({ type: 'SESSION_INVALIDATED', reason });
        }
      }
    })().finally(() => { if (epoch === authEpoch) singleFlight401 = null; });
  }
  await singleFlight401;
}

export async function httpRequest<T>(path: string, options: HttpRequestOptions = {}): Promise<T> {
  const { method = 'GET', params, body, headers = {}, idempotencyKey, dncEmailCheckId, signal, timeoutMs = DEFAULT_TIMEOUT_MS, rawEnvelope, noStore } = options;
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal) { if (signal.aborted) ctrl.abort(signal.reason); else signal.addEventListener('abort', onAbort, { once: true }); }
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : undefined;
  const reqHeaders: Record<string, string> = { Accept: options.responseType === 'csv' ? 'text/csv' : 'application/json', ...headers };
  const locale = config.getLocale?.();
  if (locale && !reqHeaders['Accept-Language']) reqHeaders['Accept-Language'] = locale;
  if (idempotencyKey) reqHeaders['Idempotency-Key'] = idempotencyKey;
  if (dncEmailCheckId) reqHeaders['X-DNC-Email-Check-Id'] = dncEmailCheckId;
  if (body !== undefined && !(body instanceof FormData) && !(body instanceof Blob)) reqHeaders['Content-Type'] = 'application/json';

  const epoch = authEpoch;
  let parsed: unknown = null;
  let res: Response;
  try {
    res = await fetch(buildUrl(path, params), {
      method, credentials: 'same-origin', cache: noStore ? 'no-store' : undefined, headers: reqHeaders,
      body: body === undefined ? undefined : body instanceof FormData || body instanceof Blob ? body : JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (options.responseType === 'csv' && res.ok) {
      if (!/^text\/csv(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) {
        throw new ApiError({ status: res.status, code: 'INVALID_CSV', message: 'Expected a CSV report' });
      }
      const file = await res.blob();
      ctrl.signal.throwIfAborted();
      if (!file.size) throw new ApiError({ status: res.status, code: 'EMPTY_CSV', message: 'Empty CSV report' });
      return { file, headers: res.headers } as T;
    }
    if (res.status !== 204) {
      try {
        const text = await res.text();
        ctrl.signal.throwIfAborted();
        if (text.trim() || !options.allowEmptyResponse) parsed = JSON.parse(text);
      } catch {
        if (res.ok) throw new ApiError({
          status: res.status, code: 'RESULT_UNKNOWN', message: 'Incomplete JSON response',
          isNetwork: true, isTimeout: timedOut, isAborted: !timedOut && ctrl.signal.aborted,
        });
      }
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const isAborted = !timedOut && (ctrl.signal.aborted || (err instanceof Error && err.name === 'AbortError'));
    throw new ApiError({ status: 0, code: timedOut ? 'REQUEST_TIMEOUT' : isAborted ? 'REQUEST_ABORTED' : 'NETWORK_ERROR', message: err instanceof Error ? err.message : 'Network error', isNetwork: !isAborted, isAborted, isTimeout: timedOut });
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  if (!res.ok || (parsed && typeof parsed === 'object' && 'error' in parsed)) {
    const apiErr = toApiError(res.status, parsed, res);
    if (!options.deferRecovery && epoch === authEpoch && res.status === 503 && apiErr.code === 'RECOVERY_HOLD') config.onRecoveryHold?.(apiErr.retryAfterSeconds ?? DEFAULT_RECOVERY_RETRY_SECONDS, apiErr);
    else if (epoch === authEpoch && res.status === 401 && !isAuth401Exempt(path)) await notifyUnauthorized(apiErr.code);
    throw apiErr;
  }
  if (rawEnvelope) return parsed as T;
  const result = parsed && typeof parsed === 'object' && 'data' in parsed ? parsed.data : parsed;
  if (options.requiredReceiptId) {
    const value = (result as Record<string, unknown> | null)?.[options.requiredReceiptId];
    if (typeof value !== 'string' || !value.trim()) {
      throw new ApiError({ status: res.status, code: 'RESULT_UNKNOWN', message: 'Missing receipt identifier', isNetwork: true });
    }
  }
  return result as T;
}

export const httpGet = <T>(path: string, options?: Omit<HttpRequestOptions, 'method' | 'body'>) => httpRequest<T>(path, { ...options, method: 'GET' });
export const httpPost = <T>(path: string, body?: unknown, options?: Omit<HttpRequestOptions, 'method' | 'body'>) => httpRequest<T>(path, { ...options, method: 'POST', body });
export const httpPut = <T>(path: string, body?: unknown, options?: Omit<HttpRequestOptions, 'method' | 'body'>) => httpRequest<T>(path, { ...options, method: 'PUT', body });
export const httpPatch = <T>(path: string, body?: unknown, options?: Omit<HttpRequestOptions, 'method' | 'body'>) => httpRequest<T>(path, { ...options, method: 'PATCH', body });
export const httpDelete = <T>(path: string, options?: Omit<HttpRequestOptions, 'method' | 'body'>) => httpRequest<T>(path, { ...options, method: 'DELETE' });
export async function httpPagedGet<T>(path: string, options?: Omit<HttpRequestOptions, 'method' | 'body' | 'rawEnvelope'>): Promise<PagedEnvelope<T>> {
  const raw = await httpRequest<Record<string, unknown>>(path, { ...options, method: 'GET', rawEnvelope: true });
  const body = (raw && !('page' in raw) && raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : raw) as PagedEnvelope<T> | null;
  const page = body?.page;
  const cursor = page?.nextCursor ?? page?.next_cursor;
  const nextCursor = typeof cursor === 'string' && cursor.trim() ? cursor : null;
  const more = page?.hasMore ?? page?.has_more;
  return {
    data: Array.isArray(body?.data) ? body.data : [],
    page: { ...page, nextCursor, hasMore: typeof more === 'boolean' ? more : nextCursor !== null },
  };
}
