import type { Lead, LeadPackage } from '#/api/gainos';

type BuyerState = 'verified' | 'pending' | 'excluded' | 'historical';
const customers = new Set(['QUALIFIED', 'CONTACTED', 'CONVERTED']);

// Older engines returned the full proof. Current lists carry status and revision only.
// Check completeness here. Evidence validity, scope and current policy remain engine decisions.
function hasRunEvidence(proof: Record<string, unknown>): boolean {
  return proof.version === 'buyer-verification/v1' && typeof proof.primaryRole === 'string' && !!proof.primaryRole.trim()
    && typeof proof.url === 'string' && proof.url.startsWith('https://') && URL.canParse(proof.url)
    && typeof proof.observedAt === 'string' && Number.isFinite(Date.parse(proof.observedAt))
    && [proof.pageHash, proof.quoteHash].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash));
}

function state(status: string | undefined, verdict: unknown, reasons: unknown, revision?: string): BuyerState {
  if (customers.has(status ?? '')) return 'historical';
  const fields = reasons && typeof reasons === 'object' ? reasons as Record<string, unknown> : {};
  const proof = fields.buyerVerification as Record<string, unknown> | null;
  if (verdict === 'mismatch' || proof?.status === 'excluded') return 'excluded';
  if (verdict !== 'match') return 'pending';
  if (proof?.version === 'buyer-list/v1') {
    return proof.status === 'verified' && typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) &&
      typeof fields.buyerRunId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(fields.buyerRunId)
      ? 'verified' : 'pending';
  }
  if (Object.hasOwn(fields, 'buyerRunId')) {
    return proof?.status === 'verified' && hasRunEvidence(proof) ? 'verified' : 'pending';
  }
  return !Object.hasOwn(fields, 'buyerVerification') || proof?.status === 'verified' ? 'verified' : 'pending';
}

export function buyerState(lead: Lead): BuyerState {
  return state(lead.status, lead.fitVerdict, lead.fitReasons, lead.buyerRevision);
}

export function packageBuyerState(pkg: LeadPackage): BuyerState {
  return state(pkg.status, pkg.fit?.verdict, pkg.fit);
}

const gaps = ['source', 'product', 'relationship', 'role', 'support', 'market'] as const;
export type BuyerGap = (typeof gaps)[number];

// Guidance is display-only. Never pass arbitrary proof text or keys to the translator.
export function buyerGap(verification: BuyerState, fit: unknown): BuyerGap | undefined {
  if (verification !== 'pending' || !fit || typeof fit !== 'object' || Array.isArray(fit)) return;
  const proof = (fit as Record<string, unknown>).buyerVerification;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return;
  const { status, gap } = proof as Record<string, unknown>;
  if (status === 'pending') return gaps.find((key) => key === gap);
}

export function readOnlyCandidate(value: BuyerState): boolean {
  return value === 'pending' || value === 'excluded';
}

export function displayVerdict(value: BuyerState, verdict: string | null | undefined) {
  if (value === 'excluded') return 'mismatch';
  if (value === 'pending') return verdict === 'weak' ? 'weak' : null;
  return verdict;
}

export function canReviewLead(lead: Lead): boolean {
  return (lead.status === 'DISCOVERED' || lead.status === 'REVIEW') &&
    !['rejected', 'suppressed', 'sanctions_hold'].includes(lead.queue ?? '') && buyerState(lead) === 'verified';
}

// Older responses may still contain model commentary. It must not be
// rendered as a factual purchase statement in a list or a drawer.
export function listExplanation(lead?: Lead | null): unknown {
  const reasons = lead?.fitReasons;
  return reasons && typeof reasons === 'object' &&
    (Object.hasOwn(reasons, 'buyerRunId') || Object.hasOwn(reasons, 'buyerVerification')) ? [] : reasons;
}
