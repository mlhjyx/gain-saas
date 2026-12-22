import {
  EMBARGOED_COUNTRIES,
  isKnownIsoCountry,
  projectConfirmationProductRequirements,
  type ConfirmationProductRequirement,
} from '@gain-saas/shared';

export interface RenderedConfirmationProductRequirement {
  offeringId: string;
  productName: string;
  targetCategory: string;
  representativeModel?: string;
  acceptableAlternatives: string[];
  mustHave: string[];
  verifyLater: string[];
}

export type ConfirmationProductRequirementsView =
  | { state: 'absent'; items: [] }
  | { state: 'invalid'; items: [] }
  | { state: 'present'; items: RenderedConfirmationProductRequirement[] };

/**
 * Strictly project and sanitize `ConfirmationSummary.productRequirements` (or `QueryPlanScopeSummaryDto.productRequirements`)
 * for display in preview, current confirmed scope, and confirmation receipt views.
 * - Absent (`undefined`) -> `{ state: 'absent', items: [] }` (legacy compatible).
 * - Present -> contract requires 1..10 valid items; `[]`, >10, or any invalid item -> `{ state: 'invalid', items: [] }`.
 * - Duplicate product names across distinct offering UUIDs are disambiguated with their 8-char offering suffix.
 */
export function buildConfirmationProductRequirementsView(
  raw: unknown,
  sanitizeText: (value: unknown) => string | undefined,
  unknownLabel: string,
): ConfirmationProductRequirementsView {
  if (raw === undefined) return { state: 'absent', items: [] };
  const projected: ConfirmationProductRequirement[] | undefined = projectConfirmationProductRequirements(raw);
  if (!projected) return { state: 'invalid', items: [] };
  const safe = (value: string) => sanitizeText(value) ?? unknownLabel;

  const baseNames = projected.map((item) => safe(item.productName));
  const counts = new Map<string, number>();
  for (const name of baseNames) {
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return {
    state: 'present',
    items: projected.map((item, idx) => {
      const baseName = baseNames[idx]!;
      const duplicate = baseName !== unknownLabel && (counts.get(baseName.toLowerCase()) ?? 0) > 1;
      return {
        offeringId: item.offeringId,
        productName: duplicate ? `${baseName} · ${item.offeringId.slice(-8)}` : baseName,
        targetCategory: safe(item.targetCategory),
        ...(item.representativeModel !== undefined
          ? { representativeModel: safe(item.representativeModel) }
          : {}),
        acceptableAlternatives: item.acceptableAlternatives.map(safe),
        mustHave: item.mustHave.map(safe),
        verifyLater: item.verifyLater.map(safe),
      };
    }),
  };
}

export interface LegacyConfirmationReceipt {
  planVersion: number;
  profileVersion: number;
  profileChanged: boolean;
  products: Array<string | null>;
  productsUnrestricted: boolean;
  productRequirements: ConfirmationProductRequirement[] | null | undefined;
  markets: Array<string | null>;
  roles: Array<string | null>;
  rolesUnrestricted: boolean;
  queryCount: number | null;
  costCents: number | null;
}

function receiptCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const UUID_INLINE_RE = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i;

/**
 * Strictly project the non-managed `POST /query-plans/:planId/confirm` `QueryPlanScopeSummaryDto` receipt,
 * including optional `productRequirements` (`undefined` when absent, `null` when malformed, array when valid).
 */
export function projectLegacyConfirmationReceipt(
  response: { id?: string; icpId?: string; status?: string; version?: number; scopeSummary?: unknown } | undefined,
  plan: { id: string; version: number },
  profile: { id: string; companyId?: string; version?: number },
): LegacyConfirmationReceipt | null {
  if (
    response?.id !== plan.id ||
    response.icpId !== profile.id ||
    response.status !== 'READY' ||
    !Number.isSafeInteger(response.version) ||
    response.version !== plan.version + 1 ||
    !('scopeSummary' in response)
  ) {
    return null;
  }
  const value: unknown = response.scopeSummary;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const {
    sellerCompanyId,
    icpVersion,
    planVersion,
    confirmedProducts,
    productRequirements: rawProductRequirements,
    markets,
    buyerRoleLimit,
    initialQueryCount,
    estimatedCostCents,
  } = value as Record<string, unknown>;
  const profileVersion = receiptCount(icpVersion);
  if (
    !profile.companyId ||
    sellerCompanyId !== profile.companyId ||
    planVersion !== response.version ||
    !Number.isSafeInteger(profile.version) ||
    profileVersion === null ||
    profileVersion < (profile.version as number)
  ) {
    return null;
  }

  let productRequirements: ConfirmationProductRequirement[] | null | undefined;
  if (rawProductRequirements !== undefined) {
    productRequirements = projectConfirmationProductRequirements(rawProductRequirements) ?? null;
  }

  return {
    planVersion: response.version,
    profileVersion,
    profileChanged: profileVersion !== profile.version,
    products: Array.isArray(confirmedProducts)
      ? [
          ...new Set(
            confirmedProducts.map((product) =>
              typeof product === 'string' && !UUID_INLINE_RE.test(product) ? product.trim() || null : null,
            ),
          ),
        ]
      : [],
    productsUnrestricted: Array.isArray(confirmedProducts) && confirmedProducts.length === 0,
    productRequirements,
    // Display the plan scope independently of outreach eligibility.
    markets: Array.isArray(markets)
      ? [
          ...new Set(
            markets.map((market) => {
              const code = typeof market === 'string' ? market.trim().toUpperCase() : '';
              if (code === 'UK') return 'GB';
              return isKnownIsoCountry(code) || EMBARGOED_COUNTRIES.has(code) || code === 'XK' ? code : null;
            }),
          ),
        ]
      : [],
    roles: Array.isArray(buyerRoleLimit)
      ? [...new Set(buyerRoleLimit.map((entry) => (typeof entry === 'string' && entry ? entry : null)))]
      : [],
    rolesUnrestricted: buyerRoleLimit === null,
    queryCount: receiptCount(initialQueryCount),
    costCents: receiptCount(estimatedCostCents),
  };
}
