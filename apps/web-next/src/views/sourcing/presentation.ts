import { buyerRevision, type LeadEvidence } from '@/domains/customers/lead-eligibility';
import { formatCountryLabel } from '@/utils/country';

export function normalizeScore(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw <= 1 && raw >= 0) return Math.round(raw * 100);
  return Math.round(Math.min(100, Math.max(0, raw)));
}

export function runReference(id?: string | null) {
  return id ? '#' + id.slice(-6) : '—';
}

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

export function runInProgress(status?: string) {
  return ['PENDING', 'QUEUED', 'RUNNING', 'QUICK', 'DEEP', 'FINALIZING'].includes(status?.toUpperCase() ?? '');
}

export function runPhaseKey(status?: string) {
  switch (status?.toUpperCase()) {
    case 'QUICK': return 'sourcing.tasks.quick';
    case 'DEEP': return 'sourcing.tasks.deep';
    case 'FINALIZING': return 'sourcing.tasks.finalizing';
    case 'QUEUED':
    case 'PENDING': return 'sourcing.tasks.queued';
    default: return 'sourcing.tasks.runStatusRunning';
  }
}

export function enriching(progress?: Record<string, unknown>) {
  const stages = progress?.stages as { l2TopKEnrich?: { status?: string } } | undefined;
  return progress?.pipelineMode === 'streaming' && !['FAILED', 'CANCELLED'].includes(String(progress.runStatus)) &&
    ['running', 'in_progress', 'active'].includes(stages?.l2TopKEnrich?.status ?? '');
}
