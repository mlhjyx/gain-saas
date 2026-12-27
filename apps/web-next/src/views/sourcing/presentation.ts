import { buyerRevision, type LeadEvidence } from '@/domains/customers/lead-eligibility';
import { formatCountryLabel } from '@/utils/country';

// Keep the exact revision for acceptBody. Only numeric versions are useful to a salesperson.
export function revisionLabel(lead: LeadEvidence, t: (key: string, params?: { version: string }) => string) {
  const revision = buyerRevision(lead)?.trim();
  if (!revision) return '';
  const version = /^(?:(?:buyer[-_ ])?rev(?:ision)?[-_ ]?|v)?(\d+)$/i.exec(revision)?.[1];
  return version ? t('sourcing.leads.revision', { version }) : t('sourcing.leads.revisionRecorded');
}

export function marketLabel(value: string, locale: string) {
  return /^[A-Za-z]{2}$/.test(value.trim()) ? formatCountryLabel(value, locale) : value;
}

export function stoppedStateKey(state: string) {
  switch (state.toUpperCase()) {
    case 'REJECTED': return 'sourcing.runDialog.rejected';
    case 'ABANDONED': return 'sourcing.runDialog.abandoned';
    case 'LATE_ACCEPTED': return 'sourcing.runDialog.lateAccepted';
    case 'FAILED': return 'sourcing.tasks.runStatusFailed';
    case 'CANCELLED': return 'sourcing.tasks.runStatusCancelled';
    default: return 'sourcing.tasks.statusUnknown';
  }
}
