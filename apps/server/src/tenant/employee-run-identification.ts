import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { acceptanceAction, reconciler } from '../bff/discovery-dispatch-state.js';
import { durableRejectionCodes } from '../shared/http-error.js';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { rejectOrganization } from './employee-organization-access.js';
import { employeeStatusBinding } from './employee-status.js';
import { taskRunProjection } from './employee-task-access.js';

const uuid = z.uuid().toLowerCase();
const scope = z.strictObject({
  workspaceId: uuid, requestId: uuid, limit: z.number().int().min(1).max(100).default(50), after: uuid.optional(),
});
type Scope = z.infer<typeof scope>;
type Tx = Prisma.TransactionClient;
type Candidate = {
  taskRunId: string;
  admission: 'accepted' | 'lateAccepted' | 'pending';
  reason: 'originalAuthorityUnverified' | 'bindingUnverified' | 'outcomeUnverified' | 'legacyUnverified';
};

function unverified() {
  return {
    decision: 'unverified', coverage: 'unverified', inFlight: 'unverified',
    items: [], excluded: null, next: null,
  } as const;
}

// The employee operation identifies the subject. Audit.actor_id is the
// operator's user ID, whereas employee_operation.actor_id is a membership.
// Read the original request even after resume or a subsequent pause.
async function pauseSubject(tx: Tx, hashes: IdempotencyService, { workspaceId, requestId }: Scope) {
  type Subject = Parameters<typeof employeeStatusBinding>[2] & { binding: string; matches: boolean };
  const rows = await tx.$queryRaw<Subject[]>`
    SELECT m.id, m.user_id AS "userId", m.role, m.position, m.employee_name AS name, u.email,
      h.reference AS handover, op.subject_binding AS binding,
      a.action='enterprise.employee.paused' AND a.actor_id=actor.user_id::text AND a.target=m.id::text
        AND a.detail->>'actorMembershipId'=op.actor_id::text
        AND a.detail->>'from'='active' AND a.detail->>'to'='paused'
        AND a.detail->'position'=coalesce(to_jsonb(m.position),'null'::jsonb)
        AND a.detail->'previousPosition'=a.detail->'position'
        AND jsonb_typeof(a.detail->'reason')='string' AND length(btrim(a.detail->>'reason')) BETWEEN 1 AND 200
        AND jsonb_typeof(a.detail->'revokedSessions')='number'
        AND a.detail->>'revokedSessions' ~ '^(0|[1-9][0-9]{0,9})$'
        AND a.detail->>'redacted' IS DISTINCT FROM 'true' AS matches
    FROM public.employee_operation op
    JOIN public.membership m ON m.workspace_id=op.workspace_id AND m.id=op.membership_id
    JOIN public.membership actor ON actor.workspace_id=op.workspace_id AND actor.id=op.actor_id
    JOIN public.users u ON u.id=m.user_id
    CROSS JOIN LATERAL public.app_employee_handover(m.id) h
    JOIN public.audit_log a ON a.workspace_id=op.workspace_id AND a.realm='tenant'
      AND a.detail->>'requestId'=op.request_id::text
      AND a.action IN (
        'enterprise.employee.created','enterprise.employee.cancelled','enterprise.employee.resent',
        'enterprise.employee.paused','enterprise.employee.resumed','enterprise.employee.assigned',
        'enterprise.organization.createDepartment','enterprise.organization.disableDepartment',
        'enterprise.organization.transfer','enterprise.organization.grantScope','enterprise.organization.revokeScope')
    WHERE op.workspace_id=${workspaceId}::uuid AND op.workspace_id=public.current_workspace_id()
      AND op.request_id=${requestId}::uuid AND op.action='pause' AND isfinite(op.created_at)
      AND op.subject_binding IS NOT NULL AND op.handover_ref IS NOT DISTINCT FROM h.reference
      AND actor.user_id<>m.user_id AND op.fingerprint ~ '^[0-9a-f]{64}$'
      AND NOT EXISTS (SELECT FROM public.employee_organization_decision d
        WHERE d.workspace_id=op.workspace_id AND d.request_id=op.request_id)
    LIMIT 2`;
  // Count decisions before testing the match. A contradictory second audit
  // must not disappear behind the predicate for the expected transition.
  if (rows.length !== 1 || !rows[0].matches) return null;
  const subject = rows[0];
  return subject.binding === employeeStatusBinding(hashes, workspaceId, subject) ? subject.userId : null;
}

type Evidence = {
  id: string;
  state: string | null;
  admission: string;
  managed: boolean;
  conflict: boolean;
  linked: boolean | null;
  rejected: boolean | null;
};

// Narrow the output set first. Corroboration must still see conflicting
// attempts outside this page, including those of a different employee.
async function attemptsForSubject(tx: Tx, userId: string, { workspaceId, limit, after }: Scope) {
  return tx.$queryRaw<Evidence[]>`
    WITH attempts AS MATERIALIZED (
      SELECT r.id,r.task_id,r.workspace_id,r.requested_by,r.created_at,r.finished_at,r.status,
        r.dispatch_state,r.dispatch_snapshot,r.engine_request_sha256,r.plan_id,r.attempt_key,r.engine_run_id,
        r.dispatch_version,r.dispatch_resume_key,r.dispatch_error,r.dispatch_rejection_details,
        r.dispatch_candidate_run_id,r.dispatch_candidate_event_id,r.dispatch_lease_until,r.dispatch_next_check_at,
        r.attempt,r.rerun_of,lower(r.dispatch_snapshot#>>'{body,resumeRunId}') AS source_run,
        lower(r.dispatch_snapshot#>>'{body,confirmationId}') AS confirmation,
        lower(r.dispatch_snapshot->>'planIcpId') AS profile
      FROM public.task_run r
      WHERE r.workspace_id=${workspaceId}::uuid AND r.requested_by=${userId}::uuid AND r.trigger='manual'
        ${after ? Prisma.sql`AND r.id>${after}::uuid` : Prisma.empty}
      ORDER BY r.id LIMIT ${limit + 1}
    )
    SELECT r.id, r.dispatch_state AS state, fact.admission,
      r.confirmation IS NOT NULL AND r.profile IS NOT NULL AS managed,
      r.dispatch_state='ABANDONED_UNVERIFIED' OR r.dispatch_error IN (${Prisma.join([...durableRejectionCodes])}) AS rejected,
      l.plan_id=r.plan_id AND l.icp_id::text=r.profile AS linked,
      t.id IS NULL OR (t.icp_id IS NOT NULL AND r.profile IS NOT NULL AND t.icp_id::text<>r.profile)
      OR r.dispatch_error IS NOT DISTINCT FROM 'BINDING_CONFLICT'
      OR EXISTS (
        SELECT FROM public.dispatch_review d
        WHERE d.workspace_id=r.workspace_id AND d.task_run_id=r.id AND d.reason='BINDING_CONFLICT')
      -- A valid digest can still point at a missing or unrelated predecessor.
      -- Check the original reference, never today's latest attempt or owner.
      OR (r.source_run IS NOT NULL AND NOT EXISTS (
        SELECT FROM public.task_run prior
        WHERE prior.workspace_id=r.workspace_id AND prior.id=r.rerun_of
          AND prior.task_id=r.task_id AND prior.plan_id=r.plan_id AND prior.attempt<r.attempt
          AND prior.requested_by=r.requested_by AND prior.engine_run_id::text=r.source_run))
      OR EXISTS (
        SELECT FROM public.task_run other
        WHERE other.workspace_id=r.workspace_id AND other.id<>r.id AND (
          other.attempt_key IN (r.attempt_key,r.id) OR other.id=r.attempt_key
          OR other.dispatch_candidate_run_id IN (r.engine_run_id,r.dispatch_candidate_run_id)
          OR other.engine_run_id=r.dispatch_candidate_run_id
          OR (lower(other.dispatch_snapshot#>>'{body,confirmationId}')=r.confirmation AND
            (other.requested_by<>r.requested_by OR other.plan_id IS DISTINCT FROM r.plan_id
             OR lower(other.dispatch_snapshot->>'planIcpId') IS DISTINCT FROM r.profile))))
      OR EXISTS (
        SELECT FROM public.audit_log a
        WHERE a.workspace_id=r.workspace_id AND a.realm='service' AND a.actor_id=${reconciler}
          AND a.action IN (${acceptanceAction},'discovery.dispatch.late_accepted')
          AND lower(a.detail->>'runId') IN (r.engine_run_id::text,r.dispatch_candidate_run_id::text)
          AND a.target IS DISTINCT FROM r.id::text)
      OR EXISTS (
        SELECT FROM public.idempotency_record i
        WHERE i.workspace_id=r.workspace_id AND starts_with(i.scope,'discovery.generic:')
          AND i.response_status=202
          AND lower(i.response_body#>>'{data,runId}') IN (r.engine_run_id::text,r.dispatch_candidate_run_id::text))
      AS conflict
    FROM attempts r
    JOIN (${taskRunProjection}) fact ON fact.id=r.id AND fact.task_id=r.task_id
    LEFT JOIN public.acquisition_task t ON t.workspace_id=r.workspace_id AND t.id=r.task_id
    LEFT JOIN public.discovery_run_link l ON l.workspace_id=r.workspace_id AND l.run_id=r.engine_run_id
    ORDER BY r.id`;
}

function classify(row: Evidence): Candidate | null {
  const { id: taskRunId, admission } = row;
  const pending = (reason: Candidate['reason']): Candidate => ({ taskRunId, admission: 'pending', reason });
  if (row.conflict) return pending('bindingUnverified');
  if (!row.state) return pending('legacyUnverified');
  // A well-formed error detail alone does not turn a timeout into a refusal.
  if (admission === 'notSent' || (admission === 'rejected' && row.rejected)) return null;
  if (!row.managed) return pending('legacyUnverified');
  if (admission === 'accepted' || admission === 'lateAccepted') {
    // Even matching local facts cannot establish the original membership,
    // responsibility version, continued personal dependency or child state.
    if (!row.linked) return pending('bindingUnverified');
    return { taskRunId, admission, reason: 'originalAuthorityUnverified' };
  }
  return pending(row.state === 'CONFIRMED' || row.state === 'LATE_ACCEPTED'
    ? 'bindingUnverified' : 'outcomeUnverified');
}

// Internal evidence only. Never call this inside the pause transaction.
// Each page is a new snapshot. No page can certify that all work stopped.
export async function identifyEmployeeRuns(db: PrismaService, hashes: IdempotencyService, input: unknown) {
  const parsed = scope.safeParse(input);
  if (!parsed.success) return unverified();
  const request = parsed.data;
  return db.withWorkspace(request.workspaceId, async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const userId = await pauseSubject(tx, hashes, request);
    if (!userId) return unverified();
    const rows = await attemptsForSubject(tx, userId, request);
    const more = rows.length > request.limit;
    const page = rows.slice(0, request.limit);
    const items = page.map(classify).filter(item => item !== null);
    return {
      decision: 'identified', coverage: more || request.after ? 'partial' : 'snapshot',
      inFlight: 'unverified', items, excluded: page.length - items.length,
      next: more ? page[page.length - 1].id : null,
    } as const;
  }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    .catch(() => rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE'));
}
