import {
  contradictsIdentity, matchesPublicationPostId, nativePlatformPostId, permalinkIdentity, postIdFields, postLinkFields, temporaryTikTokId,
} from '../engagement/post-presence.js';
import type { EngagementProvider } from '../engagement/upload-post-engagement.client.js';
import { PlatformContractError } from './publish-platform-contracts.js';
import { isDailyQuotaOrBudgetRejection } from './publish-quota.js';
import { publicResultUrl } from './publish-result-view.js';
import { PublishPreparationError } from './publish-execution.types.js';
import { isRecord } from './upload-post-publish-client.js';

export const invalidResult = { kind: 'result_unknown', errorCode: 'PUBLISH_RESULT_INVALID' } as const;
export const unknownResult = { kind: 'result_unknown', errorCode: 'PUBLISH_RESULT_UNKNOWN' } as const;

/**
 * 执行期素材/合同复核失败：优先保留平台合同/受理错误码，便于任务侧展示具体原因。
 */
export function preparedFailure(error: unknown): PublishPreparationError {
  if (error instanceof PublishPreparationError) return error;
  if (error instanceof PlatformContractError) return new PublishPreparationError(error.code, 'failed');
  const code = httpErrorCode(error);
  return new PublishPreparationError(code ?? 'PUBLISH_WORK_ITEM_INVALID', 'failed');
}

function httpErrorCode(error: unknown): string | undefined {
  const getResponse = (error as { getResponse?: () => unknown } | null)?.getResponse;
  if (typeof getResponse !== 'function') return undefined;
  const body = getResponse.call(error) as { error?: { code?: unknown } } | undefined;
  const code = body?.error?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
}

export function safeString(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= limit
    && !/[\x00-\x1f\x7f]/.test(value);
}

export function firstString(value: Readonly<Record<string, unknown>>, keys: readonly string[], limit: number) {
  for (const key of keys) {
    const candidate = value[key];
    if (safeString(candidate, limit)) return candidate;
  }
  return undefined;
}

/** Upload-Post 拒绝/未授权/限流的统一映射。 */
export function rejected(status: number, body: Readonly<Record<string, unknown>>) {
  const results = Array.isArray(body.results) ? body.results : isRecord(body.results) ? Object.values(body.results) : [];
  if (status >= 500 || [body, ...results.filter(isRecord)].some(row =>
    row.success === true || row.published === true || row.pending === true
    || (typeof row.status === 'string' && (completedStatuses.has(row.status) || unfinishedStatuses.has(row.status)))
    || [...postIdFields, ...postLinkFields].some(key => row[key] != null))) return unknownResult;
  const code = firstString(body, ['error_code', 'code'], 128) ?? '';
  if (isDailyQuotaOrBudgetRejection(status, code)) {
    return { kind: 'failed', errorCode: 'UPSTREAM_RATE_LIMITED', dailyQuotaTripped: true } as const;
  }
  if (status === 429 || code === 'reached_active_user_cap') {
    return { kind: 'failed', errorCode: 'UPSTREAM_RATE_LIMITED' } as const;
  }
  if (status === 401 || status === 404 || /token|auth|connect|profile_not_found/i.test(code)) {
    return { kind: 'action_required', errorCode: 'ACCOUNT_REAUTH_REQUIRED' } as const;
  }
  if (status === 403 && /profile_limit|profile_blocked/i.test(code)) {
    return { kind: 'failed', errorCode: 'PROFILE_LIMIT_REACHED' } as const;
  }
  // 账号级发布设置过期/不可用（如 tiktok_privacy_unavailable）需要用户刷新设置或重连后重试。
  if (/privacy_unavailable|settings_unavailable|settings_stale|unsupported_settings/i.test(code)) {
    return { kind: 'action_required', errorCode: 'PUBLISH_SETTINGS_STALE' } as const;
  }
  if ([400, 403, 422].includes(status)) return { kind: 'failed', errorCode: 'PLATFORM_CONSTRAINT_REJECTED' } as const;
  return unknownResult;
}

export function platformResult(body: Record<string, unknown>, provider: string): Record<string, unknown> | null {
  const results = body.results;
  const matching = Array.isArray(results)
    ? results.filter((row) => isRecord(row) && row.platform === provider)
    : isRecord(results) ? [results[provider]] : [];
  return matching.length === 1 && isRecord(matching[0]) ? matching[0] : null;
}

const completedStatuses = new Set(['completed', 'success', 'succeeded', 'published']);
const unfinishedStatuses = new Set(['pending', 'queued', 'processing', 'in_progress', 'publishing', 'retryable']);

export function matchesSubmission(
  body: Record<string, unknown>, provider: string, requestId: string, profile: string,
): boolean {
  // Each task is an independent upload, including when a batch has several Facebook Pages.
  if (Array.isArray(body.results) && body.results.length > 1) return false;
  if (isRecord(body.results) && Object.keys(body.results).some(key => key !== provider)) return false;
  if (body.success === false && typeof body.status === 'string' && unfinishedStatuses.has(body.status)) return false;
  const platform = platformResult(body, provider);
  return [body, platform].every((row) => !row || (
    [row.platform, row.provider].every(value => value === undefined || value === provider)
    && [row.request_id, row.requestId].every(id => id === undefined || id === requestId)
    && [row.profile_username, row.profileUsername, row.user].every(user => user === undefined || user === profile)
  ));
}

/** Decide only after collecting all evidence. Request completion alone does not prove publication. */
function receiptIssue(body: Record<string, unknown>, platform: Record<string, unknown>, hasPost: boolean) {
  if (body.status !== undefined && body.status !== 'completed') return invalidResult;
  const rows = [body, platform];
  if (rows.some(row => [row.pending, row.deleted, row.from_snapshot, row.fromSnapshot]
    .some(flag => flag != null && flag !== false)
    || row.deleted_at || row.deletedAt || row.processing || row.queued || row.in_progress || row.inProgress)) return invalidResult;
  if (platform.status === 'retryable') return unknownResult;
  if (rows.some(row => row.skipped === true) || platform.status === 'skipped') {
    if (hasPost || platform.success === true || platform.published === true || body.published === true) return invalidResult;
    return { kind: 'action_required', errorCode: 'ACCOUNT_REAUTH_REQUIRED' } as const;
  }
  const completed = typeof platform.status === 'string' && completedStatuses.has(platform.status);
  if (platform.success === false || platform.status === 'failed') {
    if (hasPost || (platform.status != null && platform.status !== 'failed')
      || platform.success === true || platform.published === true || body.published === true) {
      return invalidResult;
    }
    return rejected(400, { error_code: platform.error_code ?? platform.errorCode ?? platform.code
      ?? body.error_code ?? body.errorCode ?? body.code });
  }
  if (platform.success !== true || rows.some(row =>
    (row.success !== undefined && row.success !== true) || (row.published !== undefined && row.published !== true)
    || row.error || row.error_code || row.errorCode || row.error_type || row.errorType || row.error_message || row.errorMessage
    || row.failed || row.reauth_required || row.needs_reconnect || (Array.isArray(row.errors) ? row.errors.length > 0 : row.errors))
    || (platform.status != null && !completed)) return invalidResult;
  return undefined;
}

/** A platform may return a post ID or URL on the envelope, its result row, or both. */
export function publicationReceipt(
  provider: EngagementProvider | 'linkedin', body: Record<string, unknown>, platform: Record<string, unknown>,
) {
  const fields = provider === 'instagram' ? [...postIdFields, 'media_id', 'mediaId'] : postIdFields;
  const ids = new Set<string>();
  const links: string[] = [];
  let publicUrl: string | null = null;
  let invalid = false;
  let hasPost = false;
  let suppliedUrl = false;
  const records = [platform, body].map(source => {
    const row = { ...source };
    if (provider === 'tiktok' && [row.publish_id, row.publishId, ...fields.map(key => row[key])]
      .some(id => typeof id === 'string' && /^[vp]_inbox_/i.test(id))) invalid = true;
    for (const key of fields) {
      const value = row[key];
      if (value == null) continue;
      hasPost = true;
      if (temporaryTikTokId(provider, value)) {
        // A temporary upload handle is not a published post ID.
        delete row[key];
        continue;
      }
      const id = Number.isSafeInteger(value) ? String(value) : value;
      if (safeString(id, 480)) ids.add(id);
      else invalid = true;
    }
    for (const key of postLinkFields) {
      const raw = row[key];
      if (raw == null) continue;
      hasPost = true;
      if (typeof raw !== 'string') { invalid = true; continue; }
      suppliedUrl = true;
      publicUrl ??= publicResultUrl(provider, raw);
      // Tracking parameters cannot hide a conflicting path. Never display a rewritten URL.
      const link = publicResultUrl(provider, raw.trim().split(/[?#]/, 1)[0] ?? null);
      if (link) links.push(link);
    }
    return row;
  });
  const [postId] = ids;
  const issue = invalid || ids.size > 1 ? invalidResult : receiptIssue(body, platform, hasPost);
  return { postId, publicUrl, suppliedUrl, links, records, issue };
}

/**
 * Only a platform's native post ID may feed engagement and deletion. For a confirmed post without an ID,
 * keep the original request reference so the existing analytics check can fill it in later.
 */
export function publishedReference(
  receipt: ReturnType<typeof publicationReceipt>, provider: EngagementProvider,
  requestId: string, profile: string, facebookPageId: string | null = null,
): string | null {
  const postId = nativePlatformPostId(provider, receipt.postId);
  if (receipt.postId != null && !postId) return null;
  const links = receipt.links.map(url => permalinkIdentity(provider, url));
  const linkPostId = links[0]?.postId ?? null;
  if (links.some(link => link.postId !== linkPostId || (link.pageId !== null && link.pageId !== facebookPageId))) return null;
  const publication = { provider, facebookPageId, linkPostId, conflict: false };
  const expected = { provider, profile, publication, postId };
  if (!matchesPublicationPostId(publication, postId)
    || receipt.records.some(row => contradictsIdentity(expected, row, requestId))) return null;
  return postId ?? requestId;
}

/**
 * TikTok 直发模式下，供应商可能回退到草稿箱/收件箱。命中回退标记时不得记为成功。
 * 覆盖 fallback_to_inbox、v_inbox_file、草稿状态与 INBOX/DRAFT post_mode。
 */
export function containsInboxFallback(value: unknown, depth = 0): boolean {
  if (depth > 5 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => containsInboxFallback(item, depth + 1));
  const record = value as Record<string, unknown>;
  if (record.fallback_to_inbox === true || record.inbox_fallback === true
    || record.v_inbox_file === true || record.draft === true) return true;
  if (typeof record.status === 'string' && ['draft', 'send_to_user_inbox'].includes(record.status.toLowerCase())) return true;
  if (typeof record.post_mode === 'string' && ['inbox', 'draft', 'media_upload'].includes(record.post_mode.toLowerCase())) return true;
  return Object.values(record).some((nested) => containsInboxFallback(nested, depth + 1));
}
