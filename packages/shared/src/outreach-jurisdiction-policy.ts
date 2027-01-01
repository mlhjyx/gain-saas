// JURIS-01 · GainOS V4.2.1 volumes 14 and 21. Conservative product defaults for
// marketing email only. This is not a classification of every lawful reply.
// Canonical in backend/apps/api/src/compliance. Sync verbatim to gain-saas/packages/shared/src.
export const OUTREACH_JURISDICTION_VERSION = 'outreach-jurisdiction/v2';
const consentMarkets = new Set(['PL', 'CZ', 'DK', 'IT', 'ES', 'CH', 'CA', 'CN']);

export function requiresVerifiedMarketingConsent(countryCode: unknown): boolean {
  return typeof countryCode === 'string' && consentMarkets.has(countryCode.trim().toUpperCase());
}
