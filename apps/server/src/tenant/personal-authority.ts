import type { Prisma } from '@prisma/client';
import { followupUuid } from '../followup/delivery-projection.js';

/**
 * Check an existing personal approval, never create one. issuedAt must come
 * from the original persisted operation, not a retry or a caller's clock.
 * The caller still owns object, channel, consent and action checks.
 */
export async function personalAuthorityCurrent(
  tx: Prisma.TransactionClient, workspaceId: string, userId: string, issuedAt: Date, requireAdmin = false,
): Promise<boolean> {
  if (!followupUuid(workspaceId) || !followupUuid(userId) ||
      !(issuedAt instanceof Date) || !Number.isFinite(issuedAt.getTime())) return false;
  const [row] = await tx.$queryRaw<{valid:boolean}[]>`
    SELECT public.app_can_login_workspace(m.user_id,m.workspace_id)
      AND public.app_employee_undisputed()
      AND m.status='active' AND u.status='active' AND w.status='ACTIVE'
      AND (NOT ${requireAdmin} OR m.role='admin')
      AND ${issuedAt}::timestamptz <= clock_timestamp()
      AND coalesce(m.personal_authority_after,m.created_at AT TIME ZONE 'UTC') < ${issuedAt}::timestamptz
      AND (u.personal_authority_after IS NULL OR u.personal_authority_after < ${issuedAt}::timestamptz)
      AND (w.personal_authority_after IS NULL OR w.personal_authority_after < ${issuedAt}::timestamptz)
      AND NOT EXISTS (
        SELECT FROM public.employee_operation op
        WHERE op.workspace_id=m.workspace_id AND op.membership_id=m.id
          AND op.action IN ('pause','resume','assign') AND op.created_at >= ${issuedAt}::timestamptz
      ) AS valid
    FROM public.membership m
    JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=${workspaceId}::uuid AND m.user_id=${userId}::uuid
      AND m.workspace_id=public.current_workspace_id()
    FOR SHARE OF m,u,w`;
  return row?.valid === true;
}

// Recheck the exact initiating session, including its original lifetime, after
// any wait for a business lock or network handshake. A fresh login cannot
// authorize a request that was queued before a pause.
export async function personalSessionDeadline(
  tx: Prisma.TransactionClient,
  actor: { workspaceId: string; userId: string; role: 'admin' | 'member'; jti?: string; exp?: number },
  startedAt: Date,
): Promise<number | null> {
  const { workspaceId, userId, jti, exp } = actor;
  if (!jti || !exp || !Number.isSafeInteger(exp) ||
      !await personalAuthorityCurrent(tx, workspaceId, userId, startedAt, actor.role === 'admin')) return null;
  const [session] = await tx.$queryRaw<{ expiresAt: Date }[]>`
    SELECT expires_at AS "expiresAt" FROM public.session
    WHERE jti=${jti} AND realm='tenant' AND subject_type='user' AND subject_id=${userId}
      AND workspace_id=${workspaceId}::uuid AND revoked_at IS NULL
      AND expires_at AT TIME ZONE 'UTC' > clock_timestamp()
      AND ${exp} > extract(epoch FROM clock_timestamp())
    FOR SHARE`;
  // Row locks cannot prevent the clock from passing a known deadline.
  const deadline = Math.min(exp * 1000, session?.expiresAt?.getTime() ?? 0);
  return deadline > Date.now() ? deadline : null;
}

export async function personalSessionCurrent(...args: Parameters<typeof personalSessionDeadline>): Promise<boolean> {
  return (await personalSessionDeadline(...args)) !== null;
}
