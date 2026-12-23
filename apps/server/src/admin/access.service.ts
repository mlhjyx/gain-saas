import { createHash } from 'node:crypto';
import { ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import type { Prisma } from '@prisma/client';

export interface AdminActor {
  opsUserId: string;
  sessionId: string;
  authorizationVersion: string;
}

export type AdminAction = 'diagnose' | 'quota.change' | 'quota.approve' | 'cost.read';
const actions = {
  support: ['diagnose'],
  operator: ['diagnose', 'quota.change'],
  reviewer: ['diagnose', 'quota.approve'],
  finance: ['cost.read'],
} satisfies Record<string, AdminAction[]>;
export type AdminRole = keyof typeof actions;

interface GrantRow {
  workspace_id: string;
  workspace_name: string;
  role: AdminRole;
  expires_at: Date;
  grant_revision: string;
  identity_revision: string;
  operator_revision: string;
  workspace_status_at: Date | null;
  email: string;
}

type Tx = Prisma.TransactionClient;
const invalid = () => new UnauthorizedException({ code: 'ADMIN_SESSION_INVALID' });

@Injectable()
export class AdminAccessService {
  constructor(@Inject(ADMIN_CONFIG) private readonly config: AdminConfig) {}

  /** Lock grants in stable workspace order. Only an explicit, active grant can open a scope. */
  async current(tx: Tx, opsUserId: string) {
    await tx.$executeRaw`SELECT set_config('app.current_admin_user_id', ${opsUserId}, true)`;
    const rows = await tx.$queryRaw<GrantRow[]>`
      SELECT * FROM public.admin_locked_grants(${opsUserId}::uuid) ORDER BY workspace_id`;
    const [intake] = this.config.intakeKeys ? await tx.$queryRaw<Array<{
      role: 'handler' | 'reviewer'; expires_at: Date; identity_revision: string; operator_revision: string; email: string;
    }>>`SELECT * FROM public.admin_intake_actor(${opsUserId}::uuid)` : [];
    const first = rows[0] ?? intake;
    if (!first || (intake && intake.expires_at.getTime() <= Date.now()) || rows.some(g => !Object.hasOwn(actions, g.role) || g.expires_at.getTime() <= Date.now())) {
      throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
    }
    // The operator row revision also changes on password reset or disable/re-enable.
    const revisions = rows.map(g => [
      g.operator_revision, g.identity_revision, g.workspace_id, g.workspace_status_at,
      g.grant_revision, g.role, g.expires_at,
    ]);
    if (intake) revisions.push([intake.operator_revision, intake.identity_revision, intake.role, intake.expires_at]);
    const version = createHash('sha256').update(JSON.stringify(revisions)).digest('hex');
    return {
      version,
      operatorRevision: first.operator_revision,
      ...(intake ? { intakeRole: intake.role } : {}),
      validUntil: rows.reduce((a, g) => Math.min(a, g.expires_at.getTime()), intake?.expires_at.getTime() ?? Infinity),
      user: { id: opsUserId, email: first.email },
      workspaces: rows.map(g => ({
        id: g.workspace_id, name: g.workspace_name, role: g.role, actions: [...actions[g.role]] as AdminAction[],
      })),
    };
  }

  async session(tx: Tx, actor: AdminActor) {
    const [row] = await tx.$queryRaw<{expires_at: Date}[]>`
      SELECT expires_at FROM public.admin_session
      WHERE id = ${actor.sessionId}::uuid AND ops_user_id = ${actor.opsUserId}::uuid
        AND authorization_version = ${actor.authorizationVersion} AND revoked_at IS NULL
        AND expires_at > clock_timestamp() FOR SHARE`;
    if (!row) throw invalid();
    const { user, workspaces, version, intakeRole } = await this.current(tx, actor.opsUserId);
    if (actor.authorizationVersion !== version || row.expires_at.getTime() <= Date.now()) throw invalid();
    return { user, workspaces, ...(intakeRole ? { intakeRole } : {}), expiresAt: row.expires_at.toISOString() };
  }

  async list(tx: Tx, actor: AdminActor) {
    return (await this.session(tx, actor)).workspaces;
  }

  /** A proposal survives logout, but not a change of identity or the relevant grant.
   * Only requester IDs from scoped change rows may be checked here. FOR SHARE
   * needs the requester's own row policy even when the reviewer can list assignees.
   */
  async proposalGrants(tx: Tx, actor: AdminActor, workspaceId: string, requesterIds: string[]) {
    const grants = new Map<string, { revision: string; until: number }>();
    if (!requesterIds.length) return grants;
    for (const requester of [...new Set(requesterIds)].sort()) {
      await tx.$executeRaw`SELECT set_config('app.current_admin_user_id', ${requester}, true)`;
      const [g] = await tx.$queryRaw<GrantRow[]>`
        SELECT * FROM public.admin_locked_grants(${requester}::uuid)
        WHERE workspace_id = ${workspaceId}::uuid AND role = 'operator'`;
      if (!g || g.expires_at.getTime() <= Date.now()) continue;
      const revision = createHash('sha256').update(JSON.stringify([
        requester, g.operator_revision, g.identity_revision, g.workspace_id, g.workspace_status_at,
        g.grant_revision, g.role, g.expires_at,
      ])).digest('hex');
      grants.set(requester, { revision, until: g.expires_at.getTime() });
    }
    await tx.$executeRaw`SELECT set_config('app.current_admin_user_id', ${actor.opsUserId}, true)`;
    return grants;
  }

  /** The current actor must hold a live management session on every request. */
  async require(tx: Tx, actor: AdminActor, workspaceId: string, action: AdminAction) {
    const grants = await this.list(tx, actor);
    const scope = grants.find(g => g.id === workspaceId.toLowerCase());
    if (!scope?.actions.includes(action)) throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
    await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${scope.id}, true)`;
  }
}
