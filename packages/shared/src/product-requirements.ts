export const PRODUCT_REQUIREMENT_ITEMS_MIN = 1;
export const PRODUCT_REQUIREMENT_ITEMS_MAX = 10;
export const PRODUCT_REQUIREMENT_LIST_MAX = 6;
export const PRODUCT_REQUIREMENT_TEXT_MAX = 160;
export const PRODUCT_REQUIREMENT_MODEL_MAX = 120;
export const PRODUCT_REQUIREMENT_NAME_MAX = 500;

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// Includes Unicode control/format chars (\p{Cc}, \p{Cf}, incl. U+200B) and line/paragraph separators (U+2028, U+2029).
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export interface ProductRequirementInput {
  offeringId: string;
  targetCategory: string;
  representativeModel?: string;
  acceptableAlternatives: string[];
  mustHave: string[];
  verifyLater: string[];
}

export interface ConfirmationProductRequirement extends ProductRequirementInput {
  productName: string;
}

export interface ResolvedIcpProductRequirement extends ProductRequirementInput {
  productName?: string;
}

export type ProductRequirementIssueCode =
  | 'invalid_array'
  | 'invalid_item'
  | 'invalid_offering_id'
  | 'duplicate_offering_id'
  | 'unselected_offering_id'
  | 'invalid_product_name'
  | 'target_category_required'
  | 'blank'
  | 'control_chars'
  | 'too_long'
  | 'too_many'
  | 'duplicate'
  | 'must_have_verify_later_overlap';

export interface ProductRequirementValidationIssue {
  offeringId?: string;
  field:
    | 'productRequirements'
    | 'offeringId'
    | 'productName'
    | 'targetCategory'
    | 'representativeModel'
    | 'acceptableAlternatives'
    | 'mustHave'
    | 'verifyLater';
  code: ProductRequirementIssueCode;
}

export type IcpProductRequirementsReadResult =
  | { state: 'absent'; items: [] }
  | { state: 'valid'; items: ResolvedIcpProductRequirement[] }
  | { state: 'invalid'; items: []; issues: ProductRequirementValidationIssue[] };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function isProductRequirementUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function hasProductRequirementControlChars(value: string): boolean {
  return CONTROL_CHAR_RE.test(value);
}

export function canonicalRequirementKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

function validateTextValue(
  value: unknown,
  maxLength: number,
  field: ProductRequirementValidationIssue['field'],
  offeringId?: string,
): { value: string } | { issue: ProductRequirementValidationIssue } {
  if (typeof value !== 'string') {
    return { issue: { offeringId, field, code: field === 'productName' ? 'invalid_product_name' : 'blank' } };
  }
  if (hasProductRequirementControlChars(value)) {
    return { issue: { offeringId, field, code: 'control_chars' } };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { issue: { offeringId, field, code: 'blank' } };
  }
  if (codePointLength(value) > maxLength || codePointLength(trimmed) > maxLength) {
    return { issue: { offeringId, field, code: 'too_long' } };
  }
  return { value: trimmed };
}

function validateStringList(
  raw: unknown,
  field: 'acceptableAlternatives' | 'mustHave' | 'verifyLater',
  offeringId?: string,
): { items: string[]; keys: Set<string> } | { issue: ProductRequirementValidationIssue } {
  if (!Array.isArray(raw)) {
    return { issue: { offeringId, field, code: 'invalid_array' } };
  }
  if (raw.length > PRODUCT_REQUIREMENT_LIST_MAX) {
    return { issue: { offeringId, field, code: 'too_many' } };
  }
  const items: string[] = [];
  const keys = new Set<string>();
  for (const entry of raw) {
    const checked = validateTextValue(entry, PRODUCT_REQUIREMENT_TEXT_MAX, field, offeringId);
    if ('issue' in checked) return checked;
    const key = canonicalRequirementKey(checked.value);
    if (keys.has(key)) {
      return { issue: { offeringId, field, code: 'duplicate' } };
    }
    keys.add(key);
    items.push(checked.value);
  }
  return { items, keys };
}

function projectBaseItem(
  raw: unknown,
  requireProductName: boolean,
):
  | { item: ProductRequirementInput; productName?: string }
  | { issue: ProductRequirementValidationIssue } {
  const obj = asRecord(raw);
  if (!obj) {
    return { issue: { field: 'productRequirements', code: 'invalid_item' } };
  }
  if (!isProductRequirementUuid(obj.offeringId)) {
    return { issue: { field: 'offeringId', code: 'invalid_offering_id' } };
  }
  const offeringId = obj.offeringId;

  let productName: string | undefined;
  if (requireProductName) {
    const nameChecked = validateTextValue(obj.productName, PRODUCT_REQUIREMENT_NAME_MAX, 'productName', offeringId);
    if ('issue' in nameChecked) return nameChecked;
    productName = nameChecked.value;
  }

  const categoryChecked = validateTextValue(obj.targetCategory, PRODUCT_REQUIREMENT_TEXT_MAX, 'targetCategory', offeringId);
  if ('issue' in categoryChecked) return categoryChecked;

  let representativeModel: string | undefined;
  if (obj.representativeModel !== undefined) {
    const modelChecked = validateTextValue(
      obj.representativeModel,
      PRODUCT_REQUIREMENT_MODEL_MAX,
      'representativeModel',
      offeringId,
    );
    if ('issue' in modelChecked) return modelChecked;
    representativeModel = modelChecked.value;
  }

  const acceptableAlternatives = validateStringList(obj.acceptableAlternatives, 'acceptableAlternatives', offeringId);
  if ('issue' in acceptableAlternatives) return acceptableAlternatives;

  const mustHave = validateStringList(obj.mustHave, 'mustHave', offeringId);
  if ('issue' in mustHave) return mustHave;

  const verifyLater = validateStringList(obj.verifyLater, 'verifyLater', offeringId);
  if ('issue' in verifyLater) return verifyLater;

  for (const key of mustHave.keys) {
    if (verifyLater.keys.has(key)) {
      return { issue: { offeringId, field: 'verifyLater', code: 'must_have_verify_later_overlap' } };
    }
  }

  return {
    item: {
      offeringId,
      targetCategory: categoryChecked.value,
      ...(representativeModel !== undefined ? { representativeModel } : {}),
      acceptableAlternatives: acceptableAlternatives.items,
      mustHave: mustHave.items,
      verifyLater: verifyLater.items,
    },
    ...(productName !== undefined ? { productName } : {}),
  };
}

/**
 * Strictly validate and project `GenerateIcpDto.productRequirements` against the selected `productLines` UUIDs.
 * Returns normalized items or validation issues; never silently drops invalid entries.
 */
export function validateGenerateIcpProductRequirements(
  raw: unknown,
  productLineUuids: readonly string[],
): { ok: true; items: ProductRequirementInput[] } | { ok: false; issues: ProductRequirementValidationIssue[] } {
  if (!Array.isArray(raw)) {
    return { ok: false, issues: [{ field: 'productRequirements', code: 'invalid_array' }] };
  }
  if (raw.length > PRODUCT_REQUIREMENT_ITEMS_MAX) {
    return { ok: false, issues: [{ field: 'productRequirements', code: 'too_many' }] };
  }
  const allowed = new Set(
    productLineUuids.filter(isProductRequirementUuid).map((id) => id.toLowerCase()),
  );
  const seenOfferings = new Set<string>();
  const items: ProductRequirementInput[] = [];
  const issues: ProductRequirementValidationIssue[] = [];

  for (const entry of raw) {
    const projected = projectBaseItem(entry, false);
    if ('issue' in projected) {
      issues.push(projected.issue);
      continue;
    }
    const normalizedId = projected.item.offeringId.toLowerCase();
    if (!allowed.has(normalizedId)) {
      issues.push({ offeringId: projected.item.offeringId, field: 'offeringId', code: 'unselected_offering_id' });
      continue;
    }
    if (seenOfferings.has(normalizedId)) {
      issues.push({ offeringId: projected.item.offeringId, field: 'offeringId', code: 'duplicate_offering_id' });
      continue;
    }
    seenOfferings.add(normalizedId);
    items.push(projected.item);
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true, items };
}

/**
 * Strictly project `ConfirmationSummaryDto.productRequirements` and `QueryPlanScopeSummaryDto.productRequirements`.
 * Contract requires 1..10 items when the field is present; returns undefined on any violation (fail closed)
 * and strips unknown properties.
 */
export function projectConfirmationProductRequirements(
  raw: unknown,
): ConfirmationProductRequirement[] | undefined {
  if (
    !Array.isArray(raw) ||
    raw.length < PRODUCT_REQUIREMENT_ITEMS_MIN ||
    raw.length > PRODUCT_REQUIREMENT_ITEMS_MAX
  ) {
    return undefined;
  }
  const seenOfferings = new Set<string>();
  const projected: ConfirmationProductRequirement[] = [];
  for (const entry of raw) {
    const result = projectBaseItem(entry, true);
    if ('issue' in result || result.productName === undefined) return undefined;
    const normalizedId = result.item.offeringId.toLowerCase();
    if (seenOfferings.has(normalizedId)) return undefined;
    seenOfferings.add(normalizedId);
    projected.push({
      offeringId: result.item.offeringId,
      productName: result.productName,
      targetCategory: result.item.targetCategory,
      ...(result.item.representativeModel !== undefined
        ? { representativeModel: result.item.representativeModel }
        : {}),
      acceptableAlternatives: result.item.acceptableAlternatives,
      mustHave: result.item.mustHave,
      verifyLater: result.item.verifyLater,
    });
  }
  return projected;
}

/**
 * Strictly inspect frozen `companyAttributes.product_scope.productRequirements` from an ICP.
 * Distinguishes legacy profiles without `productRequirements` (`state: 'absent'`) from
 * corrupted/unparseable requirements (`state: 'invalid'`, never silently skipped).
 */
export function inspectIcpProductRequirements(
  companyAttributes: unknown,
): IcpProductRequirementsReadResult {
  const attrs = asRecord(companyAttributes);
  const scope = asRecord(attrs?.product_scope);
  if (!scope || scope.productRequirements === undefined) {
    return { state: 'absent', items: [] };
  }
  const raw = scope.productRequirements;
  if (!Array.isArray(raw)) {
    return {
      state: 'invalid',
      items: [],
      issues: [{ field: 'productRequirements', code: 'invalid_array' }],
    };
  }
  if (raw.length < PRODUCT_REQUIREMENT_ITEMS_MIN) {
    return {
      state: 'invalid',
      items: [],
      issues: [{ field: 'productRequirements', code: 'invalid_array' }],
    };
  }
  if (raw.length > PRODUCT_REQUIREMENT_ITEMS_MAX) {
    return {
      state: 'invalid',
      items: [],
      issues: [{ field: 'productRequirements', code: 'too_many' }],
    };
  }

  const namesById = new Map<string, string>();
  if (Array.isArray(scope.items)) {
    for (const item of scope.items) {
      const row = asRecord(item);
      if (!row || !isProductRequirementUuid(row.offeringId)) continue;
      if (typeof row.name === 'string' && row.name.trim() && !hasProductRequirementControlChars(row.name)) {
        namesById.set(row.offeringId.toLowerCase(), row.name.trim());
      }
    }
  }

  const seenOfferings = new Set<string>();
  const result: ResolvedIcpProductRequirement[] = [];
  const issues: ProductRequirementValidationIssue[] = [];
  for (const entry of raw) {
    const checked = projectBaseItem(entry, false);
    if ('issue' in checked) {
      issues.push(checked.issue);
      continue;
    }
    const key = checked.item.offeringId.toLowerCase();
    if (seenOfferings.has(key)) {
      issues.push({ offeringId: checked.item.offeringId, field: 'offeringId', code: 'duplicate_offering_id' });
      continue;
    }
    seenOfferings.add(key);
    const name = namesById.get(key);
    result.push({
      ...checked.item,
      ...(name ? { productName: name } : {}),
    });
  }
  if (issues.length > 0) {
    return { state: 'invalid', items: [], issues };
  }
  return { state: 'valid', items: result };
}

/**
 * Convenience reader returning valid frozen requirements, or empty array when absent/invalid.
 * Callers that must distinguish legacy absence from parse errors should use `inspectIcpProductRequirements`.
 */
export function readIcpProductRequirements(
  companyAttributes: unknown,
): ResolvedIcpProductRequirement[] {
  const inspected = inspectIcpProductRequirements(companyAttributes);
  return inspected.state === 'valid' ? inspected.items : [];
}
