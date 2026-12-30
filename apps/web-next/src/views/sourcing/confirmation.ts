import type { ConfirmationPreview, ConfirmationReceipt } from '@/api/domains/sourcing';
import { projectConfirmationProductRequirements } from '../../../../../packages/shared/src/product-requirements';

function labels(value: unknown) {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string' && !!entry.trim());
}

export function estimate(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Never infer the approved scope from the editable profile, a recent run or the task name.
export function checkedPreview(value: ConfirmationPreview | undefined, planId: string, seller: string | null) {
  const summary = value?.summary;
  if (!value || !summary || !seller || summary.sellerCompanyId !== seller || value.planId !== planId ||
      !planId || typeof value.seenScopeDigest !== 'string' || !value.seenScopeDigest.trim() ||
      !Number.isSafeInteger(value.planVersion) ||
      !labels(summary.confirmedProducts) || !labels(summary.markets) || !labels(summary.sources) ||
      (summary.buyerRoleLimit !== null && !labels(summary.buyerRoleLimit)) ||
      ![summary.queryCount, summary.ruleCount, summary.exclusionCount].every(count => estimate(count) !== null)) return null;
  const requirements = summary.productRequirements === undefined ? [] :
    projectConfirmationProductRequirements(summary.productRequirements);
  return requirements ? { ...value, requirements } : null;
}

export function receiptMatches(receipt: ConfirmationReceipt, preview: ConfirmationPreview, attemptId: string) {
  return !!receipt?.confirmationId && receipt.planId === preview.planId &&
    receipt.expectedVersion === preview.planVersion && receipt.seenScopeDigest === preview.seenScopeDigest &&
    receipt.confirmationAttemptId === attemptId && receipt.summary?.sellerCompanyId === preview.summary.sellerCompanyId;
}
