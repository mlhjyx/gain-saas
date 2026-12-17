import type { ChatPersonalReminderView } from '#/api/channels';
import { formatDateTimeInTz } from './inbox-helpers';

export type DueReminderUrgency = 'due' | 'soon';

export interface SelectDueReminderOptions {
  /** Reference timestamp in epoch ms or Date/ISO string; defaults to Date.now() at call time (no polling). */
  now?: Date | number | string;
  /** Current active conversation ID in the reminders panel, used only to label current vs other conversation. */
  currentConversationId?: string;
  /** Optional look-ahead window in milliseconds for upcoming reminders. Defaults to 0 (due/overdue only). */
  soonWindowMs?: number;
}

export interface DueReminderNoticeItem {
  id: string;
  conversationId: string;
  isCurrentConversation: boolean;
  urgency: DueReminderUrgency;
  urgencyLabel: string;
  urgencyColor: 'orange' | 'red';
  /** Privacy-safe display label containing no original text, name, phone number, price, or raw ID. */
  maskedLabel: string;
  /** Privacy-safe placeholder shown while hidden by default. */
  maskedDetailText: string;
  /** Safe conversation scope indicator without exposing contact name or raw conversation ID. */
  scopeLabel: string;
  dueAt: string;
  dueTimeText: string;
  timeZone: string;
  originalDueTimeText: null | string;
  rescheduleCount: number;
  hasExcerpt: boolean;
  /** Original personal reminder fields; only rendered after explicit owner reveal inside the authorized panel. */
  note: string;
  messageExcerpt: null | string;
}

export const MASKED_REMINDER_NOTICE_PLACEHOLDER = '内容已默认隐藏（原文、名称、号码与价格）';

const WHATSAPP_JID_RE = /\b\d{5,24}(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)\b/giu;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const CURRENCY_PREFIX_AMOUNT_RE =
  /(?:USD|EUR|GBP|CNY|RMB|MXN|CAD|AUD|JPY|HKD|SGD|AED|BRL|US\$|CA\$|AU\$|HK\$|NT\$|[$€£¥₹])\s*\d{1,3}(?:[,，]\d{3})*(?:\.\d+)?(?:\s*(?:k|m|万|千))?/giu;
const AMOUNT_CURRENCY_SUFFIX_RE =
  /\b\d{1,3}(?:[,，]\d{3})*(?:\.\d+)?\s*(?:(?:USD|EUR|GBP|CNY|RMB|MXN|CAD|AUD|JPY|HKD|SGD|AED|BRL)\b|美元|美金|欧元|英镑|人民币|元|块|万)/giu;
const PHONE_NUMBER_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}/gu;

/**
 * Pure redaction helper for optional sanitized previews.
 * Masks WhatsApp JIDs, emails, currency/price amounts, and phone-like digit sequences.
 */
export function redactReminderSensitiveText(raw: null | string | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(WHATSAPP_JID_RE, '[号码已隐藏]')
    .replace(EMAIL_RE, '[邮箱已隐藏]')
    .replace(CURRENCY_PREFIX_AMOUNT_RE, '[价格已隐藏]')
    .replace(AMOUNT_CURRENCY_SUFFIX_RE, '[价格已隐藏]')
    .replace(PHONE_NUMBER_RE, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 7 ? '[号码已隐藏]' : match;
    });
}

function resolveNowMs(now: Date | number | string | undefined): number {
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  if (typeof now === 'string') {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

/**
 * Selects open personal reminders that are due (or within optional soonWindowMs)
 * and builds privacy-masked notice entries without side effects or external reads.
 */
export function selectDueReminderNotices(
  reminders: readonly ChatPersonalReminderView[],
  options: SelectDueReminderOptions = {},
): DueReminderNoticeItem[] {
  const nowMs = resolveNowMs(options.now);
  const soonWindowMs =
    typeof options.soonWindowMs === 'number' && Number.isFinite(options.soonWindowMs) && options.soonWindowMs > 0
      ? options.soonWindowMs
      : 0;
  const currentConvId = options.currentConversationId ?? '';

  const matched: Array<{
    dueMs: number;
    item: ChatPersonalReminderView;
    urgency: DueReminderUrgency;
  }> = [];

  for (const item of reminders) {
    if (item.status !== 'open') continue;
    const dueMs = Date.parse(item.dueAt);
    if (!Number.isFinite(dueMs)) continue;
    if (dueMs <= nowMs) {
      matched.push({ item, dueMs, urgency: 'due' });
    } else if (soonWindowMs > 0 && dueMs <= nowMs + soonWindowMs) {
      matched.push({ item, dueMs, urgency: 'soon' });
    }
  }

  matched.sort((a, b) => (a.dueMs !== b.dueMs ? a.dueMs - b.dueMs : a.item.id.localeCompare(b.item.id)));

  return matched.map(({ item, urgency }, index) => {
    const isCurrentConversation = Boolean(currentConvId) && item.conversationId === currentConvId;
    const rescheduled = Boolean(item.originalDueAt && item.originalDueAt !== item.dueAt);
    const originalTz = item.originalTimeZone || item.timeZone;
    return {
      id: item.id,
      conversationId: item.conversationId,
      isCurrentConversation,
      urgency,
      urgencyLabel: urgency === 'due' ? '已到期' : '即将到期',
      urgencyColor: urgency === 'due' ? 'red' : 'orange',
      maskedLabel: `${urgency === 'due' ? '到期提醒' : '临期提醒'} #${index + 1}`,
      maskedDetailText: MASKED_REMINDER_NOTICE_PLACEHOLDER,
      scopeLabel: isCurrentConversation ? '当前会话' : '其他会话',
      dueAt: item.dueAt,
      dueTimeText: formatDateTimeInTz(item.dueAt, item.timeZone),
      timeZone: item.timeZone,
      originalDueTimeText: rescheduled ? formatDateTimeInTz(item.originalDueAt, originalTz) : null,
      rescheduleCount: item.rescheduleHistory?.length ?? 0,
      hasExcerpt: Boolean(item.messageExcerpt?.trim()),
      note: item.note,
      messageExcerpt: item.messageExcerpt,
    };
  });
}

export function summarizeDueReminderNotices(items: readonly DueReminderNoticeItem[]): {
  total: number;
  dueCount: number;
  soonCount: number;
  headline: string;
} {
  let dueCount = 0;
  let soonCount = 0;
  for (const item of items) {
    if (item.urgency === 'due') dueCount += 1;
    else soonCount += 1;
  }
  const parts: string[] = [];
  if (dueCount > 0) parts.push(`${dueCount} 条已到期`);
  if (soonCount > 0) parts.push(`${soonCount} 条即将到期`);
  return {
    total: items.length,
    dueCount,
    soonCount,
    headline: parts.length ? `有 ${parts.join('、')}个人提醒` : '',
  };
}
