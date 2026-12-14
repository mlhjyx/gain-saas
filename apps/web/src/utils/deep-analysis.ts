import { failureText } from '#/api/gainos';
import { $t } from '#/locales';

// 与引擎的官网比较规则一致，保留查询参数，忽略片段与末尾斜线。
export function websiteKey(raw?: string | null): string {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return url.origin + url.pathname.replace(/\/+$/, '') + url.search;
  } catch {
    return raw.trim();
  }
}

export function deepFailureText(error: unknown): string {
  const { code, title } = failureText(error);
  if (code === 'UNDERSTANDING_DEEP_IN_PROGRESS') return $t('gainosOb.deep.duplicate');
  if (code === 'UNDERSTANDING_DEEP_RETRY_NOT_ENABLED') return $t('gainosOb.deep.unavailable');
  return title;
}
