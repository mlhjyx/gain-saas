import { isCustomerStatus } from '@/api/domains/sourcing';
import { isStoredDiscoveryDeliveryTarget } from '../../../../../packages/shared/src/discovery-delivery';
import { restriction } from './lead-visibility';
import type { DiscoveryRunResultView, RunCandidate, RunScore } from '@/api/domains/sourcing';
import type { LeadListItem } from '@/api/domains/customers';
import type { PagedEnvelope } from '@/api/http';

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function deliverySummary(stats?: Record<string, unknown>) {
  const target = stats?.deliveryTarget;
  const lock = stats?.streamingDelivery as Record<string, unknown> | undefined;
  const qualification = stats?.streamingQualification as Record<string, unknown> | undefined;
  const bound = lock?.version === 'streaming-delivery/v1' && lock.deliveryTarget === target &&
    isStoredDiscoveryDeliveryTarget(target) &&
    typeof lock.lockedAt === 'string' && Number.isFinite(Date.parse(lock.lockedAt));
  const locked = bound ? count(lock.lockedCount) : null;
  const prior = bound ? count(lock.resumedCount) : null;
  const resumed = locked !== null && prior !== null && prior <= locked ? prior : null;
  return {
    locked, resumed,
    // New to the locked delivery relative to its predecessor, never "new to the CRM".
    added: locked !== null && resumed !== null ? locked - resumed : null,
    pending: qualification?.version === 'streaming-qualification/v1' ? count(qualification.pending) : null,
    restricted: bound && lock.contactRestricted === true,
  };
}

export function verifyResult(result: DiscoveryRunResultView, runId: string, icpId: string) {
  const candidates = result?.candidates;
  const local = result?.scoring?.thisRun;
  const latest = result?.scoring?.latest;
  if (result?.runId !== runId || result.icpId !== icpId || typeof result.status !== 'string' ||
    count(candidates?.total) === null || !Array.isArray(candidates.items) ||
    candidates.items.length > candidates.total || !Array.isArray(local?.items) || !Array.isArray(latest?.items) ||
    ![...candidates.items, ...local.items, ...latest.items].every(item => typeof item?.companyId === 'string' && item.companyId)) {
    throw new Error('Incomplete or unrelated discovery result');
  }
  return result;
}

// Result view and jobs are ordered by createdAt + id. The result view has no cursor,
// so a complete read must start at the first jobs page and check for drift.
export async function loadAllCandidates(
  page: (cursor?: string) => Promise<PagedEnvelope<RunCandidate>>,
  first: DiscoveryRunResultView['candidates'],
) {
  const rows: RunCandidate[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const { data, page: info } = await page(cursor);
    if (!data.length || data.some(item => !item?.companyId) || rows.length + data.length > first.total) {
      throw new Error('Incomplete discovery jobs');
    }
    rows.push(...data);
    if (!info?.hasMore) break;
    if (!info.nextCursor || seen.has(info.nextCursor)) throw new Error('Invalid discovery cursor');
    seen.add(info.nextCursor);
    cursor = info.nextCursor;
  } while (cursor);
  if (rows.length !== first.total || first.items.some((item, i) => rows[i]?.companyId !== item.companyId)) {
    throw new Error('Discovery candidates changed');
  }
  return rows;
}

export const buckets = ['all', 'match', 'pending', 'duplicate', 'excluded', 'other'] as const;
export type Bucket = typeof buckets[number];

function outcome(row: RunCandidate, score: RunScore | undefined, streaming: boolean): Bucket {
  if (row.lastErrorCode === 'L1_DUPLICATE_BUYER') return 'duplicate';
  if (row.lastErrorCode) return 'other';
  if (row.verdictDeep === 'mismatch') return 'excluded';
  // Mirrors getRun's streamingQualification.pending. A quick match alone is provisional.
  if (streaming && (row.verdictDeep === 'weak' || (!row.verdictDeep && row.verdictQuick))) return 'pending';
  if (score?.queue === 'rejected' || score?.fitVerdict === 'mismatch') return 'excluded';
  if (row.verdictDeep === 'match' || score?.fitVerdict === 'match') return 'match';
  return 'other';
}

export function resultRows(result: DiscoveryRunResultView, candidates: RunCandidate[], streaming: boolean) {
  const { thisRun, latest } = result.scoring;
  const scores = new Map(thisRun.available && thisRun.label === 'this_run'
    ? thisRun.items.map(item => [item.companyId, item]) : []);
  const current = new Map(latest.label === 'latest_not_necessarily_this_run'
    ? latest.items.map(item => [item.companyId, item]) : []);
  return candidates.map(candidate => {
    const { companyId, name, country, domain } = candidate;
    const score = scores.get(companyId);
    const now = current.get(companyId);
    const bucket = outcome(candidate, score, streaming);
    // Never use the snapshot as eligibility evidence. The drawer also checks the live package.
    const lead: LeadListItem | null = now?.leadId && (bucket !== 'duplicate' || isCustomerStatus(now.status)) ? {
      id: now.leadId, icpId: result.icpId, canonicalCompanyId: companyId, company: { name, country, domain },
      status: now.status, queue: now.queue, fitVerdict: now.fitVerdict, totalScore: now.totalScore,
    } : null;
    const saved = isCustomerStatus(now?.status);
    const limited = restriction(lead) ?? (bucket === 'pending' || bucket === 'excluded' ? bucket : undefined);
    return { candidate, score, now, bucket, lead, saved, limited };
  });
}

export type ResultRow = ReturnType<typeof resultRows>[number];

export function scoreValue(score?: RunScore) {
  const value = score?.totalScore;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value <= 1 ? value * 100 : Math.min(value, 100));
}
