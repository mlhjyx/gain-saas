/**
 * 发布日配额与 X 日发布熔断作用域定义（复用既有渠道库迁移 v25 的 `channels.upstream_quota_usage`）。
 *
 * 原则（已确认）：
 * - 绝不发明未证实的平台每日发帖数额或 X 发帖美元预算；
 * - 绝不扩大付费权限，绝不恢复已删除的获客工作空间执行预算；
 * - 仅当运营已按真实套餐在 `channels.upstream_quota_usage` 登记日限额行，
 *   或真实上游返回日限额/402 预算拒收触发次日 UTC 熔断时生效；无记录时不捏造默认限制。
 */

/** Upload-Post 账号级共享 X 日发布熔断/限额作用域（独立于读预算 `upload_post:x_read_usd`）。 */
export const X_PUBLISH_DAILY_QUOTA_SCOPE = 'upload_post:x_publish_daily';

/** 单渠道账号日发布配额作用域（仅在存在真实配置或上游熔断行时生效）。 */
export function publishAccountDailyQuotaScope(provider: string, accountId: string): string {
  return `upload_post:publish_daily:${provider}:${accountId}`;
}

export function nextUtcMidnight(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
}

const DAILY_QUOTA_OR_BUDGET_CODE_RE = /^(?:x_daily_write_limit|x_daily_budget|x_daily_limit|x_usage_limit|x_payment_required|daily_limit_exceeded|daily_publish_limit|payment_required)$/i;

/**
 * 判断上游拒收是否属于日配额/预算耗尽（HTTP 402 或明确的日限额/预算错误码）。
 * 瞬态突发 429（如 `x_rate_limited`）不视为全天熔断，避免误停当日后续正常发布。
 */
export function isDailyQuotaOrBudgetRejection(status: number, code: string): boolean {
  if (status === 402) return true;
  if (!code) return false;
  return DAILY_QUOTA_OR_BUDGET_CODE_RE.test(code);
}
