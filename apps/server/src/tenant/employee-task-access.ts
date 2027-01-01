import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { DISCOVERY_DELIVERY_MODES, DISCOVERY_DELIVERY_TARGETS } from '@gain-saas/shared';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { acceptanceAction, reconciler, terminal, UUID } from '../bff/discovery-dispatch-state.js';
import { durableRejectionCodes } from '../shared/http-error.js';
import { employeeTaskSchemaReady } from '../shared/prisma.service.js';
import type { AppConfig } from '../config/configuration.js';
import { currentShares, sharedRead, type SharedRead } from './employee-shared-reads.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
const errorStatus = {
  VALIDATION_ERROR: 400,
  AUTH_REQUIRED: 401,
  COMPANY_ACCESS_PENDING: 403,
  TASK_ACTION_DENIED: 403,
  NOT_FOUND: 404,
  TASK_VIEW_CHANGED: 409,
  TASK_READ_UNAVAILABLE: 503,
} as const;
export class TaskReadError extends HttpException {
  constructor(readonly reason: keyof typeof errorStatus) {
    super({ error: { code: reason } }, errorStatus[reason]);
  }
}
export function rejectTask(code: keyof typeof errorStatus): never {
  throw new TaskReadError(code);
}

export function taskDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export const taskId = z.string().regex(UUID).refine((id) => id === id.toLowerCase());
export const taskStatus = z.enum(['active', 'paused', 'archived']);
export const admission = z.enum([
  'accepted',
  'pending',
  'notSent',
  'rejected',
  'legacyLinked',
  'historicalUnknown',
  'abandonedUnverified',
  'lateAccepted',
]);
const paging = {
  limit: z.string().regex(/^(?:[1-9]|[1-9][0-9]|100)$/u).transform(Number).default(20),
  cursor: z.string().min(1).max(2048).optional(),
};
export const taskQuery = z.strictObject({
  q: z.string().trim().min(1).max(100).refine((q) => !q.includes('\0')).optional(),
  status: taskStatus.optional(),
  ...paging,
});
export const runQuery = z.strictObject({ admission: admission.optional(), ...paging });
export type TaskIntent =
  | { action: 'task.list'; filters: z.infer<typeof taskQuery> }
  | { action: 'task.detail'; taskId: string }
  | { action: 'run.list'; taskId: string; filters: z.infer<typeof runQuery> }
  | { action: 'run.detail'; taskId: string; taskRunId: string };

type Grant = {
  id: string;
  action: 'task.read' | 'run.read';
  scope: 'self' | 'enterprise';
  expiresAt: Date;
};
type Identity = {
  membershipId: string;
  enterpriseId: string;
  sessionRef: string;
  expiresAt: Date;
  position: string;
  ownerId: string;
  continuity: string;
};
export type TaskAccess = {
  workspaceId: string;
  identity: Identity;
  task?: Grant;
  run?: Grant;
  needsRun: boolean;
  shared?: SharedRead;
  authorityRef: string;
  sessionDeadline: number;
  grantDeadline: number;
};

export function taskRequestDeadline(who: TenantRequestContext) {
  const { exp, initialExp = exp } = who;
  if (
    !who.jti ||
    !taskId.safeParse(who.workspaceId).success ||
    !taskId.safeParse(who.userId).success ||
    !Number.isSafeInteger(exp) ||
    !Number.isSafeInteger(initialExp) ||
    Math.min(exp, initialExp) * 1000 <= Date.now()
  )
    rejectTask('AUTH_REQUIRED');
  return Math.min(exp, initialExp) * 1000;
}

export function checkDeadline(access: TaskAccess) {
  if (access.sessionDeadline <= Date.now()) rejectTask('AUTH_REQUIRED');
  if (access.grantDeadline <= Date.now()) rejectTask('TASK_ACTION_DENIED');
}

// app_employee_authority checks the original activation and approved intake.
// Resolve today's owner separately because a handover preserves that origin.
export function operatingAuthority(workspaceId: string) {
  return Prisma.sql`
    SELECT a.owner_id,a.seat_limit,e.id AS enterprise_id,e.workspace_id
    FROM public.app_employee_authority() a
    JOIN public.enterprise e ON e.workspace_id=${workspaceId}::uuid AND e.owner_membership_id=a.owner_id
    JOIN public.membership owner ON owner.workspace_id=e.workspace_id AND owner.id=a.owner_id
    WHERE e.verification_status='verified' AND public.app_employee_undisputed()
      AND owner.status='active' AND owner.role='admin'
      AND public.app_can_login_workspace(owner.user_id,e.workspace_id)
      AND a.seat_limit >= (SELECT count(*) FROM public.membership n WHERE n.workspace_id=e.workspace_id
        AND n.status NOT IN ('left','removed','departed','cancelled'))`;
}

// Follow the existing approval -> workspace -> member -> session lock order.
// The two passes never share a transaction or a caller's earlier snapshot.
export async function taskAccess(
  tx: Tx,
  who: TenantRequestContext | (Pick<TenantRequestContext,'workspaceId'|'userId'|'role'|'position'> & {sessionRef:string}),
  intent: TaskIntent,
  deadline: number,
  config?: AppConfig,
): Promise<TaskAccess> {
  const { workspaceId, userId } = who;
  if (deadline <= Date.now()) rejectTask('AUTH_REQUIRED');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'), hashtext(${workspaceId}))`;
  if (!(await employeeTaskSchemaReady(tx))) rejectTask('TASK_READ_UNAVAILABLE');
  const [member] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM public.membership m
    JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE w.id=${workspaceId}::uuid AND m.user_id=${userId}::uuid AND m.role=${who.role}
      AND m.status='active' AND u.status='active' AND w.status='ACTIVE'
      AND w.onboarding_completed_at IS NOT NULL AND w.onboarding_company_id IS NOT NULL
      AND public.app_can_login_workspace(m.user_id,w.id)
    FOR SHARE OF m,u,w`;
  if (!member) rejectTask('TASK_ACTION_DENIED');
  const [session] = await tx.$queryRaw<Array<{ sessionRef: string; expiresAt: Date }>>`
    SELECT s.id AS "sessionRef",s.expires_at AT TIME ZONE 'UTC' AS "expiresAt"
    FROM public.session s
    JOIN public.membership m ON m.workspace_id=s.workspace_id AND m.id=${member.id}::uuid
    JOIN public.workspace w ON w.id=m.workspace_id
    JOIN public.users u ON u.id=m.user_id
    WHERE s.realm='tenant' AND s.subject_type='user' AND s.subject_id=${userId}
      AND s.workspace_id=${workspaceId}::uuid AND s.revoked_at IS NULL
      AND ${'sessionRef' in who ? Prisma.sql`s.id=${who.sessionRef}::uuid` : Prisma.sql`s.jti=${who.jti}`}
      AND s.expires_at AT TIME ZONE 'UTC'>clock_timestamp()
      AND ${deadline}::bigint>extract(epoch FROM clock_timestamp())*1000
      AND (m.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>m.personal_authority_after)
      AND (u.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>u.personal_authority_after)
      AND (w.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>w.personal_authority_after)
    FOR SHARE OF s`;
  if (!session) rejectTask('AUTH_REQUIRED');

  const [current] = await tx.$queryRaw<Array<Omit<Identity, 'sessionRef' | 'expiresAt'>>>`
    SELECT m.id AS "membershipId",a.enterprise_id AS "enterpriseId",a.owner_id AS "ownerId",
      CASE WHEN a.owner_id=m.id THEN 'owner' ELSE m.position END AS position,
      jsonb_build_array(m.role,m.position,a.owner_id,a.seat_limit,
        extract(epoch FROM m.personal_authority_after),extract(epoch FROM u.personal_authority_after),
        extract(epoch FROM w.personal_authority_after))::text AS continuity
    FROM (${operatingAuthority(workspaceId)}) a
    JOIN public.membership m ON m.workspace_id=a.workspace_id AND m.id=${member.id}::uuid
    JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=a.workspace_id`;
  if (!current) rejectTask('COMPANY_ACCESS_PENDING');
  if (who.position && who.position !== current.position) rejectTask('TASK_ACTION_DENIED');
  const identity = { ...current, ...session };
  const needsRun = intent.action === 'run.list' || intent.action === 'run.detail';
  const grants = await tx.$queryRaw<Grant[]>`
    SELECT g.id,g.action,g.scope,g.expires_at AS "expiresAt"
    FROM public.employee_task_access g
    JOIN public.membership m ON m.workspace_id=g.workspace_id AND m.id=g.membership_id
    JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=g.workspace_id
    JOIN public.session s ON s.workspace_id=w.id AND s.id=${session.sessionRef}::uuid
    WHERE g.workspace_id=${workspaceId}::uuid AND g.membership_id=${member.id}::uuid
      AND (g.action='task.read' OR (${needsRun} AND g.action='run.read'))
      AND g.position=${current.position} AND g.revoked_at IS NULL
      AND ((m.role='admin' AND g.position IN ('owner','admin'))
        OR (m.role='member' AND g.position IN ('sales','supervisor')))
      AND (g.scope='self' OR (g.scope='enterprise' AND g.position IN ('owner','admin')))
      AND g.issued_at<=clock_timestamp() AND g.expires_at>clock_timestamp()
      AND g.issued_at>coalesce(m.personal_authority_after,m.created_at AT TIME ZONE 'UTC')
      AND (u.personal_authority_after IS NULL OR g.issued_at>u.personal_authority_after)
      AND (w.personal_authority_after IS NULL OR g.issued_at>w.personal_authority_after)
      AND NOT EXISTS (SELECT FROM public.employee_operation op
        WHERE op.workspace_id=g.workspace_id AND op.membership_id=m.id
          AND op.action IN ('pause','resume','assign') AND op.created_at>=g.issued_at)
      AND NOT EXISTS (SELECT FROM public.employee_task_access prior
        WHERE prior.workspace_id=g.workspace_id AND prior.membership_id=m.id AND prior.action=g.action
          AND prior.revoked_at>=s.created_at AT TIME ZONE 'UTC')
    ORDER BY g.action`;
  const task = grants.find((grant) => grant.action === 'task.read');
  const run = grants.find((grant) => grant.action === 'run.read');
  if (new Set(grants.map(g => g.action)).size !== grants.length) rejectTask('TASK_ACTION_DENIED');
  const direct = !!task && (!needsRun || !!run);
  const shared = await sharedRead(tx, config, workspaceId, member.id, needsRun ? 'run.read' : 'task.read',
    () => rejectTask('TASK_READ_UNAVAILABLE'));
  if (!direct && !shared) rejectTask('TASK_ACTION_DENIED');
  const used = direct ? grants : [];
  const access = {
    workspaceId, identity, task: direct ? task : undefined, run: direct ? run : undefined, needsRun, shared,
    authorityRef: taskDigest([workspaceId, userId, current, used, ...(shared ? [shared.revision] : [])]),
    sessionDeadline: Math.min(deadline, session.expiresAt.getTime()),
    grantDeadline: Math.min(shared?.deadline ?? Infinity, ...used.map((grant) => grant.expiresAt.getTime())),
  };
  checkDeadline(access);
  return access;
}

// A retained assignment is not sufficient: both the employee and the current
// responsible party must still be able to conduct business in this company.
export function visibleTasks(access: TaskAccess, intent: TaskIntent) {
  const { workspaceId, identity, task, run, shared } = access;
  const direct = !task ? Prisma.sql`false` : task.scope === 'self' || run?.scope === 'self'
    ? Prisma.sql`r.owner_membership_id=${identity.membershipId}::uuid` : Prisma.sql`true`;
  const lookback = run?.scope === 'enterprise' ? Prisma.sql`NULL::timestamptz` : Prisma.sql`r.lookback_from`;
  return Prisma.sql`
    SELECT t.id,t.workspace_id,t.status,t.created_at,
      '获客任务 ' || right(t.id::text,8) AS label,
      ${shared ? Prisma.sql`CASE WHEN ${direct} THEN ${lookback} ELSE greatest(r.lookback_from, delegated.since) END`
        : lookback} AS lookback_from,
      jsonb_build_array(t.id,r.id,r.version,r.owner_membership_id,
        extract(epoch FROM r.lookback_from),extract(epoch FROM r.accepted_at)) AS responsibility
    FROM public.employee_task_responsibility r
    JOIN public.acquisition_task t ON t.workspace_id=r.workspace_id AND t.id=r.task_id
    JOIN public.membership m ON m.workspace_id=r.workspace_id AND m.id=r.owner_membership_id
    JOIN public.users u ON u.id=m.user_id
    ${shared ? Prisma.sql`LEFT JOIN (${currentShares(shared)}) delegated
      ON delegated.resource_id=t.id AND delegated.owner_id=m.id` : Prisma.empty}
    WHERE r.workspace_id=${workspaceId}::uuid AND r.ended_at IS NULL
      AND r.accepted_at<=statement_timestamp() AND r.lookback_from<=r.accepted_at
      AND r.lookback_from>=t.created_at AT TIME ZONE 'UTC'
      AND m.status='active' AND u.status='active' AND public.app_can_login_workspace(m.user_id,m.workspace_id)
      AND ((m.role='admin' AND (m.id=${identity.ownerId}::uuid OR m.position='admin'))
        OR (m.role='member' AND m.position IN ('sales','supervisor')))
      AND (${direct} ${shared ? Prisma.sql`OR delegated.resource_id IS NOT NULL` : Prisma.empty})
      ${'taskId' in intent ? Prisma.sql`AND t.id=${intent.taskId}::uuid` : Prisma.empty}`;
}

// Match engineDigest's frozen tuple, including its older seven-element form.
// Its fields are constrained UUIDs, revision names and delivery targets, so
// the only spaces in the JSON array are PostgreSQL's separator spaces.
const frozenDigest = Prisma.sql`
  encode(sha256(convert_to(replace((
    jsonb_build_array(lower(s->>'workspaceId'),s->>'requestedBy',s->>'planId',
      lower(coalesce(s#>>'{body,attemptId}',s#>>'{body,taskRef,taskRunId}')),
      s#>>'{body,taskRef,taskId}',s#>>'{body,taskRef,taskRunId}',s#>>'{body,manufacturerNetworkRevision}')
    || CASE WHEN (s->'body') ?| ARRAY['deliveryMode','mandateVersion']
      THEN jsonb_build_array('canonical-v2',coalesce(s#>'{body,deliveryTarget}','100'::jsonb),
        lower(s#>>'{body,resumeRunId}'),s#>>'{body,deliveryMode}',s#>'{body,mandateVersion}',
        CASE WHEN (s->'body') ? 'resumeRunId' THEN 'CONTINUATION' END)
      WHEN (s->'body') ?| ARRAY['deliveryTarget','resumeRunId']
      THEN jsonb_build_array(s#>'{body,deliveryTarget}',lower(s#>>'{body,resumeRunId}'))
      ELSE '[]'::jsonb END
  )::text,', ',','),'UTF8')),'hex')`;

const frozenMatches = Prisma.sql`
  plan_id IS NOT NULL AND attempt_key IS NOT NULL
  AND jsonb_typeof(s->'body')='object' AND jsonb_typeof(s#>'{body,taskRef}')='object'
  AND lower(s->>'workspaceId')=workspace_id::text AND lower(s->>'requestedBy')=requested_by::text
  AND lower(s->>'planId')=plan_id::text AND lower(s#>>'{body,taskRef,taskId}')=task_id::text
  AND lower(s#>>'{body,taskRef,taskRunId}')=id::text
  AND (NOT ((s->'body') ? 'attemptId') OR lower(s#>>'{body,attemptId}')=attempt_key::text)
  AND (NOT ((s->'body') ? 'manufacturerNetworkRevision')
    OR s#>>'{body,manufacturerNetworkRevision}' IN ('manufacturer-network/v1','manufacturer-network/v2'))
  AND (NOT ((s->'body') ? 'deliveryTarget')
    OR ${JSON.stringify([...DISCOVERY_DELIVERY_TARGETS, 1000])}::jsonb @> jsonb_build_array(s#>'{body,deliveryTarget}'))
  AND (NOT ((s->'body') ? 'deliveryMode') OR s#>>'{body,deliveryMode}' IN (${Prisma.join([...DISCOVERY_DELIVERY_MODES])}))
  AND (NOT ((s->'body') ? 'mandateVersion') OR
    (jsonb_typeof(s#>'{body,mandateVersion}') = 'number' AND s#>>'{body,mandateVersion}' ~ '^[1-9][0-9]{0,9}$'
      AND s#>'{body,mandateVersion}' <= '2147483647'::jsonb))
  AND (NOT ((s->'body') ? 'resumeRunId') OR s#>>'{body,resumeRunId}' ~* ${UUID.source})
  AND ((NOT (s ? 'planIcpId') AND NOT ((s->'body') ? 'confirmationId'))
    OR (s->>'planIcpId' ~* ${UUID.source} AND s#>>'{body,confirmationId}' ~* ${UUID.source}
      AND lower(s#>>'{body,attemptId}')=attempt_key::text))
  AND engine_request_sha256=${frozenDigest}`;

const ended = Prisma.join([...terminal]);
const blocked = 'MANUFACTURER_NETWORK_NOT_AVAILABLE';
const lateRejected = 'discovery.dispatch.late_rejected';
const lateAccepted = 'discovery.dispatch.late_accepted';
const notSent = 'discovery.dispatch.not_sent';

// The caller materializes only attempts under an authorized parent and
// lookback. Aggregate matching evidence once for that set. No audit text,
// native run IDs or dispatch metadata are returned to the application.
const projectRuns = (conflict: 'pending' | 'conflict') => Prisma.sql`
  WITH evidence AS (
    SELECT r.workspace_id,r.id,
      bool_or(a.action=${acceptanceAction}) AS receipt,
      bool_or(a.action=${lateAccepted}) AS late_receipt,
      bool_or(a.action=${lateRejected}) AS late_rejection,
      min(lower(a.detail->>'runId')) FILTER (WHERE a.action=${acceptanceAction}) AS response_run_id,
      bool_and((a.detail->>'redacted' IS DISTINCT FROM 'true'
        AND (lower(a.detail->>'runId')=r.engine_run_id::text OR (
          -- The sender stores its 202 before the outcome lookup binds the run.
          -- A late admission is committed with the binding, never on its own.
          r.engine_run_id IS NULL AND a.action=${acceptanceAction}
          AND r.dispatch_state IN ('DISPATCHING','VERIFYING','REVIEW','ABANDONED_UNVERIFIED')
          AND a.detail->>'runId' ~* ${UUID.source}
          AND (r.dispatch_candidate_run_id IS NULL OR lower(a.detail->>'runId')=r.dispatch_candidate_run_id::text)
          AND (r.dispatch_candidate_event_id IS NULL OR r.dispatch_candidate_run_id IS NOT NULL)))
        AND (a.action=${lateAccepted} OR a.detail->>'status' IN
          ('QUEUED','RUNNING','QUICK','DEEP','FINALIZING',${ended}))) IS TRUE)
        FILTER (WHERE a.action IN (${acceptanceAction},${lateAccepted})) AS receipt_matches,
      count(DISTINCT (lower(a.detail->>'runId'),a.detail->>'status'))
        FILTER (WHERE a.action=${acceptanceAction}) AS receipt_variants,
      bool_and((a.detail->>'redacted' IS DISTINCT FROM 'true'
        AND a.detail->>'code' IN (${Prisma.join([...durableRejectionCodes])})) IS TRUE)
        FILTER (WHERE a.action=${lateRejected}) AS valid_late_rejection,
      count(DISTINCT a.detail->>'code') FILTER (WHERE a.action=${lateRejected}) AS rejection_variants,
      bool_and((r.dispatch_resume_key IS NULL AND a.detail->'resumed'='false'::jsonb
        AND a.detail->>'redacted' IS DISTINCT FROM 'true'
        AND r.dispatch_version>0 AND a.detail->'dispatchVersion'=to_jsonb(r.dispatch_version::bigint-1)
        AND a.detail->>'reason' ~ '^[A-Z][A-Z0-9_]{1,79}$'
        AND a.detail->>'reason'=CASE
          WHEN r.dispatch_state='REVIEW' AND r.dispatch_error='AUTH_REJECTED' THEN 'FORBIDDEN'
          ELSE r.dispatch_error END) IS TRUE)
        FILTER (WHERE a.action=${notSent}) AS strict_not_sent
    FROM attempts r
    JOIN public.audit_log a ON a.workspace_id=r.workspace_id AND a.target=r.id::text
      AND ((a.realm='service' AND a.actor_id=${reconciler}
          AND a.action IN (${acceptanceAction},${lateAccepted},${lateRejected}))
        OR (a.realm='tenant' AND a.actor_id=r.requested_by::text AND a.action=${notSent}))
    GROUP BY r.workspace_id,r.id
  ), facts AS (
    SELECT r.*,r.dispatch_snapshot AS s,d.late_accepted_at,d.reason AS review_reason,
      e.receipt_matches,e.receipt_variants,e.response_run_id,e.late_receipt,e.late_rejection,
      e.valid_late_rejection,e.rejection_variants,
      e.strict_not_sent AND r.dispatch_lease_until IS NULL AND r.dispatch_next_check_at IS NULL AS first_unsent,
      coalesce(e.receipt OR e.late_receipt,false) OR r.dispatch_candidate_event_id IS NOT NULL
        OR r.dispatch_candidate_run_id IS NOT NULL OR d.late_accepted_at IS NOT NULL AS admission_hint
    FROM attempts r
    LEFT JOIN public.dispatch_review d ON d.workspace_id=r.workspace_id AND d.task_run_id=r.id
    LEFT JOIN evidence e ON e.workspace_id=r.workspace_id AND e.id=r.id
  ), classified AS (
    SELECT id,task_id,created_at,status,finished_at,engine_run_id,response_run_id,
      CASE
        WHEN dispatch_error='BINDING_CONFLICT' OR review_reason='BINDING_CONFLICT'
          OR (dispatch_state IS NOT NULL AND (${frozenMatches}) IS NOT TRUE)
          OR (dispatch_state IS NULL AND (s IS NOT NULL OR engine_request_sha256 IS NOT NULL))
          OR (dispatch_state IS DISTINCT FROM 'REJECTED' AND dispatch_rejection_details IS NOT NULL)
          OR (engine_run_id IS NOT NULL AND (engine_run_id::text !~* ${UUID.source}
            OR (dispatch_candidate_run_id IS NOT NULL AND dispatch_candidate_run_id<>engine_run_id)
            OR (dispatch_candidate_event_id IS NOT NULL AND dispatch_candidate_run_id IS NULL)
            OR first_unsent OR dispatch_error IN ('LEGACY_NOT_SENT','LEGACY_REJECTED',${blocked})))
          OR receipt_matches IS FALSE OR receipt_variants>1 OR rejection_variants>1
          OR (response_run_id IS NOT NULL AND first_unsent)
          OR (late_rejection AND (admission_hint OR engine_run_id IS NOT NULL))
          OR ((late_receipt OR late_accepted_at IS NOT NULL) AND dispatch_state IS DISTINCT FROM 'LATE_ACCEPTED')
          THEN ${conflict}
        WHEN engine_run_id IS NULL AND response_run_id IS NOT NULL THEN 'pending'
        WHEN dispatch_state='LATE_ACCEPTED' THEN CASE WHEN status='CANCELLED' AND finished_at IS NOT NULL
          AND engine_run_id IS NOT NULL AND late_accepted_at IS NOT NULL THEN 'lateAccepted' ELSE 'pending' END
        WHEN dispatch_state='ABANDONED_UNVERIFIED' THEN CASE
          WHEN status IS DISTINCT FROM 'CANCELLED' OR finished_at IS NULL OR engine_run_id IS NOT NULL THEN 'pending'
          WHEN valid_late_rejection THEN 'rejected' ELSE 'abandonedUnverified' END
        WHEN dispatch_state='CONFIRMED' THEN CASE WHEN engine_run_id IS NOT NULL THEN 'accepted' ELSE 'pending' END
        WHEN dispatch_state IS NULL THEN CASE
          WHEN engine_run_id IS NOT NULL THEN 'legacyLinked'
          WHEN admission_hint OR late_rejection THEN 'pending'
          WHEN status='FAILED' AND finished_at IS NOT NULL AND dispatch_error='LEGACY_NOT_SENT' THEN 'notSent'
          WHEN status='FAILED' AND finished_at IS NOT NULL AND dispatch_error='LEGACY_REJECTED' THEN 'rejected'
          ELSE 'historicalUnknown' END
        WHEN engine_run_id IS NOT NULL OR admission_hint OR late_rejection THEN 'pending'
        WHEN dispatch_state='REVIEW' AND NOT ((s->'body') ? 'confirmationId')
          AND first_unsent THEN 'notSent'
        WHEN dispatch_state='REJECTED' AND status='FAILED' AND finished_at IS NOT NULL THEN CASE
          WHEN dispatch_error=${blocked} AND dispatch_rejection_details IS NULL THEN 'notSent'
          WHEN dispatch_error<>${blocked} AND dispatch_error ~ '^[A-Z][A-Z0-9_]{1,79}$'
            AND s ? 'planIcpId' AND dispatch_rejection_details->>'category'=dispatch_error
            AND jsonb_typeof(dispatch_rejection_details->'missingMarkets')='array'
            AND jsonb_typeof(dispatch_rejection_details->'missingSources')='array'
            AND NOT jsonb_path_exists(dispatch_rejection_details,
              'strict $.missingMarkets[*] ? (@.type() != "string" || !(@ like_regex "^[A-Z]{2}$"))','{}',true)
            AND NOT jsonb_path_exists(dispatch_rejection_details,
              'strict $.missingSources[*] ? (@.type() != "string" || !(@ like_regex "^[a-z0-9_-]{1,80}$"))','{}',true)
            THEN CASE WHEN first_unsent THEN 'notSent' ELSE 'rejected' END
          ELSE 'pending' END
        ELSE 'pending'
      END AS admission
    FROM facts
  )
  SELECT id,task_id,created_at,admission,
    ${conflict === 'conflict' ? Prisma.sql`
      CASE WHEN admission='pending' AND engine_run_id IS NULL AND response_run_id ~* ${UUID.source}
        THEN response_run_id::uuid END AS provisional_run_id,` : Prisma.empty}
    CASE WHEN admission='accepted' AND (status IN (${ended})
      OR (status IN ('QUEUED','RUNNING') AND finished_at IS NULL)) THEN status END AS run_status,
    CASE WHEN admission='accepted' AND status IN (${ended}) AND isfinite(finished_at)
      AND finished_at>=created_at THEN finished_at END AS finished_at
  FROM classified`;

// Existing consumers group contradictory evidence with unresolved receipts.
// The internal pause reader must distinguish it without exposing audit data.
export const taskRunProjection = projectRuns('pending');
export const taskRunEvidenceProjection = projectRuns('conflict');
