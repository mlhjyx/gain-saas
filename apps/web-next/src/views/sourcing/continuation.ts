import {
  DISCOVERY_DELIVERY_TARGETS, UNRESOLVED_DISPATCH_STATES,
  type DiscoveryDeliveryTarget, type StoredDiscoveryDeliveryTarget, type DiscoveryRunEstimate, type SourcingTask, type TaskRunItem,
} from '@/api/domains/sourcing';
import { isStoredDiscoveryDeliveryTarget } from '../../../../../packages/shared/src/discovery-delivery';
import { runInProgress } from './presentation';

export function continuationTargets(status: string, source: StoredDiscoveryDeliveryTarget) {
  if (!['PARTIAL', 'DONE'].includes(status) || !isStoredDiscoveryDeliveryTarget(source)) return [];
  if (source === 'all') return status === 'PARTIAL' ? ['all'] as const : [];
  return DISCOVERY_DELIVERY_TARGETS.filter(target =>
    target === 'all' || target > source || (status === 'PARTIAL' && target === source),
  );
}

// Require the same owned attempt in the current task projection. The server also
// checks the latest attempt under lock, including older attempts outside the page.
export function canContinue(task: SourcingTask | undefined, run: TaskRunItem) {
  if (!task || task.status !== 'active' || !run.ownRun || !run.planId || !run.runId ||
      !['DONE', 'PARTIAL'].includes(run.status) || (run.status === 'DONE' && run.deliveryTarget === 'all')) return false;
  const current = task.runs.find(item => item.id === run.id);
  if (!current?.ownRun || current.runId !== run.runId || current.planId !== run.planId ||
      current.status !== run.status || current.deliveryTarget !== run.deliveryTarget ||
      current.attempt !== run.attempt) return false;
  return !task.runs.some(item => item.planId === run.planId && (
    UNRESOLVED_DISPATCH_STATES.has(item.dispatchState ?? '') || runInProgress(item.status) ||
    (item.attempt ?? 1) > (run.attempt ?? 1)
  ));
}

export function matchesEstimate(run: TaskRunItem, estimate: DiscoveryRunEstimate, target?: DiscoveryDeliveryTarget) {
  if (!run.runId || estimate?.sourceRunId !== run.runId || estimate.kind !== 'estimate' ||
      estimate.currency !== 'USD' || !/^[a-f0-9]{64}$/i.test(estimate.resultVersion) ||
      (run.deliveryTarget !== undefined && run.deliveryTarget !== estimate.sourceTarget) ||
      (target !== undefined && estimate.target !== target)) return false;
  const cost = estimate.estimatedCostCents;
  const duration = estimate.estimatedDurationSeconds;
  if (cost !== null && (!Number.isSafeInteger(cost) || cost < 0)) return false;
  if (duration !== null && (!Number.isFinite(duration?.lower) || !Number.isFinite(duration?.upper) ||
    duration.lower < 0 || duration.upper < duration.lower)) return false;
  return continuationTargets(run.status, estimate.sourceTarget).some(tier => tier === estimate.target);
}
