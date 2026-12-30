import type { LeadListItem } from '@/api/domains/customers';
import { buyerEligible, sanctionsHeld } from '@/domains/customers/lead-eligibility';
import { isSuppressed } from '../customers/compliance-gates';

export function restriction(lead?: Omit<LeadListItem, 'id'> | null) {
  if (!lead) return;
  const states = [lead.status, lead.queue].map(value => value?.trim().toLowerCase());
  if (lead.sanctionsHold || sanctionsHeld(lead.sanctions?.status) || states.includes('sanctions_hold')) return 'sanctions';
  if (states.includes('suppressed') || states.includes('do_not_contact')) return 'suppressed';
  const verdict = lead.fit?.verdict ?? lead.fitVerdict;
  if (states.includes('excluded') || states.includes('rejected') || verdict === 'mismatch' ||
      [lead.fit, lead.fitReasons].some(fit => fit?.buyerVerification?.status === 'excluded')) return 'excluded';
  // needs_review is a scoring queue, not the buyer verification verdict.
  if (verdict === 'weak' || !buyerEligible(lead)) return 'pending';
}

export function channelVisible(row: Record<string, unknown> | null | undefined) {
  if (!row || isSuppressed(row.suppression) || row.suppressed === true ||
      row.consentStatus === 'OPT_OUT' || row.consent_status === 'OPT_OUT') return false;
  const status = String(row.status ?? '').trim().toUpperCase();
  return !['BLOCKED', 'INVALID', 'SUPPRESSED', 'UNSUBSCRIBED', 'OPT_OUT'].includes(status) &&
    String(row.outreach_mode ?? row.outreachMode ?? '').toUpperCase() !== 'BLOCKED' &&
    String(row.email_type ?? row.emailType ?? '').trim().toLowerCase() !== 'personal';
}

export function matchesLeadPackage(pkg: Record<string, unknown> | undefined, lead?: LeadListItem | null) {
  if (!lead?.id || pkg?.lead_id !== lead.id || typeof pkg.status !== 'string' || !pkg.status.trim()) return false;
  const company = pkg.company as Record<string, unknown> | undefined;
  const companyId = company?.canonical_company_id ?? company?.canonicalCompanyId;
  const expected = lead.canonicalCompanyId || lead.canonical_company_id ||
    lead.company?.canonicalCompanyId || lead.company?.canonical_company_id;
  return typeof companyId === 'string' && !!companyId && (!expected || companyId === expected);
}
