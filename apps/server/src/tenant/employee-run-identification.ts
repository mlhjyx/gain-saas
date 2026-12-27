import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { acceptanceAction, reconciler } from '../bff/discovery-dispatch-state.js';
import { durableRejectionCodes } from '../shared/http-error.js';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { employeeDiscoveryEvidenceReady } from './employee-discovery-authority.js';
import { rejectOrganization } from './employee-organization-access.js';
import { withEmployeePauseSnapshot, type RecordedPause } from './employee-pause-boundary.js';
import { employeeStatusBinding } from './employee-status.js';
import { taskRunEvidenceProjection, taskRunProjection } from './employee-task-access.js';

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
async function attemptsForSubject(tx: Tx, userId: string, { workspaceId, limit, after }: Scope,
  history = false, only?: string) {
  // The unbound response id is a collision check only. Never return it to
  // the caller or use it to infer admission from a matching plan or event.
  const candidate = history
    ? Prisma.sql`coalesce(r.dispatch_candidate_run_id,fact.provisional_run_id)`
    : Prisma.sql`r.dispatch_candidate_run_id`;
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
        ${only ? Prisma.sql`AND r.id=${only}::uuid` : Prisma.empty}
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
          OR other.dispatch_candidate_run_id IN (r.engine_run_id,${candidate})
          OR other.engine_run_id=${candidate}
          OR (lower(other.dispatch_snapshot#>>'{body,confirmationId}')=r.confirmation AND
            (other.requested_by<>r.requested_by OR other.plan_id IS DISTINCT FROM r.plan_id
             OR lower(other.dispatch_snapshot->>'planIcpId') IS DISTINCT FROM r.profile))))
      OR EXISTS (
        SELECT FROM public.audit_log a
        WHERE a.workspace_id=r.workspace_id AND a.realm='service' AND a.actor_id=${reconciler}
          AND a.action IN (${acceptanceAction},'discovery.dispatch.late_accepted')
          AND lower(a.detail->>'runId') IN (r.engine_run_id::text,${candidate}::text)
          AND a.target IS DISTINCT FROM r.id::text)
      OR EXISTS (
        SELECT FROM public.idempotency_record i
        WHERE i.workspace_id=r.workspace_id AND starts_with(i.scope,'discovery.generic:')
          AND i.response_status=202
          AND lower(i.response_body#>>'{data,runId}') IN (r.engine_run_id::text,${candidate}::text))
      AS conflict
    FROM attempts r
    JOIN (${history ? taskRunEvidenceProjection : taskRunProjection}) fact ON fact.id=r.id AND fact.task_id=r.task_id
    LEFT JOIN public.acquisition_task t ON t.workspace_id=r.workspace_id AND t.id=r.task_id
    LEFT JOIN public.discovery_run_link l ON l.workspace_id=r.workspace_id AND l.run_id=r.engine_run_id
    ORDER BY r.id`;
}

// Same facts and conflict checks as the historical reader, with an additional
// positive pre-pause continuity observation. This internal binding never
// goes to the caller of inspectEmployeeRunPeriod or to a customer response.
export async function employeeProtectionBinding(
  db: PrismaService, hashes: IdempotencyService, input: { workspaceId: string; requestId: string; taskRunId: string },
) {
  const { workspaceId, requestId, taskRunId } = input;
  const result = await withEmployeePauseSnapshot(db, hashes, { workspaceId, requestId }, async (tx, pause, role, total) => {
    if (!await employeeDiscoveryEvidenceReady(tx, workspaceId, 'history')) return null;
    const rows = await attemptsForSubject(tx, pause.userId, { workspaceId, requestId, limit: 1 }, true, taskRunId);
    if (rows.length !== 1) return null;
    const periods = await readPeriods(tx, pause, role, total, rows);
    if (periods.length !== 1 || periods[0].id !== taskRunId) return null;
    const effective = inspectAttempt(rows[0], periods[0], pause.pauseOrdinal);
    if (effective.period !== 'same' || !['accepted', 'lateAccepted'].includes(effective.admission)) return null;
    // compare at PostgreSQL precision. An older pause or an interrupted
    // assignment cannot acquire evidence by looking at today's active user.
    const [original] = await tx.$queryRaw<Array<{
      confirmationAttemptId: string; employeeEvidenceRef: string; confirmationId: string;
      planId: string; icpId: string; taskId: string; attemptId: string; requestSha256: string; runId: string;
    }>>`
      SELECT c.confirmation_attempt_id AS "confirmationAttemptId", e.reference AS "employeeEvidenceRef",
        e.confirmation_id AS "confirmationId", e.plan_id AS "planId", e.plan_icp_id AS "icpId",
        e.task_id AS "taskId", e.attempt_key AS "attemptId", e.engine_request_sha256 AS "requestSha256",
        r.engine_run_id AS "runId"
      FROM public.employee_operation op
      JOIN public.employee_discovery_run e ON e.workspace_id=op.workspace_id AND e.membership_id=op.membership_id
      JOIN public.employee_discovery_confirmation c ON c.workspace_id=e.workspace_id AND c.reference=e.reference
      JOIN public.task_run r ON r.workspace_id=e.workspace_id AND r.id=e.task_run_id
      WHERE op.workspace_id=${workspaceId}::uuid AND op.request_id=${requestId}::uuid AND op.action='pause'
        AND e.task_run_id=${taskRunId}::uuid AND r.engine_run_id IS NOT NULL
        AND op.discovery_authority_after IS NOT NULL AND isfinite(op.discovery_authority_after)
        AND op.discovery_authority_after<c.recorded_at AND c.recorded_at<=e.recorded_at AND e.recorded_at<=op.created_at
        AND NOT EXISTS (SELECT FROM public.workspace_employee_policy WHERE workspace_id=op.workspace_id)
        AND NOT EXISTS (SELECT FROM public.enterprise_owner_activation WHERE workspace_id=op.workspace_id)
        AND NOT EXISTS (SELECT FROM public.employee_organization_decision WHERE workspace_id=op.workspace_id)
        AND NOT EXISTS (SELECT FROM public.employee_task_responsibility t
          WHERE t.workspace_id=op.workspace_id AND t.task_id=r.task_id)`;
    return original ? { ...original, taskRunId, pauseRequestId: requestId, pauseOrdinal: pause.pauseOrdinal,
      membershipId: pause.membershipId, requestedBy: pause.userId } : null;
  });
  return result && 'runId' in result ? result : null;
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

type PeriodEvidence = { id: string; count: number | null; conflict: boolean };
type PeriodItem = {
  taskRunId: string;
  period: 'same' | 'other' | 'unverified';
  admission: 'accepted' | 'lateAccepted' | 'notSent' | 'rejected' | 'pending' | 'conflict';
};

// Inspect only the bounded page, without filtering out older runs or
// locally blocked attempts. The digest alone omits the confirmation and ICP.
async function readPeriods(tx: Tx, pause: RecordedPause, role: string, total: number, page: Evidence[]) {
  if (!page.length) return [];
  const ids = page.map(row => Prisma.sql`${row.id}::uuid`);
  return tx.$queryRaw<PeriodEvidence[]>`
    SELECT r.id,
      CASE WHEN e.membership_id=${pause.membershipId}::uuid AND e.role=${role}
        AND e.subject_binding=${pause.subjectBinding} AND e.pause_count BETWEEN 0 AND ${total}
        THEN e.pause_count END AS count,
      (e.task_run_id IS NOT NULL AND (
        r.dispatch_state IS NULL OR c.reference IS NULL
        OR (e.task_id,e.plan_id,e.attempt_key,e.engine_request_sha256,e.user_id)
          IS DISTINCT FROM (r.task_id,r.plan_id,r.attempt_key,r.engine_request_sha256,r.requested_by)
        OR e.confirmation_id::text IS DISTINCT FROM lower(r.dispatch_snapshot#>>'{body,confirmationId}')
        OR e.plan_icp_id::text IS DISTINCT FROM lower(r.dispatch_snapshot->>'planIcpId')
        OR (c.plan_id,c.membership_id,c.user_id,c.role,c.subject_binding,c.pause_count)
          IS DISTINCT FROM (e.plan_id,e.membership_id,e.user_id,e.role,e.subject_binding,e.pause_count)
        OR c.recorded_at>e.recorded_at
        OR EXISTS (
          SELECT FROM public.employee_discovery_run other WHERE other.workspace_id=r.workspace_id
            AND ((other.reference=e.reference AND
              (other.confirmation_id<>e.confirmation_id OR other.plan_icp_id<>e.plan_icp_id))
              OR (other.confirmation_id=e.confirmation_id AND other.reference<>e.reference)))
      )) AS conflict
    FROM public.task_run r
    LEFT JOIN public.employee_discovery_run e ON e.workspace_id=r.workspace_id AND e.task_run_id=r.id
    LEFT JOIN public.employee_discovery_confirmation c ON c.workspace_id=r.workspace_id AND c.reference=e.reference
    WHERE r.workspace_id=${pause.workspaceId}::uuid AND r.requested_by=${pause.userId}::uuid
      AND r.trigger='manual' AND r.id IN (${Prisma.join(ids)})`;
}

function inspectAttempt(row: Evidence, original: PeriodEvidence, ordinal: number): PeriodItem {
  const taskRunId = row.id;
  const admission = row.admission;
  const accepted = admission === 'accepted' || admission === 'lateAccepted';
  if (row.conflict || original.conflict || admission === 'conflict' || (row.managed && accepted && !row.linked)) {
    return { taskRunId, period: 'unverified', admission: 'conflict' };
  }
  const period = original.count === null ? 'unverified' : original.count === ordinal - 1 ? 'same' : 'other';
  // A missing receipt or an uncertain rejection cannot prove non-admission.
  if (row.state && (admission === 'notSent' || (admission === 'rejected' && row.rejected))) {
    return { taskRunId, period, admission };
  }
  if (row.state && row.managed && row.linked && accepted) {
    return { taskRunId, period, admission };
  }
  return { taskRunId, period, admission: 'pending' };
}

// Internal local facts only. A period match proves neither continuous
// personal authority nor a right to stop, resume or read the investigation.
export async function inspectEmployeeRunPeriod(db: PrismaService, hashes: IdempotencyService, input: unknown) {
  const unknown = { decision: 'unverified', coverage: 'unverified', inFlight: 'unverified', items: [], next: null } as const;
  const parsed = scope.safeParse(input);
  if (!parsed.success) return unknown;
  const { workspaceId, requestId, limit, after } = parsed.data;
  const result = await withEmployeePauseSnapshot(db, hashes, { workspaceId, requestId }, async (tx, pause, role, total) => {
    if (!await employeeDiscoveryEvidenceReady(tx, workspaceId, 'history')) return unknown;
    const rows = await attemptsForSubject(tx, pause.userId, parsed.data, true);
    const page = rows.slice(0, limit);
    const periods = await readPeriods(tx, pause, role, total, page);
    const byId = new Map(periods.map(item => [item.id, item]));
    if (byId.size !== page.length || page.some(row => !byId.has(row.id))) return unknown;
    const more = rows.length > limit;
    return {
      decision: 'identified', coverage: more || after ? 'partial' : 'snapshot', inFlight: 'unverified',
      items: page.map(row => inspectAttempt(row, byId.get(row.id)!, pause.pauseOrdinal)),
      next: more ? page[page.length - 1].id : null,
    } as const;
  });
  return result.decision === 'identified' ? result : unknown;
}
