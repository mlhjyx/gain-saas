import {
  inspectIcpProductRequirements,
  isProductRequirementUuid,
  PRODUCT_REQUIREMENT_LIST_MAX,
} from '@gain-saas/shared';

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

const gaps = ['source', 'product', 'relationship', 'role', 'support', 'market', 'specification'] as const;
export type BuyerGap = (typeof gaps)[number];

// Package v1 keeps its original product reason. Newer list and detail
// responses can name the specification reason directly.
function pendingGap(proof: Record<string, unknown>): BuyerGap | undefined {
  if (proof.status !== 'pending') return;
  if (proof.gap === 'product' && proof.productGapKind === 'specification') return 'specification';
  return gaps.find((key) => key === proof.gap);
}

// Guidance is display-only. Never pass arbitrary proof text or keys to the translator.
export function buyerGap(verification: BuyerState, fit: unknown): BuyerGap | undefined {
  if (verification !== 'pending' || !fit || typeof fit !== 'object' || Array.isArray(fit)) return;
  const proof = (fit as Record<string, unknown>).buyerVerification;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return;
  return pendingGap(proof as Record<string, unknown>);
}

export interface BuyerSpecificationGap {
  offeringId: string;
  missing: number[];
}

export interface ResolvedSpecificationGapDetail {
  offeringId: string;
  offeringTail: string;
  productLabel: string | null;
  items: Array<{ index: number; text: string | null }>;
}

/**
 * Extract only validated condition indices for a pending specification gap.
 */
export function buyerSpecificationGap(
  verification: BuyerState,
  fit: unknown,
): BuyerSpecificationGap | undefined {
  if (verification !== 'pending' || !fit || typeof fit !== 'object' || Array.isArray(fit)) return;
  const proof = (fit as Record<string, unknown>).buyerVerification;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return;
  if (pendingGap(proof as Record<string, unknown>) !== 'specification') return;
  const { specificationGap } = proof as Record<string, unknown>;
  if (!specificationGap || typeof specificationGap !== 'object' || Array.isArray(specificationGap)) return;
  const { offeringId, missing } = specificationGap as Record<string, unknown>;
  if (!isProductRequirementUuid(offeringId) || !Array.isArray(missing) || missing.length === 0 || missing.length > PRODUCT_REQUIREMENT_LIST_MAX) {
    return;
  }
  const seen = new Set<number>();
  const normalized: number[] = [];
  for (const entry of missing) {
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 1 || entry > PRODUCT_REQUIREMENT_LIST_MAX) {
      return;
    }
    if (seen.has(entry)) return;
    seen.add(entry);
    normalized.push(entry);
  }
  return { offeringId, missing: normalized };
}

/**
 * Only return an ICP's `companyAttributes` when the lead explicitly carries a valid UUID `icpId`
 * strictly matching the supplied ICP's `id`. Never borrow a "current", history, or query-param ICP.
 */
export function boundIcpAttributesForLead(
  leadIcpId: unknown,
  icp: { id?: unknown; companyAttributes?: unknown } | null | undefined,
): unknown {
  if (
    typeof leadIcpId !== 'string' ||
    !isProductRequirementUuid(leadIcpId) ||
    !icp ||
    typeof icp.id !== 'string' ||
    !isProductRequirementUuid(icp.id) ||
    leadIcpId.toLowerCase() !== icp.id.toLowerCase()
  ) {
    return undefined;
  }
  return icp.companyAttributes;
}

/**
 * Resolve `specificationGap` against the seller's frozen `companyAttributes.product_scope` when available.
 * When ICP context is absent or does not match `offeringId`, falls back to the actionable offering tail ID
 * and 1-based condition numbers without ever rendering raw model text.
 */
export function resolveSpecificationGap(
  specGap: BuyerSpecificationGap,
  icpCompanyAttributes?: unknown,
): ResolvedSpecificationGapDetail {
  const offeringTail = specGap.offeringId.slice(-8);
  const inspected = inspectIcpProductRequirements(icpCompanyAttributes);
  if (inspected.state === 'valid') {
    const targetLower = specGap.offeringId.toLowerCase();
    const matched = inspected.items.find((item) => item.offeringId.toLowerCase() === targetLower);
    if (matched) {
      let productLabel: string | null = null;
      if (matched.productName) {
        const duplicate = inspected.items.filter(
          (item) => item.productName?.toLowerCase() === matched.productName?.toLowerCase(),
        ).length > 1;
        productLabel = duplicate ? `${matched.productName} · ${offeringTail}` : matched.productName;
      }
      return {
        offeringId: specGap.offeringId,
        offeringTail,
        productLabel,
        items: specGap.missing.map((index) => ({
          index,
          text: matched.mustHave[index - 1] ?? null,
        })),
      };
    }
  }
  return {
    offeringId: specGap.offeringId,
    offeringTail,
    productLabel: null,
    items: specGap.missing.map((index) => ({ index, text: null })),
  };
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
