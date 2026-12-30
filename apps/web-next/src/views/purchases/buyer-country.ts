import type { PurchaseProjectView, PurchaseQuoteVersionView } from '@/api/domains/purchases';

// Country is optional and may be absent on historical projects and quote versions.
export function buyerCountry(record: PurchaseProjectView | PurchaseQuoteVersionView) {
  const buyer = record as {
    buyerCountryCode?: unknown;
    buyerCountry?: unknown;
    countryCode?: unknown;
    country?: unknown;
  };
  return [buyer.buyerCountryCode, buyer.buyerCountry, buyer.countryCode, buyer.country]
    .find((value): value is string => typeof value === 'string' && /^[a-z]{2}$/i.test(value.trim()));
}
