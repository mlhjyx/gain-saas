import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  admission,
  checkDeadline,
  operatingAuthority,
  rejectTask,
  runQuery,
  taskAccess,
  taskDigest,
  taskId,
  taskQuery,
  TaskReadError,
  taskRequestDeadline,
  taskRunProjection,
  taskStatus,
  visibleTasks,
  type TaskAccess,
  type TaskIntent,
} from './employee-task-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
const freshRead = {
  requireTopLevel: true,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;
const cursorType = 'gain-employee-task-page+jwt';
const version = z.string().regex(/^[a-f0-9]{64}$/u);
const utc = z.iso.datetime({ precision: 3 });
const cursorClaims = z.strictObject({
  v: z.literal(1),
  binding: version,
  viewVersion: version,
  afterId: taskId,
  afterAt: utc,
  exp: z.int().positive(),
  iat: z.int().positive(),
});
type Cursor = z.infer<typeof cursorClaims>;
type DeadlineFailure = 'AUTH_REQUIRED' | 'TASK_ACTION_DENIED';

export function taskCursorKey(config: AppConfig) {
  const secret = config.EMPLOYEE_TASK_CURSOR_KEY;
  if (
    !secret ||
    secret.trim() !== secret ||
    Buffer.byteLength(secret) < 32 ||
    [
      config.EMPLOYEE_CUSTOMER_CURSOR_KEY,
      config.SESSION_SECRET,
      config.OPS_SESSION_SECRET,
      config.ENGINE_JWT_PRIVATE_KEY,
    ].includes(secret)
  )
    rejectTask('TASK_READ_UNAVAILABLE');
  return new TextEncoder().encode(secret);
}

function cursorBinding(who: TenantRequestContext, access: TaskAccess, intent: TaskIntent) {
  const { membershipId, enterpriseId, sessionRef } = access.identity;
  const task = intent.action === 'task.list' ? intent.filters : undefined;
  const run = intent.action === 'run.list' ? intent.filters : undefined;
  return taskDigest([
    1, who.workspaceId, enterpriseId, who.userId, membershipId, sessionRef, intent.action,
    'taskId' in intent ? intent.taskId : null,
    task?.q ?? null, task?.status ?? null, run?.admission ?? null,
    task?.limit ?? run?.limit, 'createdAt:desc,id:desc',
  ]);
}

export async function readTaskCursor(cursor: string, key: Uint8Array, binding: string): Promise<Cursor> {
  let payload: unknown;
  try {
    if (cursor.split('.').some((part) => Buffer.from(part, 'base64url').toString('base64url') !== part))
      rejectTask('VALIDATION_ERROR');
    ({ payload } = await jwtVerify(cursor, key, {
      algorithms: ['HS256'],
      typ: cursorType,
      clockTolerance: 0,
    }));
  } catch (error) {
    // jose raises JWTExpired only after verifying the signature. An expired
    // cursor from another session or filter is still a bad request.
    if (!(error instanceof errors.JWTExpired)) rejectTask('VALIDATION_ERROR');
    payload = error.payload;
  }
  const result = cursorClaims.safeParse(payload);
  if (!result.success) rejectTask('VALIDATION_ERROR');
  const c = result.data;
  const now = Math.floor(Date.now() / 1000);
  if (c.binding !== binding || c.iat > now || c.exp <= c.iat || c.exp - c.iat > 300)
    rejectTask('VALIDATION_ERROR');
  if (c.exp <= now) rejectTask('TASK_VIEW_CHANGED');
  return c;
}

export async function signTaskCursor(
  key: Uint8Array,
  binding: string,
  viewVersion: string,
  anchor: { id: string; createdAt: string },
  deadline: number,
  deadlineFailure: DeadlineFailure = 'AUTH_REQUIRED',
) {
  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(Math.floor(deadline / 1000), now + 300);
  // A valid millisecond deadline can leave no whole second for a cursor.
  if (exp <= now) rejectTask(deadlineFailure);
  return new SignJWT({ v: 1, binding, viewVersion, afterId: anchor.id, afterAt: anchor.createdAt })
    .setProtectedHeader({ typ: cursorType, alg: 'HS256' })
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(key);
}

const taskItem = z.strictObject({ taskId, label: z.string(), status: taskStatus, createdAt: utc });
const runItem = z.strictObject({
  taskId,
  taskRunId: taskId,
  createdAt: utc,
  admission,
  runStatus: z.enum(['QUEUED', 'RUNNING', 'DONE', 'PARTIAL', 'FAILED', 'CANCELLED']).nullable(),
  finishedAt: utc.nullable(),
});

type Page = {
  allowed: boolean;
  parent: boolean;
  asOf: Date;
  total: number;
  groups: Record<string, number>;
  items: unknown[];
  revision: string;
};

function taskRows() {
  return Prisma.sql`
    SELECT p.id,p.created_at,p.status AS bucket,
      jsonb_build_object('taskId',p.id,'label',p.label,'status',p.status,
        'createdAt',to_char(p.created_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS item
    FROM parents p`;
}

function runRows(access: TaskAccess, intent: TaskIntent) {
  return Prisma.sql`
    WITH attempts AS MATERIALIZED (
      SELECT r.id,r.task_id,r.workspace_id,r.requested_by,r.created_at,r.finished_at,r.status,
        r.dispatch_state,r.dispatch_snapshot,r.engine_request_sha256,r.plan_id,r.attempt_key,r.engine_run_id,
        r.dispatch_version,r.dispatch_resume_key,r.dispatch_error,r.dispatch_rejection_details,
        r.dispatch_candidate_run_id,r.dispatch_candidate_event_id,r.dispatch_lease_until,r.dispatch_next_check_at
      FROM parents p JOIN public.task_run r ON r.workspace_id=p.workspace_id AND r.task_id=p.id
      WHERE r.workspace_id=${access.workspaceId}::uuid
        AND (p.lookback_from IS NULL OR r.created_at AT TIME ZONE 'UTC'>=p.lookback_from)
        ${intent.action === 'run.detail' ? Prisma.sql`AND r.id=${intent.taskRunId}::uuid` : Prisma.empty}
    )
    SELECT a.id,a.created_at,a.admission AS bucket,
      jsonb_build_object('taskId',a.task_id,'taskRunId',a.id,'admission',a.admission,
        'runStatus',a.run_status,'finishedAt',to_char(a.finished_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'createdAt',to_char(a.created_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS item
    FROM (${taskRunProjection}) a`;
}

function filterRows(intent: TaskIntent) {
  if (intent.action === 'run.list' && intent.filters.admission)
    return Prisma.sql`WHERE bucket=${intent.filters.admission}`;
  if (intent.action !== 'task.list') return Prisma.empty;
  const { q, status } = intent.filters;
  return Prisma.sql`WHERE true
    ${q ? Prisma.sql`AND (id::text=${q} OR strpos(item->>'label',${q})>0)` : Prisma.empty}
    ${status ? Prisma.sql`AND bucket=${status}` : Prisma.empty}`;
}

// Recheck the exact immutable decisions in the statement which reads the
// collection. Revocation can occur without taking a workspace lock.
function currentActions(access: TaskAccess) {
  const { workspaceId, identity, task, run } = access;
  if (!task) {
    // No direct access. Every parent must match an individually delegated
    // resource in visibleTasks, even for the single-task lookup.
    return Prisma.sql`SELECT ${!!access.shared}::boolean AS allowed`;
  }
  return Prisma.sql`
    SELECT count(*)=${run ? 2 : 1} AS allowed
    FROM public.employee_task_access g
    JOIN (${operatingAuthority(workspaceId)}) a ON a.workspace_id=g.workspace_id
      AND a.owner_id=${identity.ownerId}::uuid AND a.enterprise_id=${identity.enterpriseId}::uuid
    JOIN public.membership m ON m.workspace_id=g.workspace_id AND m.id=g.membership_id
    WHERE g.workspace_id=${workspaceId}::uuid AND g.membership_id=${identity.membershipId}::uuid
      AND (g.id=${task.id}::uuid ${run ? Prisma.sql`OR g.id=${run.id}::uuid` : Prisma.empty})
      AND g.revoked_at IS NULL AND g.issued_at<=statement_timestamp() AND g.expires_at>statement_timestamp()
      AND public.app_can_login_workspace(m.user_id,m.workspace_id)
      AND NOT EXISTS (SELECT FROM public.employee_operation op WHERE op.workspace_id=g.workspace_id
        AND op.membership_id=g.membership_id AND op.action IN ('pause','resume','assign')
        AND op.created_at>=g.issued_at)`;
}

// Only a bounded page and aggregate values cross the database boundary.
// The revision includes the entire authorized view (also the off-page
// assignments and empty parent), and deliberately excludes free-form
// names, hidden attempts, unrelated permissions and the wall clock.
async function readPage(tx: Tx, access: TaskAccess, intent: TaskIntent, cursor?: Cursor) {
  const limit = 'filters' in intent ? intent.filters.limit : 1;
  const [page] = await tx.$queryRaw<Page[]>`
    WITH actions AS MATERIALIZED (${currentActions(access)}),
    parents AS MATERIALIZED (
      SELECT p.* FROM (${visibleTasks(access, intent)}) p WHERE (SELECT allowed FROM actions)
    ), visible AS MATERIALIZED (
      ${access.needsRun ? runRows(access, intent) : taskRows()}
    ), selected AS MATERIALIZED (
      SELECT * FROM visible ${filterRows(intent)}
    ), grouped AS (
      SELECT bucket,count(*)::int AS n FROM selected GROUP BY bucket
    ), page AS (
      SELECT id,created_at,item FROM selected
      ${cursor ? Prisma.sql`WHERE (created_at,id)<(${cursor.afterAt}::timestamptz AT TIME ZONE 'UTC',${cursor.afterId}::uuid)` : Prisma.empty}
      ORDER BY created_at DESC,id DESC LIMIT ${limit + 1}
    )
    SELECT (SELECT allowed FROM actions) AS allowed,EXISTS(SELECT FROM parents) AS parent,
      statement_timestamp() AS "asOf",
      coalesce((SELECT sum(n) FROM grouped),0)::int AS total,
      coalesce((SELECT jsonb_object_agg(bucket,n) FROM grouped),'{}'::jsonb) AS groups,
      coalesce((SELECT jsonb_agg(item ORDER BY created_at DESC,id DESC) FROM page),'[]'::jsonb) AS items,
      encode(sha256(convert_to(jsonb_build_array(
        (SELECT string_agg(encode(sha256(convert_to(responsibility::text,'UTF8')),'hex'),'' ORDER BY id) FROM parents),
        (SELECT string_agg(encode(sha256(convert_to(item::text,'UTF8')),'hex'),'' ORDER BY id) FROM visible)
      )::text,'UTF8')),'hex') AS revision`;
  checkDeadline(access);
  if (!page) rejectTask('TASK_READ_UNAVAILABLE');
  if (!page.allowed) rejectTask('TASK_ACTION_DENIED');
  if (('taskId' in intent && !page.parent) || (!('filters' in intent) && !page.total)) rejectTask('NOT_FOUND');
  const category = access.needsRun ? admission : taskStatus;
  if (
    (!('filters' in intent) && page.total !== 1) ||
    Object.keys(page.groups).some((bucket) => !category.safeParse(bucket).success) ||
    Object.values(page.groups).reduce((sum, n) => sum + n, 0) !== page.total
  )
    rejectTask('TASK_READ_UNAVAILABLE');
  const viewVersion = taskDigest([access.authorityRef, page.revision, page.total, page.groups]);
  if (cursor && (cursor.viewVersion !== viewVersion || cursor.exp * 1000 <= Date.now()))
    rejectTask('TASK_VIEW_CHANGED');
  return { page, viewVersion };
}

type Decision = {
  requestId: string;
  action: TaskIntent['action'];
  enterpriseId: string;
  membershipId: string;
  decisionVersion: string;
};

function audit(
  tx: Tx,
  who: TenantRequestContext,
  decision: Decision,
  result: TaskReadError['reason'] | 'granted' | `POST_COMMIT_${DeadlineFailure}`,
  count?: number,
) {
  return tx.auditLog.create({
    data: {
      workspaceId: who.workspaceId,
      realm: 'tenant',
      actorId: who.userId,
      action: result === 'granted' ? 'employee.task.read.granted' : 'employee.task.read.discarded',
      target: null,
      detail: { ...decision, result, ...(count !== undefined && { count }) },
    },
    select: { id: true },
  });
}

async function response(
  intent: TaskIntent,
  first: Awaited<ReturnType<typeof readPage>>,
  key: Uint8Array,
  binding: string,
  { sessionDeadline, grantDeadline }: Pick<TaskAccess, 'sessionDeadline' | 'grantDeadline'>,
) {
  const { page, viewVersion } = first;
  const limit = 'filters' in intent ? intent.filters.limit : 1;
  const rows = page.items.slice(0, limit);
  const items = intent.action === 'run.list' || intent.action === 'run.detail'
    ? runItem.array().parse(rows).map((item) => ({ ...item, asOf: page.asOf.toISOString() }))
    : taskItem.array().parse(rows);
  if (!('filters' in intent)) return { data: items[0]! };
  const last = items.at(-1);
  const nextCursor = page.items.length > limit && last
    ? await signTaskCursor(
        key, binding, viewVersion,
        { id: 'taskRunId' in last ? last.taskRunId : last.taskId, createdAt: last.createdAt },
        Math.min(sessionDeadline, grantDeadline),
        sessionDeadline <= grantDeadline ? 'AUTH_REQUIRED' : 'TASK_ACTION_DENIED',
      )
    : null;
  return intent.action === 'run.list'
    ? { data: { items, totalAttempts: page.total, byAdmission: page.groups, nextCursor } }
    : { data: { items, totalTasks: page.total, byTaskStatus: page.groups, nextCursor } };
}

@Injectable()
export class EmployeeTasksService {
  constructor(
    private readonly db: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  list(who: TenantRequestContext, filters: z.infer<typeof taskQuery>) {
    return this.read(who, { action: 'task.list', filters });
  }

  get(who: TenantRequestContext, taskId: string) {
    return this.read(who, { action: 'task.detail', taskId });
  }

  runs(who: TenantRequestContext, taskId: string, filters: z.infer<typeof runQuery>) {
    return this.read(who, { action: 'run.list', taskId, filters });
  }

  run(who: TenantRequestContext, taskId: string, taskRunId: string) {
    return this.read(who, { action: 'run.detail', taskId, taskRunId });
  }

  private enabled(who: TenantRequestContext) {
    if (
      who.identityOnly !== true ||
      !who.onboardingCompleted ||
      this.config.EMPLOYEE_TASK_READ_ENABLED !== true ||
      !this.config.EMPLOYEE_TASK_WORKSPACES?.includes(who.workspaceId)
    )
      rejectTask('COMPANY_ACCESS_PENDING');
  }

  private async read(who: TenantRequestContext, intent: TaskIntent) {
    this.enabled(who);
    const deadline = taskRequestDeadline(who);
    const key = taskCursorKey(this.config);
    const { workspaceId } = who;
    let decision: Decision | undefined;
    let grantCommitted = false;
    try {
      const first = await this.db.withWorkspace(workspaceId, async (tx) => {
        const access = await taskAccess(tx, who, intent, deadline, this.config);
        const { enterpriseId, membershipId } = access.identity;
        decision = {
          requestId: randomUUID(), action: intent.action, enterpriseId, membershipId,
          decisionVersion: access.authorityRef,
        };
        const binding = cursorBinding(who, access, intent);
        const token = 'filters' in intent ? intent.filters.cursor : undefined;
        if (token && intent.action === 'run.list') {
          // Loss of the parent is a 404 even when the old page has expired.
          const [parent] = await tx.$queryRaw<Array<{ found: boolean }>>`
            SELECT EXISTS(${visibleTasks(access, intent)}) AS found`;
          if (!parent?.found) rejectTask('NOT_FOUND');
        }
        const cursor = token ? await readTaskCursor(token, key, binding) : undefined;
        const view = await readPage(tx, access, intent, cursor);
        decision.decisionVersion = view.viewVersion;
        return { ...view, access, binding, cursor, decision };
      }, freshRead);

      // T4 re-resolves the original session and action intersection. Write
      // the grant in this transaction before its last visibility statement,
      // so a change during a blocked audit rolls back the grant and page.
      const final = await this.db.withWorkspace(workspaceId, async (tx) => {
        this.enabled(who);
        const current = await taskAccess(tx, who, intent, first.access.sessionDeadline, this.config);
        if (current.identity.sessionRef !== first.access.identity.sessionRef) rejectTask('AUTH_REQUIRED');
        current.grantDeadline = Math.min(current.grantDeadline, first.access.grantDeadline);
        checkDeadline(current);
        const output = await response(intent, first, key, first.binding, current);
        const count = 'items' in output.data ? output.data.items.length : 1;
        await audit(tx, who, first.decision, 'granted', count);
        const last = await readPage(tx, current, intent, first.cursor);
        if (last.viewVersion !== first.viewVersion) rejectTask('TASK_VIEW_CHANGED');
        return { output, current };
      }, freshRead);
      grantCommitted = true;
      checkDeadline(final.current);
      return final.output;
    } catch (error) {
      const failure = error instanceof TaskReadError ? error : new TaskReadError('TASK_READ_UNAVAILABLE');
      if (decision) {
        const discarded = decision;
        // If the transaction committed, the preceding grant records an
        // authorization decision. A later discard is the final outcome.
        const reason = failure.reason;
        const result = grantCommitted && (reason === 'AUTH_REQUIRED' || reason === 'TASK_ACTION_DENIED')
          ? `POST_COMMIT_${reason}` as const
          : reason;
        try {
          await this.db.withWorkspace(workspaceId, (tx) => audit(tx, who, discarded, result), freshRead);
        } catch {
          rejectTask('TASK_READ_UNAVAILABLE');
        }
      }
      throw failure;
    }
  }
}
