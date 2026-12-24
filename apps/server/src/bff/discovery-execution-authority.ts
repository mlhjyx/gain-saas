import type { Prisma } from '@prisma/client';
import { followupUuid } from '../followup/delivery-projection.js';
import { acceptanceAction, reconciler } from './discovery-dispatch-state.js';
import { personalAuthorityCurrent } from '../tenant/personal-authority.js';

// A different attempt must not renew a personal confirmation. SaaS knows
// when it first allocated the confirmation, not when the engine issued it.
export async function discoveryExecutionCurrent(tx: Prisma.TransactionClient, binding: {
  workspaceId: string; requestedBy: string; planId: string | null;
} & ({ createdAt: Date; confirmationId?: string } |
  { newAllocation: true; confirmationId: string }), requireAdmin = false) {
  const { workspaceId, requestedBy, planId, confirmationId } = binding;
  let since = 'createdAt' in binding ? binding.createdAt : null;
  if (confirmationId !== undefined) {
    if (!followupUuid(confirmationId) || !followupUuid(planId)) return false;
    const [first] = await tx.$queryRaw<Array<{ actor: string; allocated: Date }>>`
      SELECT requested_by AS actor, created_at AS allocated
      FROM public.task_run
      WHERE workspace_id=${workspaceId}::uuid AND plan_id=${planId}::uuid
        AND lower(dispatch_snapshot#>>'{body,confirmationId}')=${confirmationId.toLowerCase()}
      ORDER BY created_at, id LIMIT 1`;
    // Only a first allocation can have no local history. Its actor is
    // locked by the caller after checking the engine execution preview.
    if (!first) return 'newAllocation' in binding && !requireAdmin;
    if (first.actor !== requestedBy) return false;
    since = first.allocated;
  }
  if (!since) return false;
  return personalAuthorityCurrent(tx, workspaceId, requestedBy, since, requireAdmin);
}

const standalonePrefix = 'discovery.generic:';
export const standaloneScope = (planId: string) => standalonePrefix + planId.toLowerCase();

// Cancellation is a new action. Until there is an independent transfer grant,
// a different employee cannot stop a run bound to the original requester.
// Standalone legacy engine runs have no SaaS task; preserve their existing
// entry point only outside the managed rollout.
export async function canStopTaskRun(tx:Prisma.TransactionClient, workspaceId:string, userId:string,
  engineRunId:string, strict:boolean):Promise<boolean> {
  const id = followupUuid(engineRunId);
  if (!id) return false;
  // One snapshot covers the 202 receipt, an early event and the final link.
  // A pending or conflicting link is never a standalone legacy run. Even the
  // requester must wait for reconciliation before acting on an unbound id.
  const [run] = await tx.$queryRaw<Array<{
    requestedBy: string | null; createdAt: Date; trigger: string; unresolved: boolean;
  }>>`
    SELECT coalesce(r.requested_by::text, g.actor) AS "requestedBy",
      coalesce(r.created_at, g.issued) AS "createdAt",
      CASE WHEN g.actor IS NOT NULL THEN 'standalone' ELSE r.trigger END AS trigger,
      (g.matches > 1 OR (g.matches > 0 AND r.id IS NOT NULL) OR EXISTS (
        SELECT FROM public.task_run c
        WHERE c.workspace_id = target.ws AND c.dispatch_candidate_run_id = target.run_id
          AND c.id IS DISTINCT FROM r.id
      ) OR EXISTS (
        SELECT FROM public.audit_log a
        WHERE a.workspace_id = target.ws AND a.realm = 'service'
          AND a.actor_id = ${reconciler} AND a.action = ${acceptanceAction}
          AND lower(a.detail->>'runId') = target.run_id::text
          AND (r.id IS NULL OR a.target IS DISTINCT FROM r.id::text)
      ) OR (r.dispatch_candidate_run_id IS NOT NULL AND r.dispatch_candidate_run_id <> target.run_id))
      AS unresolved
    FROM (VALUES (${workspaceId}::uuid, ${id}::uuid)) target(ws,run_id)
    LEFT JOIN public.task_run r ON r.workspace_id = target.ws AND r.engine_run_id = target.run_id
    LEFT JOIN LATERAL (
      SELECT count(*) AS matches, min(i.response_body->>'requestedBy') AS actor, min(i.created_at) AS issued
      FROM public.idempotency_record i
      WHERE i.workspace_id=target.ws AND starts_with(i.scope, ${standalonePrefix})
        AND i.response_status=202 AND i.response_body#>>'{data,runId}'=target.run_id::text
    ) g ON true`;
  if (!run || run.unresolved !== false) return false;
  if (run.requestedBy === null) return !strict;
  if ((run.trigger !== 'manual' && (strict || run.trigger !== 'standalone')) || run.requestedBy !== userId) return false;
  return personalAuthorityCurrent(tx,workspaceId,userId,run.createdAt);
}
