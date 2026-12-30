import type {
  PurchaseProjectView,
  PurchaseQuoteVersionView as Quote,
  PurchaseSourceView,
} from '@/api/domains/purchases';

/** Keep the decimals the seller entered. A unit price does not imply a total. */
export function quoteMoney(currency: string | null, value: string | undefined, locale: string): string {
  if (!value?.trim()) return '—';
  const raw = value.trim();
  if (!/^\d{1,48}(?:\.\d{1,6})?$/.test(raw)) return [currency, raw].filter(Boolean).join(' ');
  const [whole, fraction] = raw.split('.');
  const amount = BigInt(whole!).toLocaleString(locale) + (fraction ? '.' + fraction : '');
  return [currency, amount].filter(Boolean).join(' ');
}

function micros(raw?: string) {
  if (!raw || !/^\d{1,48}(?:\.\d{1,6})?$/.test(raw)) return null;
  const [whole, fraction = ''] = raw.split('.');
  return BigInt(whole! + fraction.padEnd(6, '0'));
}

function fromMicros(amount: bigint) {
  const fraction = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return (amount / 1_000_000n).toString() + (fraction ? '.' + fraction : '');
}

/** Show a customer-facing price comparison only for like-for-like offers with dispatch evidence. */
export function previousOffer(current: Quote, quotes: readonly Quote[]) {
  const previous = quotes.find(item => item.quoteId === current.quoteId && item.revision === current.revision - 1);
  if (!previous || previous.projectId !== current.projectId || previous.sellerCompanyId !== current.sellerCompanyId ||
      !current.buyerId || previous.buyerId !== current.buyerId || previous.conversationId !== current.conversationId ||
      !current.recipientBindingHash || previous.recipientBindingHash !== current.recipientBindingHash ||
      !previous.termsComplete || !current.termsComplete || !current.currency || current.currency !== previous.currency ||
      previous.status === 'revoked' || !!previous.revokedAt ||
      previous.incoterm !== current.incoterm || previous.namedPlace !== current.namedPlace ||
      previous.paymentTerms !== current.paymentTerms ||
      previous.leadTimeTerms?.unit !== current.leadTimeTerms?.unit ||
      previous.leadTimeTerms?.value !== current.leadTimeTerms?.value ||
      previous.leadTimeTerms?.startEvent !== current.leadTimeTerms?.startEvent ||
      !previous.dispatches.some(d => d.state === 'device_submitted' || d.state === 'external_recorded') ||
      !current.modelOrOfferingRefs.length || previous.modelOrOfferingRefs.length !== current.modelOrOfferingRefs.length ||
      !current.modelOrOfferingRefs.every((item, i) => item === previous.modelOrOfferingRefs[i]) ||
      current.priceTerms?.basis !== previous.priceTerms?.basis ||
      current.priceTerms?.note !== previous.priceTerms?.note) return null;
  const quantity = current.quantityTerms;
  const priorQty = previous.quantityTerms;
  if (!quantity || !priorQty || quantity.unit !== priorQty.unit || quantity.note !== priorQty.note ||
      micros(quantity.min) === null || micros(quantity.min) !== micros(priorQty.min) ||
      (quantity.max || priorQty.max ? micros(quantity.max) === null || micros(quantity.max) !== micros(priorQty.max) : false)) return null;
  const before = micros(previous.priceTerms?.totalPrice);
  const after = micros(current.priceTerms?.totalPrice);
  if (before === null || before <= 0n || after === null || after >= before) return { previous };
  const reduced = before - after;
  const percent = (reduced * 10_000n + before / 2n) / before;
  return {
    previous,
    reduced: fromMicros(reduced),
    percentage: percent === 0n ? '<0.01' : (Number(percent) / 100).toFixed(2),
  };
}

export function latestDispatch(quote: Quote) {
  return quote.dispatches.reduce<Quote['dispatches'][number] | undefined>((latest, dispatch) =>
    !latest || Date.parse(dispatch.createdAt) > Date.parse(latest.createdAt) ? dispatch : latest, undefined);
}

export function dispatchLabelKey(quote: Quote) {
  const latest = latestDispatch(quote);
  if (!latest) return 'purchases.desk.noDispatch';
  if (latest.customerConfirmedAt) return 'purchases.quotes.badges.customerConfirmed';
  return 'purchases.quotes.dispatchStates.' + latest.state;
}

/** A buyer label, lead or last message alone must not connect unrelated inquiries. */
export function siblingInquiries(project: PurchaseProjectView, visible: readonly PurchaseProjectView[]) {
  return project.buyerId ? visible.filter(item => item.id !== project.id && item.buyerId === project.buyerId &&
    item.sellerCompanyId === project.sellerCompanyId) : [];
}

export function linkedSources(project: PurchaseProjectView, available: Map<string, PurchaseSourceView>) {
  return project.sourceIds.flatMap(id => {
    const source = available.get(id);
    return source && source.projectIds.includes(project.id) && source.sellerCompanyId === project.sellerCompanyId
      ? [source] : [];
  });
}

export function verifiedMessage(
  source: PurchaseSourceView,
  data: { verified: boolean; conversationId?: string; message?: Record<string, unknown> },
) {
  if (source.origin !== 'chat' || source.kind !== 'whatsapp' || !source.threadId ||
      !data.verified || data.conversationId !== source.threadId || !source.externalId ||
      !data.message || data.message.direction !== 'incoming' || data.message.id !== source.externalId) return null;
  return data.message;
}
