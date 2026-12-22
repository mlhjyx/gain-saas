import type { components } from '@gain-saas/engine-client';

export const deliveryTargets = [100, 200, 500, 1000, 'all'] as const;
export type DiscoveryDeliveryTarget = (typeof deliveryTargets)[number];

export function continuationTargets(status: string, original: DiscoveryDeliveryTarget) {
  const index = deliveryTargets.indexOf(original);
  if (index < 0 || (status !== 'PARTIAL' && status !== 'DONE')) return [];
  return deliveryTargets.slice(index + (status === 'DONE' ? 1 : 0));
}

type ManufacturerNetworkRevision = components['schemas']['ExecuteQueryPlanDto']['manufacturerNetworkRevision'];

/** Only approved engine contract fields can opt a new execution into Wave2 behavior. */
export interface ExecutionFeatureOptions {
  manufacturerNetworkRevision?: ManufacturerNetworkRevision;
  deliveryTarget?: DiscoveryDeliveryTarget;
  resumeRunId?: string;
}

/** Legacy bodies retain their exact shape; options cannot overwrite the user's attempt. */
export function buildExecutionBody(attemptId?: string, options?: ExecutionFeatureOptions) {
  const revision = options?.manufacturerNetworkRevision;
  return {
    ...(attemptId ? { attemptId } : {}),
    ...(revision === undefined ? {} : { manufacturerNetworkRevision: revision }),
    ...(options?.deliveryTarget === undefined ? {} : { deliveryTarget: options.deliveryTarget }),
    ...(options?.resumeRunId === undefined ? {} : { resumeRunId: options.resumeRunId }),
  };
}

/** Confirmation-bound bodies are only used by the managed task endpoint. */
export function buildManagedExecutionBody(
  attemptId: string,
  confirmationId: NonNullable<components['schemas']['ExecuteQueryPlanDto']['confirmationId']>,
  options?: ExecutionFeatureOptions,
) {
  return { ...buildExecutionBody(attemptId, options), attemptId, confirmationId };
}
