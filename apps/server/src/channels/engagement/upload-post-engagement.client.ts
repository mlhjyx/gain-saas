import { stableAccountRef, validatedProfile, type BindingEvidence } from '../accounts/upload-post-account-client.js';
import { uploadPostConfiguredUrl } from '../upload-post-url.js';

export const CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT = Symbol('CHANNEL_UPLOAD_POST_ENGAGEMENT_CLIENT');

export type EngagementProvider = 'facebook' | 'instagram' | 'tiktok' | 'x';
export type XEngagementKind = 'liking_users' | 'reposted_by' | 'quote_posts';
export type CommentModerationAction =
  | 'hide'
  | 'unhide'
  | 'like'
  | 'unlike'
  | 'pin'
  | 'unpin'
  | 'edit'
  | 'enable_comments'
  | 'disable_comments';

export interface PrivateReplyButton {
  readonly title: string;
  readonly url: string;
}

export interface UploadPostRateLimitInfo {
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly resetAt: Date | null;
  readonly retryAfterSec: number | null;
}

export interface UploadPostHttpResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly rateLimit: UploadPostRateLimitInfo;
  readonly fromCache?: boolean;
}

export class UploadPostEngagementError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterSec: number | null = null,
    readonly reauthRequired: boolean = false,
  ) {
    super(code);
    this.name = 'UploadPostEngagementError';
  }
}

const DEFAULT_TIMEOUT_MS = 25_000;
const MAXIMUM_RESPONSE_BYTES = 2 * 1024 * 1024;
const ALLOWED_PREFIXES = ['/api/uploadposts/', '/api/analytics/'] as const;

export class UploadPostEngagementClient {
  private readonly baseUrl: URL;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = uploadPostConfiguredUrl(baseUrl);
    if (!apiKey || /[\x00-\x1f\x7f]/.test(apiKey)) {
      throw new Error('UPLOAD_POST_ENGAGEMENT_CREDENTIAL_INVALID');
    }
  }

  getPostAnalyticsByRequestId(
    requestId: string,
    platform: EngagementProvider,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({ platform });
    return this.get(`/api/uploadposts/post-analytics/${encodeURIComponent(requestId)}?${query}`, signal);
  }

  getPostAnalyticsByPostId(
    platformPostId: string,
    platform: EngagementProvider,
    user: string,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({ platform_post_id: platformPostId, platform, user });
    return this.get(`/api/uploadposts/post-analytics?${query}`, signal);
  }

  listPostMedia(
    platform: Exclude<EngagementProvider, 'x'>, user: string, signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({ platform, user, limit: '50' });
    return this.get(`/api/uploadposts/media?${query}`, signal);
  }

  getFacebookInsights(
    params: Readonly<{ user: string; pageId: string; objectId: string; metrics: readonly string[] }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({
      user: params.user,
      page_id: params.pageId,
      object_id: params.objectId,
      metric: params.metrics.join(','),
    });
    return this.get(`/api/uploadposts/facebook/insights?${query}`, signal);
  }

  listComments(
    params: Readonly<{
      platform: EngagementProvider;
      user: string;
      postId: string;
      commentId?: string;
      limit?: number;
      after?: string;
    }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({
      platform: params.platform,
      user: params.user,
      post_id: params.postId,
    });
    if (params.commentId) query.set('comment_id', params.commentId);
    if (params.limit) query.set('limit', String(Math.max(1, Math.min(50, Math.trunc(params.limit)))));
    if (params.after) query.set('after', params.after);
    return this.get(`/api/uploadposts/comments?${query}`, signal);
  }

  /**
   * X 近 7 天完整回复检索：固定追加 `is:reply` 过滤原推文，避免 0 回复产生 $0.015 固定费用。
   */
  searchRecentXReplies(
    params: Readonly<{ user: string; tweetId: string; sinceId?: string; limit?: number; cursor?: string }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({
      user: params.user,
      query: `conversation_id:${params.tweetId} is:reply`,
      limit: String(Math.max(10, Math.min(100, Math.trunc(params.limit ?? 100)))),
    });
    if (params.sinceId) query.set('since_id', params.sinceId);
    if (params.cursor) query.set('cursor', params.cursor);
    return this.get(`/api/uploadposts/x/read/search_recent?${query}`, signal);
  }

  getXMentions(
    params: Readonly<{ user: string; limit?: number; cursor?: string; replies?: 'only' | 'include' | 'exclude' }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({
      user: params.user,
      limit: String(Math.max(5, Math.min(100, Math.trunc(params.limit ?? 20)))),
      replies: params.replies ?? 'only',
    });
    if (params.cursor) query.set('cursor', params.cursor);
    return this.get(`/api/uploadposts/x/mentions?${query}`, signal);
  }

  getXEngagements(
    params: Readonly<{ user: string; kind: XEngagementKind; postId: string; limit?: number; cursor?: string }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const query = new URLSearchParams({
      user: params.user,
      post_id: params.postId,
      limit: String(Math.max(10, Math.min(100, Math.trunc(params.limit ?? 50)))),
    });
    if (params.cursor) query.set('cursor', params.cursor);
    return this.get(`/api/uploadposts/x/read/${encodeURIComponent(params.kind)}?${query}`, signal);
  }

  async getProfileCapabilities(
    username: string,
    provider: 'tiktok',
    signal?: AbortSignal,
  ): Promise<{
    status: number; capabilities: string[] | null; binding: BindingEvidence; rateLimit: UploadPostRateLimitInfo;
  }> {
    const res = await this.get(`/api/uploadposts/users/${encodeURIComponent(username)}`, signal);
    const receipt = { status: res.status, capabilities: null, rateLimit: res.rateLimit };
    if (res.fromCache) return { ...receipt, binding: 'unknown' };
    try {
      const profile = validatedProfile(username, res.status, res.body);
      if (!profile) return { ...receipt, binding: 'profile_missing' };
      const account = profile.socialAccounts[provider];
      if (account == null || account === '') return { ...receipt, binding: 'disconnected' };
      if (!isRecord(account)) return { ...receipt, binding: 'unknown' };
      if (account.reauth_required === true) return { ...receipt, binding: 'reauth_required' };
      if (account.reauth_required !== undefined && account.reauth_required !== false) return { ...receipt, binding: 'unknown' };
      const ref = stableAccountRef(account);
      if (!ref) return { ...receipt, binding: 'unknown' };
      const raw = account.capabilities;
      const capabilities = Array.isArray(raw) && raw.every(item =>
        typeof item === 'string' && item.trim().length > 0 && item.length <= 64) ? raw : null;
      return { ...receipt, binding: { accountRefs: [ref] }, capabilities };
    } catch {
      return { ...receipt, binding: 'unknown' };
    }
  }

  createComment(
    params: Readonly<{
      platform: EngagementProvider;
      user: string;
      message: string;
      postId?: string;
      commentId?: string;
    }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const body: Record<string, unknown> = {
      platform: params.platform,
      user: params.user,
      message: params.message,
    };
    if (params.postId) body.post_id = params.postId;
    if (params.commentId) body.comment_id = params.commentId;
    return this.requestJson('POST', '/api/uploadposts/comments/create', body, signal);
  }

  sendPrivateReply(
    params: Readonly<{
      platform: 'instagram';
      user: string;
      commentId: string;
      message: string;
      buttons?: readonly PrivateReplyButton[];
    }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const body: Record<string, unknown> = {
      platform: params.platform,
      user: params.user,
      comment_id: params.commentId,
      message: params.message,
    };
    if (params.buttons && params.buttons.length > 0) {
      body.buttons = params.buttons.map((b) => ({ title: b.title, url: b.url }));
    }
    return this.requestJson('POST', '/api/uploadposts/comments/reply', body, signal);
  }

  moderateComment(
    params: Readonly<{
      platform: EngagementProvider;
      user: string;
      action: CommentModerationAction;
      commentId?: string;
      postId?: string;
      message?: string;
    }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const body: Record<string, unknown> = {
      platform: params.platform,
      user: params.user,
      action: params.action,
    };
    if (params.commentId) body.comment_id = params.commentId;
    if (params.postId) body.post_id = params.postId;
    if (params.message !== undefined) body.message = params.message;
    return this.requestJson('POST', '/api/uploadposts/comments/action', body, signal);
  }

  deleteComment(
    params: Readonly<{
      platform: EngagementProvider;
      user: string;
      commentId: string;
      postId?: string;
    }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const body: Record<string, unknown> = {
      platform: params.platform,
      user: params.user,
      comment_id: params.commentId,
    };
    if (params.postId) body.post_id = params.postId;
    return this.requestJson('DELETE', '/api/uploadposts/comments/delete', body, signal);
  }

  /**
   * 从目标平台删除已发布的帖子（Upload-Post 仅支持 Facebook、X 等平台，Instagram/TikTok 返回 400）。
   */
  unpublishPost(
    params: Readonly<{ platform: 'facebook' | 'x'; user: string; postId: string }>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    return this.requestJson('POST', '/api/uploadposts/posts/unpublish', {
      platform: params.platform,
      user: params.user,
      post_id: params.postId,
    }, signal);
  }

  private async get(path: string, signal?: AbortSignal): Promise<UploadPostHttpResult> {
    return this.send('GET', path, undefined, signal);
  }

  private async requestJson(
    method: 'POST' | 'DELETE',
    path: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    return this.send(method, path, JSON.stringify(payload), signal);
  }

  private async send(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    rawBody: string | undefined,
    signal?: AbortSignal,
  ): Promise<UploadPostHttpResult> {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin || !ALLOWED_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      throw new UploadPostEngagementError(400, 'UPLOAD_POST_PATH_INVALID');
    }
    const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    const headers: Record<string, string> = {
      Authorization: `Apikey ${this.apiKey}`,
      Accept: 'application/json',
    };
    if (rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: rawBody,
        redirect: 'error',
        signal: requestSignal,
      });
    } catch {
      throw new UploadPostEngagementError(503, 'UPSTREAM_UNAVAILABLE');
    }
    const rateLimit = parseRateLimitHeaders(response.headers);
    const body = await readJsonBody(response);
    const cacheStatus = response.headers.get('cf-cache-status')?.toUpperCase();
    const fromCache = response.headers.has('age') || cacheStatus === 'HIT' || cacheStatus === 'STALE' || cacheStatus === 'UPDATING';
    return { status: response.status, body, rateLimit, fromCache };
  }
}

export function classifyUpstreamError(
  status: number,
  body: Readonly<Record<string, unknown>>,
  rateLimit: UploadPostRateLimitInfo,
): UploadPostEngagementError {
  const upstreamCode = typeof body.error_code === 'string' ? body.error_code : typeof body.code === 'string' ? body.code : '';
  const reauth = body.reauth_required === true
    || body.needs_reconnect === true
    || upstreamCode === 'tiktok_reconnect_required'
    || upstreamCode === 'facebook_reconnect_required'
    || upstreamCode === 'instagram_reauth_required'
    || upstreamCode === 'x_reauth_required'
    || upstreamCode === 'x_reconnect_required'
    || status === 401
    || status === 409;
  if (upstreamCode === 'tiktok_reconnect_required') {
    return new UploadPostEngagementError(status, 'TIKTOK_RECONNECT_REQUIRED', rateLimit.retryAfterSec, true);
  }
  if (upstreamCode === 'x_reconnect_required' || upstreamCode === 'x_reauth_required') {
    return new UploadPostEngagementError(status, 'X_RECONNECT_REQUIRED', rateLimit.retryAfterSec, true);
  }
  if (upstreamCode === 'x_daily_read_budget' || upstreamCode === 'x_read_payment_required') {
    return new UploadPostEngagementError(status, 'X_DAILY_READ_BUDGET', rateLimit.retryAfterSec, false);
  }
  if (upstreamCode === 'x_daily_write_limit' || upstreamCode === 'x_reply_limit') {
    return new UploadPostEngagementError(429, 'X_DAILY_WRITE_LIMIT', rateLimit.retryAfterSec, false);
  }
  if (typeof body.daily_dm_limit === 'number' || upstreamCode === 'daily_dm_limit') {
    return new UploadPostEngagementError(429, 'INSTAGRAM_DAILY_WRITE_LIMIT', rateLimit.retryAfterSec, false);
  }
  if (status === 429 || upstreamCode === 'facebook_rate_limited' || upstreamCode === 'x_rate_limited') {
    return new UploadPostEngagementError(429, 'UPSTREAM_RATE_LIMITED', rateLimit.retryAfterSec ?? 300, false);
  }
  if (status === 404 || upstreamCode === 'facebook_object_not_found' || upstreamCode === 'comment_not_found') {
    return new UploadPostEngagementError(404, upstreamCode === 'comment_not_found' ? 'COMMENT_NOT_FOUND' : 'UPSTREAM_POST_NOT_FOUND', null, false);
  }
  if (status === 403) {
    return new UploadPostEngagementError(403, 'UPSTREAM_ACTION_FORBIDDEN', null, false);
  }
  if (reauth) {
    return new UploadPostEngagementError(status, 'ACCOUNT_REAUTH_REQUIRED', null, true);
  }
  return new UploadPostEngagementError(status >= 500 ? 503 : status, 'UPSTREAM_REQUEST_FAILED', rateLimit.retryAfterSec, false);
}

function parseRateLimitHeaders(headers: Headers): UploadPostRateLimitInfo {
  const limit = parseNonNegativeInt(headers.get('x-ratelimit-limit'));
  const remaining = parseNonNegativeInt(headers.get('x-ratelimit-remaining'));
  const resetEpoch = parseNonNegativeInt(headers.get('x-ratelimit-reset'));
  const retryAfterSec = parseNonNegativeInt(headers.get('retry-after'));
  return {
    limit,
    remaining,
    resetAt: resetEpoch !== null ? new Date(resetEpoch * 1000) : null,
    retryAfterSec,
  };
}

function parseNonNegativeInt(raw: string | null): number | null {
  if (!raw) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

async function readJsonBody(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > MAXIMUM_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new UploadPostEngagementError(502, 'UPSTREAM_RESPONSE_TOO_LARGE');
    }
    chunks.push(Buffer.from(value));
  }
  const text = Buffer.concat(chunks, size).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
