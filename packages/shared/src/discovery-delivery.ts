/** Engine investigation limits. Neither purchase quantities nor accepted units. */
const pilotTargets = [3, 5, 10, 20, 50] as const;
export function isSmallBatchDiscoveryDeliveryTarget(value: unknown): value is typeof pilotTargets[number] {
  return pilotTargets.some(target => target === value);
}
export const DISCOVERY_DELIVERY_TARGETS = [...pilotTargets, 100, 200, 500, 'all'] as const;
export type DiscoveryDeliveryTarget = typeof DISCOVERY_DELIVERY_TARGETS[number];
export type StoredDiscoveryDeliveryTarget = DiscoveryDeliveryTarget | 1000;
export const DISCOVERY_DELIVERY_MODES = ['STANDARD', 'SMALL_BATCH_PILOT', 'MANDATE_BOUND'] as const;
export type DiscoveryDeliveryMode = typeof DISCOVERY_DELIVERY_MODES[number];

export function isDiscoveryDeliveryTarget(value: unknown): value is DiscoveryDeliveryTarget {
  return DISCOVERY_DELIVERY_TARGETS.some(target => target === value);
}

export function isStoredDiscoveryDeliveryTarget(value: unknown): value is StoredDiscoveryDeliveryTarget {
  return value === 1000 || isDiscoveryDeliveryTarget(value);
}

export function validDeliveryOptions(input: { deliveryMode?: unknown; mandateVersion?: unknown }) {
  const { deliveryMode, mandateVersion } = input;
  return (deliveryMode === undefined || DISCOVERY_DELIVERY_MODES.some(mode => mode === deliveryMode))
    && (mandateVersion === undefined || (typeof mandateVersion === 'number' && Number.isInteger(mandateVersion)
      && mandateVersion >= 1 && mandateVersion <= 2147483647));
}
