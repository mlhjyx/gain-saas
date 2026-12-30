import type { PurchaseQuoteVersionView } from '@/api/domains/purchases';
import type {
  ChatPersonalReminderItem,
  ContactLookupRequestItem,
  PurchaseHandoverItem,
} from '@/api/domains/workspace';

export function objectId(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

export type TodayAction = {
  key: string;
  title: string;
  subtitle: string;
  meta: string;
  attention?: boolean;
} & (
  | { kind: 'approval' | 'lookup'; item: ContactLookupRequestItem }
  | { kind: 'reminder'; item: ChatPersonalReminderItem }
  | { kind: 'handover'; item: PurchaseHandoverItem }
  | { kind: 'discount'; item: PurchaseQuoteVersionView }
);

// The API returns open reminders across all dates, in due-date order. Use the same
// local calendar as the header. Preserve the original scheduled zone in the detail.
export function reminderPeriod(iso: string, now: Date) {
  const due = Date.parse(iso);
  if (!Number.isFinite(due)) return 'undated';
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (due < start.getTime()) return 'earlier';
  start.setDate(start.getDate() + 1);
  return due < start.getTime() ? 'today' : 'later';
}

// The service can leave an older pending version in the list after a newer one
// took effect. Check the whole visible window before selecting pending versions.
// Current project ownership, buyer and chat links are rechecked on the quote page.
export function recentDiscounts(
  result: { canApproveSpecialDiscount: boolean; quotes: PurchaseQuoteVersionView[] },
  now: number,
  handovers: readonly PurchaseHandoverItem[],
  sellerCompanyId: string | null,
) {
  if (result.canApproveSpecialDiscount !== true || !Array.isArray(result.quotes)) return [];
  const versions = result.quotes.slice(0, 100);
  const transferring = new Set(handovers.map(item => item.projectId));
  const effectiveRevision = new Map<string, number>();
  for (const quote of versions) {
    if (quote.status === 'confirmed' || quote.status === 'approved') {
      effectiveRevision.set(quote.quoteId, Math.max(quote.revision, effectiveRevision.get(quote.quoteId) ?? 0));
    }
  }
  return versions.filter(quote =>
    quote.status === 'pending_approval' && quote.specialDiscount === true &&
    quote.expired === false && Date.parse(quote.validUntil) > now &&
    !quote.revokedAt && !quote.supersededById && !quote.approvedAt &&
    quote.termsComplete === true && quote.pendingFields?.length === 0 &&
    quote.modelOrOfferingRefs?.length > 0 && !!quote.renderedSummary?.trim() &&
    !!objectId(quote.id) && !!objectId(quote.projectId) && !!quote.buyerId && !!quote.conversationId &&
    !!quote.sellerCompanyId && (!sellerCompanyId || quote.sellerCompanyId === sellerCompanyId) &&
    !!quote.quoteId && Number.isSafeInteger(quote.revision) &&
    quote.revision > (effectiveRevision.get(quote.quoteId) ?? 0) && !transferring.has(quote.projectId),
  );
}
