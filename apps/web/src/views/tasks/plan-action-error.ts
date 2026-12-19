import type { ConfirmationProjection, DispatchProblem } from '#/api/gainos';

import { failureText } from '#/api/gainos';
import { $t } from '#/locales';
import { regionName } from '#/utils/region-name';

export function planActionError(error: unknown, action: 'confirm' | 'launch'): ReturnType<typeof failureText> {
  if (error instanceof DiscoveryIntentNotice) {
    return {
      title: $t(`gainosBuyerJourney.sourcing.managed.${error.reason}`),
      why: undefined,
      next: undefined,
      code: error.reason,
    };
  }
  const failure = failureText(error);
  const refusal = safeDetails(error);
  if (failure.code && scopeRefusals.has(failure.code)) {
    return {
      ...failure,
      title: $t(`gainosBuyerJourney.sourcing.managed.rejection.${failure.code}`),
      why: (refusal?.category === failure.code && differences(refusal)) || failure.why,
      next: failure.next || $t('gainosBuyerJourney.sourcing.managed.rejectionNext'),
    };
  }
  if (refusal?.category && refusal.category === failure.code) {
    return { ...failure, why: differences(refusal) || failure.why };
  }
  const response = (error as { response?: { status?: number; data?: { error?: { details?: unknown } } } })?.response;
  if (response?.status !== 409 || failure.code !== 'ICP_MARKET_SCOPE_CHANGED') return failure;

  const value = response.data?.error?.details;
  const details = value as { outsideMarkets?: unknown; targetMarkets?: unknown } | undefined;
  const marketNames = (markets: unknown) => {
    if (!Array.isArray(markets) || markets.length > 250 || !markets.every((code): code is string =>
      typeof code === 'string' && code.length === 2 && /^[A-Z]{2}$/.test(code))) return undefined;
    return markets.map(regionName).join($t('gainosBuyerJourney.profile.listSeparator'));
  };
  const outside = marketNames(details?.outsideMarkets);
  const current = marketNames(details?.targetMarkets);
  const unknown = $t('gainosBuyerJourney.profile.marketUnknown');
  return {
    code: 'ICP_MARKET_SCOPE_CHANGED',
    title: action === 'launch'
      ? $t('gainosBuyerJourney.sourcing.planLaunchMarketConflict')
      : $t('gainosBuyerJourney.sourcing.planMarketConflict'),
    why: outside !== undefined && current !== undefined && (outside || current)
      ? $t('gainosBuyerJourney.sourcing.planMarketDifference', { outside: outside || unknown, current: current || unknown })
      : undefined,
    next: $t('gainosBuyerJourney.sourcing.reviewMarketScope'),
  };
}

export class DiscoveryIntentNotice extends Error {
  constructor(readonly reason: 'selectionChanged' | 'reviewChanged' | 'executionUnknown' | 'executionPending' | 'confirmationUnknown' | 'recoveryUnknown') {
    super(reason);
  }
}

function responseDetails(error: unknown) {
  return (error as { response?: { data?: { error?: { details?: unknown } } } })?.response?.data?.error?.details;
}

export function confirmationProjection(error: unknown, planId: string): ConfirmationProjection | null {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status !== 409 && status !== 503) return null;
  const value = responseDetails(error) as ConfirmationProjection | undefined;
  if (value?.planId !== planId || typeof value.canConfirm !== 'boolean' || typeof value.canExecute !== 'boolean'
    || !Number.isSafeInteger(value.planVersion) || !['DRAFT', 'READY', 'EXECUTED'].includes(value.status)) return null;
  const { currentConfirmation, planVersion, canConfirm, canExecute } = value;
  return { planId, status: value.status, currentConfirmation, planVersion, canConfirm, canExecute };
}

function safeDetails(error: unknown): DispatchProblem['details'] {
  const value = responseDetails(error) as DispatchProblem['details'];
  return typeof value?.category === 'string' ? value : undefined;
}

export function differences(details?: Pick<NonNullable<DispatchProblem['details']>, 'currentVersion' | 'missingMarkets' | 'missingSources'>) {
  const codes = (items: unknown, pattern: RegExp) => Array.isArray(items) && items.length <= 250
    ? items.filter((item): item is string => typeof item === 'string' && pattern.test(item)) : [];
  const markets = codes(details?.missingMarkets, /^[A-Z]{2}$/).map(regionName).join(' · ');
  const sources = codes(details?.missingSources, /^[a-z][a-z0-9_-]{0,63}$/).map(sourceName).join(' · ');
  return [
    Number.isSafeInteger(details?.currentVersion) && $t('gainos.findBuyers.version', { version: details?.currentVersion }),
    markets && $t('gainosBuyerJourney.sourcing.managed.missingMarkets', { values: markets }),
    sources && $t('gainosBuyerJourney.sourcing.managed.missingSources', { values: sources }),
  ].filter(Boolean).join(' · ');
}

export function sourceName(code: string) {
  const labels: Record<string, string> = {
    b2b_company_person: 'b2bCompanyPerson',
    company_registry: 'companyRegistry',
    industry_data: 'industryData',
    openfda: 'openFda',
    public_intelligence: 'publicIntelligence',
    public_web: 'publicWeb',
    ted: 'ted',
    trade_data: 'tradeData',
  };
  const label = Object.hasOwn(labels, code) ? labels[code] : undefined;
  return label ? $t(`gainos.findBuyers.querySource.${label}`) : code;
}

const scopeRefusals = new Set([
  'INVALID_PLAN', 'CONFIRMATION_STALE', 'INVALID_STATE', 'ICP_SNAPSHOT_INVALID', 'SOURCE_INVENTORY_UNKNOWN',
]);
const rejectionCodes = new Set([
  ...scopeRefusals,
  'ICP_MARKET_SCOPE_CHANGED', 'ICP_PRODUCT_SCOPE_INVALIDATED', 'ICP_DOCUMENT_SOURCE_STALE',
  'NO_APPROVED_CLAIMS', 'SOURCE_SCOPE_UNPROVEN', 'REQUIRED_SOURCE_UNAVAILABLE', 'PLAN_SCOPE_CHANGED',
  'CONFIRMATION_CHAIN_INVALID', 'VERSION_CONFLICT', 'MANUFACTURER_NETWORK_NOT_AVAILABLE',
]);

export function dispatchFailure(row: DispatchProblem) {
  const key = 'gainosBuyerJourney.sourcing.managed';
  const category = row.dispatchError;
  const cause = category && rejectionCodes.has(category)
    ? $t(`${key}.rejection.${category}`) : undefined;
  return {
    title: cause || $t(`${key}.rejected`),
    why: differences(row.details) || undefined,
    next: $t(`${key}.rejectionNext`),
  };
}
