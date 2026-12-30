import type { BuyerProfile, DiscoveryRunLinkItem, SourcingTask } from '@/api/domains/sourcing';
import { BUYER_ROLE_CODES, PROCUREMENT_SCENARIO_CODES } from '../../../../../packages/shared/src/acquisition-streaming';

export const buyerRoles = BUYER_ROLE_CODES;
export const scenarios = PROCUREMENT_SCENARIO_CODES;
export const maxProducts = 10;
export const maxMarkets = 20;

function list(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  return [...new Set(items.flatMap(item => typeof item === 'string' && item.trim() ? [item.trim()] : []))];
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// Scope comes from the user's selection, never from inferred products or trade roles.
// A legacy name is useful to display but cannot be used to guess an offering ID.
export function profileScope(profile?: BuyerProfile | null) {
  const attributes = fields(profile?.companyAttributes);
  const scope = fields(attributes.product_scope);
  const compatible = !scope.schemaVersion || scope.schemaVersion === 'icp-product-scope/v1';
  const spec = fields(attributes.buyer_spec ?? attributes.buyerSpec);
  const selected = compatible && attributes.inputBasis !== 'selection_canceled_all';
  const legacyProducts = list(attributes.confirmed_products ?? spec.confirmed_products);
  const products = selected ? attributes.product_scope != null ? list(scope.confirmedProducts)
    : legacyProducts.length ? legacyProducts : list(attributes.inputProducts) : [];
  const strict = compatible && scope.strictBuyerRoles === true;
  const roles = compatible ? list(strict ? scope.selectedBuyerRoles : spec.selected_roles ?? scope.selectedBuyerRoles) : [];
  const scenario = compatible ? scenarios.find(code => code === scope.procurementScenario) : undefined;
  return {
    ids: selected ? list(scope.confirmedOfferingIds) : [],
    products, roles, strict, scenario, markets: list(profile?.targetMarkets).map(code => code.toUpperCase()),
  };
}

export interface SearchRecord {
  runId: string;
  icpId: string;
  name: string;
  startedAt: string;
  status?: string;
}

// The task projection has names and status, while an older run link may only carry its date.
// Never turn the requested delivery target or the number of attempts into a buyer count.
export function recentSearches(
  profiles: BuyerProfile[], tasks: SourcingTask[], links: DiscoveryRunLinkItem[] = [],
): SearchRecord[] {
  const labels = new Map(profiles.map(profile => [profile.id, profile.name]));
  const records = new Map<string, SearchRecord>();
  for (const task of tasks) {
    if (!task.icpId || !labels.has(task.icpId)) continue;
    for (const run of task.runs) {
      if (!run.runId || records.has(run.runId)) continue;
      records.set(run.runId, {
        runId: run.runId, icpId: task.icpId, startedAt: run.startedAt, status: run.status,
        name: task.name || labels.get(task.icpId) || '',
      });
    }
  }
  for (const link of links) {
    if (link.runId && labels.has(link.icpId) && !records.has(link.runId)) {
      records.set(link.runId, { ...link, name: labels.get(link.icpId) || '' });
    }
  }
  return [...records.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}
