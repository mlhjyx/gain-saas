import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import { employeeSchemaReady, type PrismaService } from '../shared/prisma.service.js';
import { rejectOrganization } from './employee-organization-access.js';
import { employeeStatusBinding } from './employee-status.js';

type Tx = Prisma.TransactionClient;
const historyLimit = 1_000;
const lookup = z.strictObject({ workspaceId: z.uuid().toLowerCase(), requestId: z.uuid().toLowerCase() });
const unverified = { decision: 'unverified' } as const;

// Optional expansion: the old client, old schema and an interrupted concurrent
// index build must all retain the original, unnumbered suspension path.
async function available(tx: Tx, workspaceId: string) {
  const [row] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT EXISTS (
      SELECT FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='pause_ordinal'
      JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid AND k.conname='employee_operation_pause_ordinal_check'
      JOIN pg_catalog.pg_index i ON i.indrelid=c.oid AND i.indexrelid=to_regclass('public.employee_operation_pause_lookup')
      WHERE c.oid='public.employee_operation'::regclass AND public.current_workspace_id()=${workspaceId}::uuid
        AND c.relrowsecurity AND c.relforcerowsecurity AND row_security_active(c.oid)
        AND has_table_privilege(c.oid,'SELECT') AND has_table_privilege(c.oid,'INSERT')
        AND NOT has_table_privilege(c.oid,'DELETE,TRUNCATE')
        AND NOT EXISTS (
          SELECT FROM pg_catalog.pg_attribute col WHERE col.attrelid=c.oid
            AND col.attnum>0 AND NOT col.attisdropped AND col.attname<>'notification'
            AND has_column_privilege(c.oid,col.attnum,'UPDATE'))
        AND 1=(SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid=c.oid)
        AND EXISTS (
          SELECT FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polname='employee_operation_scope'
            AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[0::oid]
            AND pg_get_expr(p.polqual,c.oid) IN ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
            AND pg_get_expr(p.polwithcheck,c.oid)=pg_get_expr(p.polqual,c.oid))
        AND a.atttypid='integer'::regtype AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
        AND k.contype='c' AND k.convalidated
        AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND NOT i.indnullsnotdistinct
        AND i.indexprs IS NULL AND i.indnkeyatts=3
        AND pg_get_indexdef(i.indexrelid,1,false)='workspace_id'
        AND pg_get_indexdef(i.indexrelid,2,false)='membership_id'
        AND pg_get_indexdef(i.indexrelid,3,false)='pause_ordinal'
        AND pg_get_expr(i.indpred,c.oid)='(action = ''pause''::text)'
    ) AS ready`;
  return row?.ready === true;
}

// A NULL has no authority of its own but consumes a position, even when
// written by a previous application version. MAX(ordinal) would lose it.
async function pauseCount(tx: Tx, workspaceId: string, membershipId: string) {
  const [history] = await tx.$queryRaw<{ total: number }[]>`
    SELECT count(*)::int AS total FROM (
      SELECT pause_ordinal FROM public.employee_operation
      WHERE workspace_id=${workspaceId}::uuid AND membership_id=${membershipId}::uuid AND action='pause'
      LIMIT ${historyLimit + 1}
    ) pauses
    HAVING count(*)<=${historyLimit} AND count(DISTINCT pause_ordinal)=count(pause_ordinal)
      AND coalesce(min(pause_ordinal)>0 AND max(pause_ordinal)<=count(*), true)`;
  return history?.total;
}

// The caller holds the original appointment lock in a READ COMMITTED
// transaction. Keep the history read separate from the lock acquisition.
export async function lockedEmployeePauseCount(tx: Tx, workspaceId: string, membershipId: string) {
  if (!await available(tx, workspaceId)) return undefined;
  return pauseCount(tx, workspaceId, membershipId);
}

function optionalFailure(error: unknown, phase: 'read' | 'extended' | 'numbered') {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2010') return false;
  const { code, message } = error.meta ?? {};
  if (typeof message !== 'string') return false;
  // A manual cancellation, lost connection or business constraint failure
  // must not be retried as a different insert.
  return (code === '57014' && message.includes('statement timeout')) ||
    (code === '55P03' && message.includes('lock timeout')) ||
    (phase === 'read' && ['42703','42P01','42883','42501'].includes(String(code))) ||
    (phase === 'extended' && code === '42703' && message.includes('discovery_authority_after')) ||
    (phase === 'extended' && code === '23514' && message.includes('employee_operation_discovery_authority_check')) ||
    (code === '42703' && message.includes('pause_ordinal'));
}

type PauseRecord = {
  workspaceId: string; requestId: string; membershipId: string; actorId: string;
  action: string; fingerprint: string; handoverRef: string | null; subjectBinding: string | null;
};

async function bounded<T>(tx: Tx, phase: 'read' | 'extended' | 'numbered', work: () => Promise<T>) {
  const [config] = await tx.$queryRaw<{ previous: string; shorten: boolean; current: boolean; locale: string }[]>`
    SELECT current_setting('transaction_isolation')='read committed' AS current,
      current_setting('lc_messages') AS locale,
      current_setting('statement_timeout') AS previous,
      current_setting('statement_timeout')='0' OR
        current_setting('statement_timeout')::interval>interval '100 milliseconds' AS shorten`;
  // SQLSTATE 57014 covers both statement timeouts and manual cancellation.
  // If we cannot classify the message, keep the original suspension path.
  if (!config?.current || !/^(C|POSIX|en)([._-]|$)/i.test(config.locale)) return undefined;

  await tx.$executeRaw`SAVEPOINT employee_pause_boundary`;
  let result: T | undefined;
  try {
    if (config.shorten) await tx.$executeRaw`SET LOCAL statement_timeout='100ms'`;
    result = await work();
    // RELEASE alone would leave the short timeout active for the audit write.
    if (config.shorten) await tx.$queryRaw`SELECT set_config('statement_timeout',${config.previous},true)`;
  } catch (error) {
    if (!optionalFailure(error, phase)) throw error;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT employee_pause_boundary`;
    result = undefined;
  }
  await tx.$executeRaw`RELEASE SAVEPOINT employee_pause_boundary`;
  return result;
}

// The actor check locks the workspace and statusOptions locks the target and
// user. Read again after those locks and before the pause trigger overwrites
// the employment watermark. Keep the full PostgreSQL precision across calls.
async function beforePause(tx: Tx, workspaceId: string, membershipId: string) {
  return bounded(tx, 'read', async () => {
    if (!await employeeSchemaReady(tx)) return undefined;
    const [row] = await tx.$queryRaw<{ boundary: string }[]>`
      SELECT changed.at::text AS boundary
      FROM public.membership m
      JOIN public.users u ON u.id=m.user_id
      JOIN public.workspace w ON w.id=m.workspace_id
      CROSS JOIN LATERAL public.app_employee_handover(m.id) h
      CROSS JOIN LATERAL (
        SELECT greatest(coalesce(m.personal_authority_after,m.created_at AT TIME ZONE 'UTC'),
          u.personal_authority_after,w.personal_authority_after,(
            SELECT max(o.created_at) FROM public.employee_operation o
            WHERE o.workspace_id=m.workspace_id AND o.membership_id=m.id
              AND o.action IN ('pause','resume','assign')
          )) AS at
      ) changed
      WHERE m.id=${membershipId}::uuid AND m.workspace_id=${workspaceId}::uuid
        AND public.current_workspace_id()=m.workspace_id
        AND current_user='gain_saas_app' AND session_user=current_user
        AND m.status='active' AND m.role IN ('admin','member') AND m.pause_request_id IS NULL
        AND u.status='active' AND w.status='ACTIVE' AND h.sole
        AND public.app_can_login_workspace(m.user_id,m.workspace_id) AND public.app_employee_undisputed()
        AND isfinite(changed.at) AND changed.at < clock_timestamp()
        AND EXISTS (
          SELECT FROM pg_catalog.pg_attribute a
          JOIN pg_catalog.pg_constraint k ON k.conrelid=a.attrelid
          WHERE a.attrelid='public.employee_operation'::regclass AND a.attname='discovery_authority_after'
            AND a.atttypid='timestamptz'::regtype AND a.atttypmod=-1 AND NOT a.attisdropped
            AND NOT a.attnotnull AND NOT a.atthasdef AND k.convalidated AND k.contype='c'
            AND k.conname='employee_operation_discovery_authority_check'
        )`;
    return row?.boundary;
  });
}

// Retain the original numbered write on an old schema or auxiliary failure.
// The fallback is safe only after the failed savepoint was rolled back.
async function recordPause(tx: Tx, op: PauseRecord, authorityAfter?: string): Promise<boolean> {
  if (op.action !== 'pause' || !op.subjectBinding) return false;
  const write = (after?: string) => bounded(tx, after ? 'extended' : 'numbered', async () => {
    if (!await available(tx, op.workspaceId)) return false;
    const count = await pauseCount(tx, op.workspaceId, op.membershipId);
    if (count === undefined || count >= historyLimit) return false;
    const writes = await tx.$executeRaw`
      INSERT INTO public.employee_operation
        (workspace_id, request_id, actor_id, membership_id, action, fingerprint,
         notification, handover_ref, subject_binding, created_at, pause_ordinal
         ${after ? Prisma.sql`, discovery_authority_after` : Prisma.empty})
      VALUES (${op.workspaceId}::uuid,${op.requestId}::uuid,${op.actorId}::uuid,${op.membershipId}::uuid,
        'pause',${op.fingerprint},'none',${op.handoverRef}::uuid,${op.subjectBinding},clock_timestamp(),${count + 1}
        ${after ? Prisma.sql`, ${after}::timestamptz` : Prisma.empty})`;
    if (writes !== 1) throw new Error('EMPLOYEE_PAUSE_NOT_RECORDED');
    return true;
  });
  const recorded = authorityAfter ? await write(authorityAfter) : undefined;
  return recorded ?? await write() ?? false;
}

export const tryRecordNumberedPause = Object.assign(recordPause, { beforePause });

export type RecordedPause = {
  decision: 'recorded'; workspaceId: string; requestId: string; membershipId: string; userId: string;
  position: string | null; handoverRef: string | null; subjectBinding: string; pauseOrdinal: number;
};

// The historical reader must see the same committed operation, audit and
// run evidence. A later resume does not replace the original decision.
export async function withEmployeePauseSnapshot<T>(
  db: PrismaService, hashes: IdempotencyService, input: unknown,
  read: (tx: Tx, pause: RecordedPause, role: string, pauseCount: number) => Promise<T>,
) {
  const parsed = lookup.safeParse(input);
  if (!parsed.success) return unverified;
  const { workspaceId, requestId } = parsed.data;
  return db.withWorkspace(workspaceId, async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    // Audit evidence may require a workspace scan. Bound this separate
    // transaction without relaxing a tighter limit imposed by its caller.
    await tx.$queryRaw`
      SELECT set_config('statement_timeout','1s',true)
      WHERE current_setting('statement_timeout')='0'
        OR current_setting('statement_timeout')::interval>interval '1 second'`;
    if (!await available(tx, workspaceId)) return unverified;
    type Subject = Parameters<typeof employeeStatusBinding>[2] & {
      binding: string; pauseOrdinal: number; matches: boolean;
    };
    const rows = await tx.$queryRaw<Subject[]>`
      SELECT m.id, m.user_id AS "userId", m.role, m.position, m.employee_name AS name, u.email,
        h.reference AS handover, op.subject_binding AS binding, op.pause_ordinal AS "pauseOrdinal",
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
        AND op.pause_ordinal IS NOT NULL AND op.notification='none'
        AND op.subject_binding IS NOT NULL AND op.handover_ref IS NOT DISTINCT FROM h.reference
        AND actor.user_id<>m.user_id AND op.fingerprint ~ '^[0-9a-f]{64}$'
        AND NOT EXISTS (SELECT FROM public.employee_organization_decision d
          WHERE d.workspace_id=op.workspace_id AND d.request_id=op.request_id)
      LIMIT 2`;
    // Never filter mismatched decisions before checking for ambiguity.
    if (rows.length !== 1 || !rows[0].matches) return unverified;
    const subject = rows[0];
    if (subject.binding !== employeeStatusBinding(hashes, workspaceId, subject)) return unverified;
    const total = await pauseCount(tx, workspaceId, subject.id);
    if (total === undefined || subject.pauseOrdinal < 1 || subject.pauseOrdinal > total) return unverified;
    return read(tx, {
      decision: 'recorded', workspaceId, requestId, membershipId: subject.id, userId: subject.userId,
      position: subject.position, handoverRef: subject.handover, subjectBinding: subject.binding,
      pauseOrdinal: subject.pauseOrdinal,
    }, subject.role, total);
  }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    .catch(() => rejectOrganization('EMPLOYEE_ORGANIZATION_UNAVAILABLE'));
}

export function readEmployeePauseBoundary(db: PrismaService, hashes: IdempotencyService, input: unknown) {
  return withEmployeePauseSnapshot(db, hashes, input, async (_tx, pause) => pause);
}
