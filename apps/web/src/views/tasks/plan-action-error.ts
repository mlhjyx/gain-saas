import { failureText } from '#/api/gainos';
import { $t } from '#/locales';
import { regionName } from '#/utils/region-name';

export function planActionError(error: unknown, action: 'confirm' | 'launch'): ReturnType<typeof failureText> {
  const failure = failureText(error);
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
