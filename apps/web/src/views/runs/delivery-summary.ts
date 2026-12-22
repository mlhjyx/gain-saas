import { deliveryTargets, type DiscoveryDeliveryTarget } from '../../api/execution-body';

function targetOf(value: unknown): DiscoveryDeliveryTarget | undefined {
  return deliveryTargets.find(item => item === value);
}

export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** A live match or a high score never implies a verified or locked delivery. */
export function deliverySummary(stats: unknown) {
  const data = stats as { streamingQualification?: Record<string, unknown>; deliveryTarget?: unknown; streamingDelivery?: Record<string, unknown> } | null;
  const target = targetOf(data?.deliveryTarget);
  const receipt = data?.streamingDelivery;
  const bound = receipt?.version === 'streaming-delivery/v1' && target && targetOf(receipt.deliveryTarget) === target
    ? receipt : undefined;
  const lockedAt = typeof bound?.lockedAt === 'string' && Number.isFinite(Date.parse(bound.lockedAt))
    ? bound.lockedAt : null;
  const locked = lockedAt ? count(bound?.lockedCount) : null;
  const resumed = count(bound?.resumedCount);
  const qualification = data?.streamingQualification;
  const progress = qualification?.version === 'streaming-qualification/v1' ? {
    assessed: count(qualification.assessed), provisional: count(qualification.provisional),
    pending: count(qualification.pending),
  } : undefined;
  // A valid lock can predate the separate qualification projection.
  const shortfall = typeof target === 'number' && locked !== null ? Math.max(0, target - locked) : null;
  return {
    ...(progress ? { progress } : {}),
    ...(progress || shortfall ? { shortfall } : {}),
    target, lockedAt, locked, verified: count(bound?.verifiedCount),
    ...(bound && Object.hasOwn(bound, 'additionalCount') ? { additional: count(bound.additionalCount) } : {}),
    ...(bound && Object.hasOwn(bound, 'unavailableCount') ? { held: count(bound.unavailableCount) } : {}),
    ...(bound && Object.hasOwn(bound, 'overTechnicalLimit') ? { limited: count(bound.overTechnicalLimit) } : {}),
    ...(typeof bound?.contactRestricted === 'boolean' ? { restricted: bound.contactRestricted } : {}),
    resumed: locked !== null && resumed !== null && resumed <= locked ? resumed : null,
  };
}
