import type { LeadListItem } from '@/api/domains/customers';
import { buyerEligible, sanctionsHeld } from '@/domains/customers/lead-eligibility';
import type { ContactFilter, CustomerTab } from '@/domains/customers/customer-navigation';

const restrictedStatuses = ['suppressed', 'sanctions_hold', 'rejected', 'excluded'];
const pausedStatuses = ['paused', 'snoozed', 'archived'];
const activeStatuses = ['accepted', 'verified', 'qualified', 'active', 'contacted', 'converted'];

function customerStatus(lead: LeadListItem): string {
  const status = lead.status?.trim().toLowerCase() || 'pending';
  const queue = lead.queue?.trim().toLowerCase();
  if (lead.sanctionsHold || sanctionsHeld(lead.sanctions?.status) || queue === 'sanctions_hold') return 'sanctions_hold';
  if ([lead.fitReasons, lead.fit].some(fit => fit?.buyerVerification?.status?.toLowerCase() === 'excluded')) return 'excluded';
  const restricted = restrictedStatuses.find(key => status === key || queue === key);
  if (restricted) return restricted;
  if (!buyerEligible(lead)) return 'pending';
  const paused = pausedStatuses.find(key => status === key || queue === key);
  if (paused) return paused;
  if (activeStatuses.includes(status)) return status;
  if (queue === 'recommended') return 'recommended';
  return status;
}

function values(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.flatMap(v => typeof v === 'string' && v.trim() ? [v.trim()] : []) : [];
}

function count(raw: unknown) {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
}

// Current leads use a fraction, while older records already use a percentage.
function displayLeadScore(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(Math.min(100, value <= 1 ? value * 100 : value));
}

// List summaries are display facts only. Never pass these values to outreach actions.
export function normalizeLead(lead: LeadListItem, admin: boolean, unknownName: string) {
  const status = customerStatus(lead);
  const restricted = restrictedStatuses.includes(status);
  const paused = restricted || pausedStatuses.includes(status);
  const summary = lead.channelSummary;
  const socials = Array.isArray(summary?.socials) ? summary.socials : [];
  const channels = {
    email: values(summary?.emails),
    phone: values(summary?.phones),
    form: values(summary?.forms),
    linkedin: values(socials.filter(item => typeof item?.platform === 'string' &&
      item.platform.trim().toLowerCase() === 'linkedin').map(item => item.url)),
  };
  const named = admin && lead.hasNamedContactEmail === true;
  const written = lead.hasCompanyWrittenChannel ?? !!(channels.email.length || channels.form.length);
  const following = activeStatuses.includes(status);
  return {
    leadId: lead.id,
    companyId: lead.canonicalCompanyId ?? lead.canonical_company_id ??
      lead.company?.canonicalCompanyId ?? lead.company?.canonical_company_id ?? null,
    companyName: lead.company?.name?.trim() || unknownName,
    domain: lead.company?.domain?.trim() || null,
    country: lead.company?.country?.trim().toUpperCase() || null,
    updatedAt: lead.updatedAt ?? lead.createdAt ?? null,
    score: displayLeadScore(lead.totalScore),
    status, restricted, paused, following, channels, named, written,
    people: count(summary?.decisionMakerCount),
    hasChannel: written || Object.values(channels).some(items => items.length) || socials.some(s => !!s?.url),
  };
}
export type CustomerTableRow = ReturnType<typeof normalizeLead>;

export function matchesTab(row: CustomerTableRow, tab: CustomerTab) {
  if (tab === 'all') return true;
  if (tab === 'paused') return row.paused;
  if (tab === 'high_match') return !row.restricted && row.score !== null && row.score >= 85;
  if (row.paused) return false;
  return tab === 'active' ? row.following : !row.following;
}

export function matchesChannel(row: CustomerTableRow, filter: ContactFilter) {
  if (row.restricted) return false;
  if (filter === 'verified' || filter === 'named') return row.named;
  if (filter === 'company') return row.written;
  if (filter === 'missing') return !row.named && !row.hasChannel;
  return row.channels[filter].length > 0;
}
