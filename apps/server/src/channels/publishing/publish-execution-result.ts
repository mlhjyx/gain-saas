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

/** 公开作品链接必须通过平台域名/路径白名单后才落库。 */
export function safePublicResultUrl(provider: string, value: unknown): string | null {
  return typeof value === 'string' ? publicResultUrl(provider, value) : null;
}

export function platformResult(body: Record<string, unknown>, provider: string): Record<string, unknown> | null {
  const results = body.results;
  const matching = Array.isArray(results)
    ? results.filter((row) => isRecord(row) && row.platform === provider)
    : isRecord(results) ? [results[provider]] : [];
  return matching.length === 1 && isRecord(matching[0]) ? matching[0] : null;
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
  if (typeof record.status === 'string' && record.status.toLowerCase() === 'draft') return true;
  if (typeof record.post_mode === 'string' && ['inbox', 'draft'].includes(record.post_mode.toLowerCase())) return true;
  return Object.values(record).some((nested) => containsInboxFallback(nested, depth + 1));
}
