import { isStreamingL2InProgress, type StreamingProgressDto } from './acquisition-streaming.js';

/** Optional company-only fields on LeadQualified v2 and LeadQualifiedContactsRefreshed v1. */
export type QualifiedChannel = {
  channel: 'email' | 'form' | 'phone' | 'whatsapp' | 'supplier_portal';
  value: string;
  status: 'UNVERIFIED' | 'VALID' | 'RISKY';
  source_url: string | null;
}
export type QualifiedSocial = {
  platform: 'linkedin' | 'facebook' | 'instagram' | 'x' | 'youtube' | 'whatsapp';
  url: string;
  source: 'contact_point' | 'structured_org';
}
export interface QualifiedDelivery {
  company_channels?: QualifiedChannel[];
  social_profiles?: QualifiedSocial[];
}

/** SaaS-only projection status attached by BFF on GET /api/leads/:leadId/package (no engine contract change). */
export interface QualifiedProjectionState {
  /** Whether LeadQualified has been applied to SaaS qualified_lead. */
  applied: boolean;
  /** ICP ID recorded on the qualified_lead projection. */
  icpId: string | null;
  /** Engine occurred_at of LeadQualified (fallback: qualified_lead.created_at). */
  qualifiedAt: string | null;
  /** Applied contact_refresh_revision in qualified_lead.snapshot, or null if not refreshed yet. */
  contactRefreshRevision: number | null;
  /** Engine occurred_at of the latest applied LeadQualifiedContactsRefreshed event, or null. */
  lastRefreshAt: string | null;
  /** Count of contact_refs currently applied in qualified_lead.snapshot. */
  contactRefCount: number;
  /** Whether a PENDING LeadQualified / LeadQualifiedContactsRefreshed event exists in event_inbox. */
  refreshPending: boolean;
  /** Most recent discovery run linked to this ICP in SaaS, if any. */
  latestRunId: string | null;
  /** Creation timestamp of the most recent discovery run link in SaaS, if any. */
  latestRunStartedAt: string | null;
}

const ACCEPTED_LEAD_STATUSES = new Set(['QUALIFIED', 'CONTACTED', 'CONVERTED']);
const TERMINAL_RUN_STATUSES = new Set(['DONE', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED']);
const ACTIVE_ENRICHMENT_STATUSES = new Set(['PREPARED', 'RUNNING', 'APPLY_PENDING']);
export const POST_L2_REFRESH_GRACE_MS = 180_000;
export const INITIAL_PROJECTION_GRACE_MS = 300_000;
export const UNSCREENED_PROJECTION_GRACE_MS = 150_000;

function parseIsoMs(value?: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isEnrichmentResultActive(status?: string | null): boolean {
  return ACTIVE_ENRICHMENT_STATUSES.has(String(status ?? '').trim().toUpperCase());
}

export function isQualifiedRefreshAppliedForLatestRun(
  projection?: QualifiedProjectionState | null,
): boolean {
  if (!projection?.applied || projection.contactRefreshRevision === null) return false;
  const lastRefreshMs = parseIsoMs(projection.lastRefreshAt);
  if (lastRefreshMs === null) return false;
  const latestRunStartedMs = parseIsoMs(projection.latestRunStartedAt);
  return latestRunStartedMs === null || lastRefreshMs >= latestRunStartedMs;
}

export function shouldPollQualifiedLead(input: {
  leadStatus?: string | null;
  contactRestricted?: boolean;
  hasActiveCompanyEnrichment?: boolean;
  projection?: QualifiedProjectionState | null;
  runStreaming?: StreamingProgressDto | null;
  screenedAt?: string | null;
  acceptedAtMs?: number | null;
  openedAtMs?: number;
  nowMs?: number;
}): boolean {
  if (input.contactRestricted) return false;
  if (input.hasActiveCompanyEnrichment) return true;
  if (!ACCEPTED_LEAD_STATUSES.has(String(input.leadStatus ?? '').trim().toUpperCase())) {
    return false;
  }

  const nowMs = input.nowMs ?? Date.now();
  const projection = input.projection ?? null;
  const screenedAtMs = parseIsoMs(input.screenedAt);

  if (projection?.refreshPending) return true;

  if (projection && !projection.applied) {
    if (screenedAtMs !== null) return nowMs - screenedAtMs < INITIAL_PROJECTION_GRACE_MS;
    if (input.acceptedAtMs != null) return nowMs - input.acceptedAtMs < INITIAL_PROJECTION_GRACE_MS;
    const openedAtMs = input.openedAtMs ?? nowMs;
    return nowMs - openedAtMs < UNSCREENED_PROJECTION_GRACE_MS;
  }

  if (isQualifiedRefreshAppliedForLatestRun(projection)) {
    return false;
  }

  const sp = input.runStreaming ?? null;
  if (!sp) return false;

  const runStatusUpper = String(sp.runStatus ?? '').trim().toUpperCase();
  if ((runStatusUpper && !TERMINAL_RUN_STATUSES.has(runStatusUpper)) || isStreamingL2InProgress(sp)) {
    return true;
  }

  const l2Status = String(sp.stages?.l2TopKEnrich?.status ?? '').trim().toLowerCase();
  const l2CompletedAtMs = parseIsoMs(sp.stages?.l2TopKEnrich?.completedAt);
  if (l2Status === 'done' && l2CompletedAtMs !== null) {
    const qualifiedMs = parseIsoMs(projection?.qualifiedAt) ?? input.acceptedAtMs ?? screenedAtMs;
    if (
      qualifiedMs !== null &&
      qualifiedMs < l2CompletedAtMs &&
      nowMs - l2CompletedAtMs < POST_L2_REFRESH_GRACE_MS
    ) {
      return true;
    }
  }

  return false;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const https = (v: unknown): v is string => {
  if (typeof v !== 'string' || !v.startsWith('https://') || v.length > 2048) return false;
  try { const u = new URL(v); return !u.username && !u.password && !u.search && !u.hash && !u.port; } catch { return false; }
};
// C1 links may be hosted by a procurement provider. Authority is established
// by the producer's verified source, never by guessing from the destination.
export function isSupplierPortalUrl(value: unknown): value is string {
  if (!https(value) || /[\s\\?#]/u.test(value)) return false;
  const { hostname } = new URL(value);
  return hostname.includes('.') && !hostname.endsWith('.localhost') && !/^\d+(?:\.\d+){3}$/u.test(hostname);
}

export function isLiveSupplierPortal(row: Record<string, unknown>): boolean {
  return row.channel === 'supplier_portal' && row.subject_verified === true &&
    isSupplierPortalUrl(row.value) && isSupplierPortalUrl(row.source_url ?? row.sourceUrl) &&
    ['VALID', 'RISKY', 'UNVERIFIED'].includes(String(row.status)) &&
    row.review !== 'PENDING' && row.review_reason !== 'IMAGE_OCR' &&
    (row.source !== 'image_ocr' || row.status === 'VALID') &&
    (row.outreach_mode ?? row.outreachMode) !== 'BLOCKED' &&
    !(object(row.suppression) && row.suppression.suppressed === true);
}

function channel(v: unknown): boolean {
  if (!object(v) || Object.keys(v).length !== 4 || typeof v.value !== 'string' ||
      typeof v.status !== 'string' || !['VALID','RISKY','UNVERIFIED'].includes(v.status) || !(v.source_url === null || https(v.source_url))) return false;
  switch (v.channel) {
    case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(v.value);
    case 'phone': return /^\+[1-9]\d{6,14}$/u.test(v.value);
    case 'form': return https(v.value);
    case 'supplier_portal': return isSupplierPortalUrl(v.value) && isSupplierPortalUrl(v.source_url);
    case 'whatsapp': return /^https:\/\/wa\.me\/[1-9]\d{6,14}$/u.test(v.value);
    default: return false;
  }
}
function social(v: unknown): boolean {
  if (!object(v) || Object.keys(v).length !== 3 || !https(v.url) ||
      (v.source !== 'structured_org' && v.source !== 'contact_point')) return false;
  const url = new URL(v.url);
  const host = url.hostname.replace(/^www\./u, '');
  switch (v.platform) {
    case 'linkedin': return /^(?:[a-z]{2}\.)?linkedin\.com$/u.test(host) && /^\/company\/[\w%-]+\/?$/iu.test(url.pathname);
    case 'whatsapp': return /^https:\/\/wa\.me\/[1-9]\d{6,14}$/u.test(v.url);
    case 'facebook': return ['facebook.com', 'fb.com'].includes(host) && /^\/[\w.-]+\/?$/u.test(url.pathname);
    case 'instagram': return host === 'instagram.com' && /^\/[\w.]+\/?$/u.test(url.pathname);
    case 'x': return ['twitter.com', 'x.com'].includes(host) && /^\/\w{1,15}\/?$/u.test(url.pathname);
    case 'youtube': return host === 'youtube.com' && /^\/(?:@[\w.-]+|(?:channel|c|user)\/[\w.-]+)\/?$/iu.test(url.pathname);
    default: return false;
  }
}
export function validQualifiedDelivery(v: Record<string, unknown>): v is Record<string, unknown> & QualifiedDelivery {
  return (v.company_channels === undefined || (Array.isArray(v.company_channels) && v.company_channels.every(channel))) &&
    (v.social_profiles === undefined || (Array.isArray(v.social_profiles) && v.social_profiles.every(social)));
}
