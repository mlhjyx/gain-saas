export interface BuyerFit {
  buyerRunId?: string;
  buyerVerification?: { status?: string } | null;
  buyerRevision?: string;
  buyerContactEligible?: boolean;
  verdict?: string | null;
}

export interface LeadEvidence {
  status?: string;
  queue?: string;
  sanctions?: { status?: string } | null;
  sanctionsHold?: boolean;
  buyerRevision?: string;
  fitReasons?: BuyerFit | null;
  fit?: BuyerFit | null;
}

const blocked = new Set(['pending', 'excluded', 'rejected', 'suppressed', 'sanctions_hold']);
export function sanctionsHeld(status?: string | null) {
  return ['potential_match', 'confirmed_true_hit', 'hold', 'sanctions_hold', 'review_required',
    'potential_hit', 'blocked', 'hit'].includes(status?.trim().toLowerCase() ?? '');
}

export function buyerRevision(lead: LeadEvidence) {
  return lead.fit?.buyerRevision ?? lead.fitReasons?.buyerRevision ?? lead.buyerRevision;
}

export function buyerEligible(lead?: LeadEvidence | null): boolean {
  if (!lead?.status?.trim() || blocked.has(lead.status.trim().toLowerCase()) ||
      blocked.has(lead.queue?.trim().toLowerCase() ?? '') || lead.sanctionsHold ||
      sanctionsHeld(lead.sanctions?.status)) return false;
  const revision = buyerRevision(lead);
  const evidence = [lead.fitReasons, lead.fit].filter((fit): fit is BuyerFit => !!fit &&
    ['buyerRunId', 'buyerVerification', 'buyerContactEligible', 'buyerRevision'].some(key => Object.hasOwn(fit, key)));
  // Legacy packages have none of the streaming fields.
  if (!evidence.length) return !Object.hasOwn(lead, 'buyerRevision');
  return typeof revision === 'string' && !!revision.trim() &&
    (!lead.buyerRevision || lead.buyerRevision === revision) &&
    evidence.every(fit => fit.buyerVerification?.status === 'verified' &&
      fit.buyerContactEligible !== false && (!fit.buyerRevision || fit.buyerRevision === revision));
}

export function canAcceptLead(lead?: LeadEvidence | null): boolean {
  return buyerEligible(lead) && lead?.status?.trim().toLowerCase() !== 'accepted';
}

export function acceptBody(lead: LeadEvidence) {
  const revision = buyerRevision(lead);
  return revision ? { buyerRevision: revision } : {};
}
