import {
  canonicalRequirementKey,
  codePointLength,
  hasProductRequirementControlChars,
  inspectIcpProductRequirements,
  isProductRequirementUuid,
  PRODUCT_REQUIREMENT_LIST_MAX,
  PRODUCT_REQUIREMENT_MODEL_MAX,
  PRODUCT_REQUIREMENT_TEXT_MAX,
  validateGenerateIcpProductRequirements,
  type ProductRequirementInput,
  type ResolvedIcpProductRequirement,
} from '@gain-saas/shared';

export interface ProductRequirementDraft {
  targetCategory: string;
  representativeModel: string;
  acceptableAlternativesText: string;
  mustHaveText: string;
  verifyLaterText: string;
}

export type ProductRequirementFieldError =
  | 'targetCategoryRequired'
  | 'blank'
  | 'controlChars'
  | 'tooLong'
  | 'tooMany'
  | 'duplicate'
  | 'overlap'
  | 'unselectedOffering'
  | 'invalidOffering';

export interface ProductRequirementDraftErrors {
  offeringId?: ProductRequirementFieldError;
  targetCategory?: ProductRequirementFieldError;
  representativeModel?: ProductRequirementFieldError;
  acceptableAlternatives?: ProductRequirementFieldError;
  mustHave?: ProductRequirementFieldError;
  verifyLater?: ProductRequirementFieldError;
}

export interface MarketCarryOverRequirement {
  offeringId: string;
  productName?: string;
  draft: ProductRequirementDraft;
}

export interface MarketCarryOverInit {
  parseError: boolean;
  /** Drafts immediately active for carried-over selected offering IDs. */
  activeDrafts: Record<string, ProductRequirementDraft>;
  /** Full snapshot of all valid requirements from the source profile (keyed by original offeringId). */
  sourceRequirements: Record<string, MarketCarryOverRequirement>;
}

export interface MarketSwitchReconcileResult {
  /** Drafts for still-valid source offerings held while user re-selects after partial offering loss. */
  pendingCarryOver: Record<string, ProductRequirementDraft>;
  /** Source requirements whose offeringId is no longer selectable and therefore cannot be auto-carried. */
  droppedRequirements: Array<{ offeringId: string; productName?: string }>;
}

export function emptyProductRequirementDraft(): ProductRequirementDraft {
  return {
    targetCategory: '',
    representativeModel: '',
    acceptableAlternativesText: '',
    mustHaveText: '',
    verifyLaterText: '',
  };
}

export function hasProductRequirementDraftInput(draft: ProductRequirementDraft | undefined): boolean {
  if (!draft) return false;
  return (
    draft.targetCategory.length > 0 ||
    draft.representativeModel.length > 0 ||
    draft.acceptableAlternativesText.length > 0 ||
    draft.mustHaveText.length > 0 ||
    draft.verifyLaterText.length > 0
  );
}

/**
 * Format display labels for a list of products so offerings sharing the same name are disambiguated
 * by their offeringId suffix (matching the offering selector convention).
 */
export function formatDistinctProductLabels<T extends { offeringId: string; productName?: string }>(
  items: readonly T[],
  fallbackName: string,
): Array<T & { displayName: string }> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const base = (item.productName?.trim() || fallbackName).toLowerCase();
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return items.map((item) => {
    const base = item.productName?.trim() || fallbackName;
    const duplicate = (counts.get(base.toLowerCase()) ?? 0) > 1;
    return {
      ...item,
      displayName: duplicate ? `${base} · ${item.offeringId.slice(-8)}` : base,
    };
  });
}

function requirementToDraft(item: ResolvedIcpProductRequirement): ProductRequirementDraft {
  return {
    targetCategory: item.targetCategory,
    representativeModel: item.representativeModel ?? '',
    acceptableAlternativesText: item.acceptableAlternatives.join('\n'),
    mustHaveText: item.mustHave.join('\n'),
    verifyLaterText: item.verifyLater.join('\n'),
  };
}

/**
 * Keep only drafts belonging to currently selected offering UUIDs.
 * Unselected offerings and stale entries are dropped immediately so inputs can never cross products.
 */
export function pruneProductRequirementDrafts(
  drafts: Record<string, ProductRequirementDraft>,
  selectedOfferingIds: readonly string[],
): Record<string, ProductRequirementDraft> {
  const selected = new Set(selectedOfferingIds);
  const next: Record<string, ProductRequirementDraft> = {};
  for (const id of selectedOfferingIds) {
    if (selected.has(id) && Object.hasOwn(drafts, id)) {
      next[id] = { ...drafts[id]! };
    }
  }
  return next;
}

/**
 * Initialize market-switch product requirements from a source ICP.
 * Distinguishes legacy absence (`parseError: false, activeDrafts: {}`) from unparseable stored requirements
 * (`parseError: true`) so existing requirements are never silently dropped.
 */
export function initMarketCarryOverRequirements(
  companyAttributes: unknown,
  selectedOfferingIds: readonly string[],
): MarketCarryOverInit {
  const inspected = inspectIcpProductRequirements(companyAttributes);
  if (inspected.state === 'absent') {
    return { parseError: false, activeDrafts: {}, sourceRequirements: {} };
  }
  if (inspected.state === 'invalid') {
    return { parseError: true, activeDrafts: {}, sourceRequirements: {} };
  }
  const selectedByLower = new Map<string, string>();
  for (const id of selectedOfferingIds) {
    if (isProductRequirementUuid(id)) {
      selectedByLower.set(id.toLowerCase(), id);
    }
  }
  const activeDrafts: Record<string, ProductRequirementDraft> = {};
  const sourceRequirements: Record<string, MarketCarryOverRequirement> = {};
  for (const item of inspected.items) {
    const draft = requirementToDraft(item);
    const matchedId = selectedByLower.get(item.offeringId.toLowerCase());
    const keyId = matchedId ?? item.offeringId;
    sourceRequirements[keyId] = {
      offeringId: keyId,
      ...(item.productName ? { productName: item.productName } : {}),
      draft,
    };
    if (matchedId) {
      activeDrafts[matchedId] = { ...draft };
    }
  }
  return { parseError: false, activeDrafts, sourceRequirements };
}

/**
 * Reconcile source requirements after live company offerings are loaded during a market switch.
 * - Requirements whose offering is still selectable are kept in `pendingCarryOver` when selection is reset
 *   for partial offering loss, so re-selecting a valid offering restores its original requirements.
 * - Requirements whose offering disappeared are returned in `droppedRequirements` so the user must explicitly
 *   acknowledge them rather than having them silently discarded.
 */
export function reconcileMarketSwitchOfferings(
  sourceRequirements: Record<string, MarketCarryOverRequirement>,
  validOfferingIds: ReadonlySet<string>,
  selectionResetForPartialLoss: boolean,
): MarketSwitchReconcileResult {
  const validByLower = new Map<string, string>();
  for (const id of validOfferingIds) {
    validByLower.set(id.toLowerCase(), id);
  }
  const pendingCarryOver: Record<string, ProductRequirementDraft> = {};
  const droppedRequirements: Array<{ offeringId: string; productName?: string }> = [];
  for (const entry of Object.values(sourceRequirements)) {
    const liveId = validByLower.get(entry.offeringId.toLowerCase());
    if (liveId) {
      if (selectionResetForPartialLoss) {
        pendingCarryOver[liveId] = { ...entry.draft };
      }
    } else {
      droppedRequirements.push({
        offeringId: entry.offeringId,
        ...(entry.productName ? { productName: entry.productName } : {}),
      });
    }
  }
  return { pendingCarryOver, droppedRequirements };
}

/**
 * Apply an offering selection change:
 * - Prunes drafts for offerings no longer selected.
 * - For newly selected offerings that have a pending market-switch carry-over draft, restores that draft
 *   and consumes it from `pendingCarryOver` (so a later intentional deselection clears it cleanly).
 */
export function applyOfferingSelectionChange(
  currentDrafts: Record<string, ProductRequirementDraft>,
  pendingCarryOver: Record<string, ProductRequirementDraft>,
  selectedOfferingIds: readonly string[],
): {
  drafts: Record<string, ProductRequirementDraft>;
  pendingCarryOver: Record<string, ProductRequirementDraft>;
  restoredIds: string[];
} {
  const nextDrafts = pruneProductRequirementDrafts(currentDrafts, selectedOfferingIds);
  const nextPending: Record<string, ProductRequirementDraft> = { ...pendingCarryOver };
  const restoredIds: string[] = [];
  for (const id of selectedOfferingIds) {
    if (!Object.hasOwn(nextDrafts, id) && Object.hasOwn(nextPending, id)) {
      nextDrafts[id] = { ...nextPending[id]! };
      delete nextPending[id];
      restoredIds.push(id);
    }
  }
  return { drafts: nextDrafts, pendingCarryOver: nextPending, restoredIds };
}

export function draftsFromIcpProductScope(
  companyAttributes: unknown,
  selectedOfferingIds: readonly string[],
): Record<string, ProductRequirementDraft> {
  return initMarketCarryOverRequirements(companyAttributes, selectedOfferingIds).activeDrafts;
}

function parseListField(
  raw: string,
): { items: string[]; keys: Set<string> } | { error: ProductRequirementFieldError } {
  if (raw.length === 0) return { items: [], keys: new Set() };
  if (raw.trim().length === 0) return { error: 'blank' };
  const lines = raw.split(/\r?\n/);
  const items: string[] = [];
  const keys = new Set<string>();
  for (const line of lines) {
    if (line.length === 0) continue;
    if (hasProductRequirementControlChars(line)) return { error: 'controlChars' };
    const trimmed = line.trim();
    if (trimmed.length === 0) return { error: 'blank' };
    if (codePointLength(trimmed) > PRODUCT_REQUIREMENT_TEXT_MAX) return { error: 'tooLong' };
    const key = canonicalRequirementKey(trimmed);
    if (keys.has(key)) return { error: 'duplicate' };
    keys.add(key);
    items.push(trimmed);
    if (items.length > PRODUCT_REQUIREMENT_LIST_MAX) return { error: 'tooMany' };
  }
  return { items, keys };
}

export interface ProductRequirementsEvaluation {
  errorsByOffering: Record<string, ProductRequirementDraftErrors>;
  hasErrors: boolean;
  configuredCount: number;
  payload: ProductRequirementInput[] | undefined;
}

/**
 * Evaluate per-offering drafts against currently selected offering UUIDs.
 * - Unconfigured offerings are omitted (preserves legacy behavior when none configured).
 * - Any partial or invalid input produces explicit errors and blocks submit (never silently drops).
 */
export function evaluateProductRequirementDrafts(
  drafts: Record<string, ProductRequirementDraft>,
  selectedOfferingIds: readonly string[],
): ProductRequirementsEvaluation {
  const errorsByOffering: Record<string, ProductRequirementDraftErrors> = {};
  const candidates: ProductRequirementInput[] = [];
  const selectedSet = new Set(selectedOfferingIds.map((id) => id.toLowerCase()));
  let configuredCount = 0;

  for (const [offeringId, draft] of Object.entries(drafts)) {
    if (!hasProductRequirementDraftInput(draft)) continue;
    configuredCount += 1;
    const errors: ProductRequirementDraftErrors = {};

    if (!isProductRequirementUuid(offeringId)) {
      errors.offeringId = 'invalidOffering';
    } else if (!selectedSet.has(offeringId.toLowerCase())) {
      errors.offeringId = 'unselectedOffering';
    }

    let targetCategory = '';
    if (draft.targetCategory.length === 0) {
      errors.targetCategory = 'targetCategoryRequired';
    } else if (hasProductRequirementControlChars(draft.targetCategory)) {
      errors.targetCategory = 'controlChars';
    } else {
      const trimmed = draft.targetCategory.trim();
      if (trimmed.length === 0) {
        errors.targetCategory = 'blank';
      } else if (codePointLength(trimmed) > PRODUCT_REQUIREMENT_TEXT_MAX) {
        errors.targetCategory = 'tooLong';
      } else {
        targetCategory = trimmed;
      }
    }

    let representativeModel: string | undefined;
    if (draft.representativeModel.length > 0) {
      if (hasProductRequirementControlChars(draft.representativeModel)) {
        errors.representativeModel = 'controlChars';
      } else {
        const trimmed = draft.representativeModel.trim();
        if (trimmed.length === 0) {
          errors.representativeModel = 'blank';
        } else if (codePointLength(trimmed) > PRODUCT_REQUIREMENT_MODEL_MAX) {
          errors.representativeModel = 'tooLong';
        } else {
          representativeModel = trimmed;
        }
      }
    }

    const alternatives = parseListField(draft.acceptableAlternativesText);
    if ('error' in alternatives) errors.acceptableAlternatives = alternatives.error;

    const mustHave = parseListField(draft.mustHaveText);
    if ('error' in mustHave) errors.mustHave = mustHave.error;

    const verifyLater = parseListField(draft.verifyLaterText);
    if ('error' in verifyLater) errors.verifyLater = verifyLater.error;

    if (!('error' in mustHave) && !('error' in verifyLater)) {
      for (const key of mustHave.keys) {
        if (verifyLater.keys.has(key)) {
          errors.verifyLater = 'overlap';
          break;
        }
      }
    }

    if (Object.keys(errors).length > 0) {
      errorsByOffering[offeringId] = errors;
    } else if (!('error' in alternatives) && !('error' in mustHave) && !('error' in verifyLater)) {
      candidates.push({
        offeringId,
        targetCategory,
        ...(representativeModel !== undefined ? { representativeModel } : {}),
        acceptableAlternatives: alternatives.items,
        mustHave: mustHave.items,
        verifyLater: verifyLater.items,
      });
    }
  }

  if (Object.keys(errorsByOffering).length > 0) {
    return { errorsByOffering, hasErrors: true, configuredCount, payload: undefined };
  }
  if (candidates.length === 0) {
    return { errorsByOffering, hasErrors: false, configuredCount: 0, payload: undefined };
  }

  const verified = validateGenerateIcpProductRequirements(candidates, selectedOfferingIds);
  if (!verified.ok) {
    for (const issue of verified.issues) {
      const id = issue.offeringId ?? '__global__';
      const current = errorsByOffering[id] ?? {};
      if (issue.code === 'unselected_offering_id') current.offeringId = 'unselectedOffering';
      else if (issue.code === 'invalid_offering_id' || issue.code === 'duplicate_offering_id') current.offeringId = 'invalidOffering';
      else if (issue.field === 'targetCategory') current.targetCategory = issue.code === 'too_long' ? 'tooLong' : issue.code === 'control_chars' ? 'controlChars' : 'blank';
      else if (issue.field === 'representativeModel') current.representativeModel = issue.code === 'too_long' ? 'tooLong' : issue.code === 'control_chars' ? 'controlChars' : 'blank';
      else if (issue.field === 'acceptableAlternatives') current.acceptableAlternatives = issue.code === 'too_many' ? 'tooMany' : issue.code === 'duplicate' ? 'duplicate' : issue.code === 'too_long' ? 'tooLong' : issue.code === 'control_chars' ? 'controlChars' : 'blank';
      else if (issue.field === 'mustHave') current.mustHave = issue.code === 'too_many' ? 'tooMany' : issue.code === 'duplicate' ? 'duplicate' : issue.code === 'too_long' ? 'tooLong' : issue.code === 'control_chars' ? 'controlChars' : 'blank';
      else if (issue.field === 'verifyLater') current.verifyLater = issue.code === 'must_have_verify_later_overlap' ? 'overlap' : issue.code === 'too_many' ? 'tooMany' : issue.code === 'duplicate' ? 'duplicate' : issue.code === 'too_long' ? 'tooLong' : issue.code === 'control_chars' ? 'controlChars' : 'blank';
      errorsByOffering[id] = current;
    }
    return { errorsByOffering, hasErrors: true, configuredCount, payload: undefined };
  }

  return {
    errorsByOffering,
    hasErrors: false,
    configuredCount: verified.items.length,
    payload: verified.items,
  };
}
