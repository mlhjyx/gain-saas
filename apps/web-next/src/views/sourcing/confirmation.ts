import type { ConfirmationPreview, ConfirmationReceipt, ConfirmScopeInput } from '@/api/domains/sourcing';
import { projectConfirmationProductRequirements } from '../../../../../packages/shared/src/product-requirements';
import {
  projectVerticalPackSnapshot,
  sameVerticalPackSnapshot,
  type VerticalPackSnapshot,
} from '../../../../../packages/shared/src/vertical-pack';

function labels(value: unknown) {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string' && !!entry.trim());
}

export function estimate(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Never infer the approved scope from the editable profile, a recent run or the task name.
export function checkedPreview(
  value: ConfirmationPreview | undefined, planId: string, seller: string | null,
  planSnapshot: VerticalPackSnapshot | null | undefined,
) {
  const summary = value?.summary;
  if (!value || !summary || !seller || summary.sellerCompanyId !== seller || value.planId !== planId ||
      !planId || typeof value.seenScopeDigest !== 'string' || !value.seenScopeDigest.trim() ||
      !Number.isSafeInteger(value.planVersion) ||
      !labels(summary.confirmedProducts) || !labels(summary.markets) || !labels(summary.sources) ||
      (summary.buyerRoleLimit !== null && !labels(summary.buyerRoleLimit)) ||
      ![summary.queryCount, summary.ruleCount, summary.exclusionCount].every(count => estimate(count) !== null)) return null;
  const requirements = summary.productRequirements === undefined ? [] :
    projectConfirmationProductRequirements(summary.productRequirements);
  if (!requirements) return null;
  let verticalPackSnapshot: VerticalPackSnapshot | null = null;
  if (summary.verticalPackSnapshot !== undefined && summary.verticalPackSnapshot !== null) {
    const projected = projectVerticalPackSnapshot(summary.verticalPackSnapshot);
    if (!projected) return null;
    verticalPackSnapshot = projected;
  }
  if (!sameVerticalPackSnapshot(planSnapshot, verticalPackSnapshot)) return null;
  const current = value.currentConfirmation;
  if (current?.state === 'VALID' && current.confirmationId &&
      !sameVerticalPackSnapshot(current.summary?.verticalPackSnapshot, verticalPackSnapshot)) return null;
  return { ...value, requirements, verticalPackSnapshot };
}

export function receiptMatches(receipt: ConfirmationReceipt, preview: ConfirmationPreview, attemptId: string) {
  return !!receipt?.confirmationId && receipt.planId === preview.planId &&
    receipt.expectedVersion === preview.planVersion && receipt.seenScopeDigest === preview.seenScopeDigest &&
    receipt.confirmationAttemptId === attemptId && receipt.summary?.sellerCompanyId === preview.summary.sellerCompanyId &&
    sameVerticalPackSnapshot(receipt.summary.verticalPackSnapshot, preview.summary.verticalPackSnapshot);
}

type ConfirmationStep = { confirmationId: string } | { action: ConfirmScopeInput['action'] };

export function confirmationStep(preview: ConfirmationPreview | null): ConfirmationStep | null {
  if (preview?.canConfirm !== true || preview.canExecute !== true) return null;
  if (preview.status === 'DRAFT') return { action: 'confirm' };
  if (preview.status !== 'READY' && preview.status !== 'EXECUTED') return null;
  const current = preview.currentConfirmation;
  return current?.state === 'VALID' && current.confirmationId
    ? { confirmationId: current.confirmationId }
    : { action: 'reconfirm' };
}
