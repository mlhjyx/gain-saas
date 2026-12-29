import { createHash } from 'node:crypto';
import { BadRequestException, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import type { Prisma } from '@prisma/client';

export interface AdminActor {
  opsUserId: string;
  sessionId: string;
  authorizationVersion: string;
}

export type AdminConsoleRole = 'super_admin' | 'ops_support' | 'finance_audit';
export type AdminPlatformRole = 'super_admin' | 'ops_support';
export type AdminPlatformAction =
  | 'platform.cooperation.read'
  | 'platform.cooperation.write'
  | 'platform.cooperation.erase'
  | 'platform.provider_health.read'
  | 'platform.provider_health.refresh'
  | 'platform.workspaces.manage'
  | 'platform.resources.read'
  | 'platform.resources.manage'
  | 'platform.channels.review'
  | 'platform.governance.read'
  | 'platform.governance.manage'
  | 'platform.operations.read'
  | 'platform.operations.export'
  | 'platform.operations.account'
  | 'platform.operations.classify'
  | 'platform.operations.replay';
export type AdminHighRiskAction = 'high_risk.delete' | 'high_risk.finance' | 'high_risk.emergency';
export type AdminAction =
  | 'diagnose'
  | 'quota.change'
  | 'quota.approve'
  | 'cost.read'
  | 'audit.read'
  | AdminHighRiskAction
  | 'platform.manage'
  | 'dispatch.review';

export const ADMIN_PLATFORM_ROLE_ACTIONS = {
  super_admin: [
    'platform.cooperation.read',
    'platform.cooperation.write',
    'platform.cooperation.erase',
    'platform.provider_health.read',
    'platform.provider_health.refresh',
    'platform.workspaces.manage',
    'platform.resources.read',
    'platform.resources.manage',
    'platform.channels.review',
    'platform.governance.read',
    'platform.governance.manage',
    'platform.operations.read',
    'platform.operations.export',
    'platform.operations.account',
    'platform.operations.classify',
    'platform.operations.replay',
  ],
  ops_support: [
    'platform.cooperation.read',
    'platform.cooperation.write',
    'platform.provider_health.read',
    'platform.provider_health.refresh',
    'platform.resources.read',
    'platform.channels.review',
  ],
} as const satisfies Record<AdminPlatformRole, readonly AdminPlatformAction[]>;

export interface HighRiskConfirmation {
  targetId: string;
  targetLabel: string;
  consequence: string;
  confirmed: boolean;
}

export interface ExpectedHighRiskTarget {
  targetId: string;
  targetLabel?: string;
  consequence?: string;
}

export const ADMIN_AUTH_POLICY_VERSION = 'admin-roles-v2';

// Keep legacy space roles least-privileged: historical reviewers never become super admins.
const BEFORE_RESOURCES = {
  super_admin: [
    'diagnose', 'quota.change', 'quota.approve', 'cost.read', 'audit.read',
    'high_risk.delete', 'high_risk.finance', 'high_risk.emergency', 'platform.manage',
  ],
  support: ['diagnose'],
  operator: ['diagnose', 'quota.change'],
  reviewer: ['diagnose', 'quota.approve'],
  finance: ['cost.read', 'audit.read'],
} as const satisfies Record<string, readonly AdminAction[]>;
export const ADMIN_ROLE_ACTIONS = {
  ...BEFORE_RESOURCES,
  super_admin: [...BEFORE_RESOURCES.super_admin, 'dispatch.review'],
  operator: [...BEFORE_RESOURCES.operator, 'dispatch.review'],
  reviewer: [...BEFORE_RESOURCES.reviewer, 'dispatch.review'],
} as const satisfies Record<keyof typeof BEFORE_RESOURCES, readonly AdminAction[]>;
export type AdminRole = keyof typeof ADMIN_ROLE_ACTIONS;

const LEGACY_WORKSPACE_ROLES = new Set<AdminRole>(['support', 'operator', 'reviewer', 'finance']);

export const ADMIN_CONSOLE_ROLE = {
  super_admin: 'super_admin',
  support: 'ops_support',
  operator: 'ops_support',
  reviewer: 'ops_support',
  finance: 'finance_audit',
} as const satisfies Record<AdminRole, AdminConsoleRole>;

export function consoleRoleFor(role: AdminRole): AdminConsoleRole {
  return ADMIN_CONSOLE_ROLE[role];
}

export function actionsForRole(role: AdminRole): AdminAction[] {
  return [...ADMIN_ROLE_ACTIONS[role]];
}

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
const highRiskConfirmationRequired = () => new BadRequestException({ code: 'HIGH_RISK_CONFIRMATION_REQUIRED' });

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
    const [platform] = this.config.internalBridge ? await tx.$queryRaw<Array<{
      role: AdminPlatformRole; expires_at: Date; identity_revision: string; operator_revision: string; email: string;
    }>>`SELECT * FROM public.admin_platform_actor(${opsUserId}::uuid)` : [];
    const first = rows[0] ?? intake ?? platform;
    if (
      !first ||
      (intake && intake.expires_at.getTime() <= Date.now()) ||
      (platform && (!Object.hasOwn(ADMIN_PLATFORM_ROLE_ACTIONS, platform.role) || platform.expires_at.getTime() <= Date.now())) ||
      rows.some(g => !Object.hasOwn(ADMIN_ROLE_ACTIONS, g.role) || g.expires_at.getTime() <= Date.now())
    ) {
      throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
    }
    // Bind the effective policy version, console role, action set and explicit platform role
    // into the session digest so existing sessions can never inherit newly granted or expanded permissions.
    const workspaceRevisions = (actions: typeof ADMIN_ROLE_ACTIONS | typeof BEFORE_RESOURCES): unknown[] => rows.map(g => [
      g.operator_revision, g.identity_revision, g.workspace_id, g.workspace_status_at,
      g.grant_revision, g.role, consoleRoleFor(g.role), actions[g.role], g.expires_at,
    ]);
    const revisions = workspaceRevisions(ADMIN_ROLE_ACTIONS);
    // Reconstruct prior policies solely for stored reviews. session() only accepts the current one.
    const beforeOperations = [...revisions];
    const beforeGovernance = [...revisions];
    const previous = workspaceRevisions(BEFORE_RESOURCES);
    const beforeResources = [...previous];
    if (intake) {
      for (const values of [revisions, previous, beforeResources, beforeGovernance, beforeOperations]) {
        values.push([intake.operator_revision, intake.identity_revision, intake.role, intake.expires_at]);
      }
    }
    if (platform) {
      const platformRevision = (actions: readonly AdminPlatformAction[]) => [
        'platform', platform.operator_revision, platform.identity_revision,
        platform.role, actions, platform.expires_at,
      ];
      const actions = ADMIN_PLATFORM_ROLE_ACTIONS[platform.role];
      const governanceActions = actions.filter(action => !action.startsWith('platform.operations.'));
      beforeOperations.push(platformRevision(governanceActions));
      const resourceActions = governanceActions.filter(action => action !== 'platform.governance.read' &&
        action !== 'platform.governance.manage');
      beforeGovernance.push(platformRevision(resourceActions));
      const previousActions = resourceActions.filter(action => action !== 'platform.resources.read' &&
        action !== 'platform.resources.manage' && action !== 'platform.channels.review');
      previous.push(platformRevision(previousActions.filter(action => action !== 'platform.workspaces.manage')));
      beforeResources.push(platformRevision(previousActions));
      revisions.push(platformRevision(actions));
    }
    const workspaceOps = rows.some(row => actionsForRole(row.role).includes('diagnose'));
    for (const values of [revisions, beforeResources, beforeGovernance, beforeOperations]) {
      if (intake?.role === 'handler') values.push(['intake.initial.direct']);
      if (workspaceOps) values.push(['customer.workspace-operations', 'document.contract-bytes']);
    }
    if (workspaceOps) {
      revisions.push(['workspace.source-diagnostics']);
      beforeGovernance.push(['workspace.source-diagnostics']);
      beforeOperations.push(['workspace.source-diagnostics']);
    }
    const digest = (values: unknown[]) =>
      createHash('sha256').update(JSON.stringify([ADMIN_AUTH_POLICY_VERSION, values])).digest('hex');
    const version = digest(revisions);
    const previousIntakeVersion = intake ? digest(previous) : null;

    // Separate digest matching the pre-v2 format strictly for continuity of already-persisted
    // enterprise intake reviews whose actor kept unchanged legacy grants. Never accepted by session().
    let legacyVersion: string | null = null;
    if (!platform && rows.every(g => LEGACY_WORKSPACE_ROLES.has(g.role))) {
      const legacyRevisions: unknown[] = rows.map(g => [
        g.operator_revision, g.identity_revision, g.workspace_id, g.workspace_status_at,
        g.grant_revision, g.role, g.expires_at,
      ]);
      if (intake) legacyRevisions.push([intake.operator_revision, intake.identity_revision, intake.role, intake.expires_at]);
      legacyVersion = createHash('sha256').update(JSON.stringify(legacyRevisions)).digest('hex');
    }

    const platformActions = platform ? [...ADMIN_PLATFORM_ROLE_ACTIONS[platform.role]] : undefined;
    const validUntil = Math.min(
      rows.reduce((a, g) => Math.min(a, g.expires_at.getTime()), Infinity),
      intake?.expires_at.getTime() ?? Infinity,
      platform?.expires_at.getTime() ?? Infinity,
    );

    return {
      version,
      previousIntakeVersion,
      preOperationsIntakeVersion: intake ? digest(beforeOperations) : null,
      preGovernanceIntakeVersion: intake ? digest(beforeGovernance) : null,
      preResourceIntakeVersion: intake ? digest(beforeResources) : null,
      legacyVersion,
      operatorRevision: first.operator_revision,
      ...(intake ? { intakeRole: intake.role } : {}),
      ...(platform ? { platformRole: platform.role, platformActions } : {}),
      validUntil,
      user: { id: opsUserId, email: first.email },
      workspaces: rows.map(g => ({
        id: g.workspace_id,
        name: g.workspace_name,
        role: g.role,
        consoleRole: consoleRoleFor(g.role),
        actions: actionsForRole(g.role),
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
    let active: Awaited<ReturnType<AdminAccessService['current']>>;
    try {
      active = await this.current(tx, actor.opsUserId);
    } catch (error) {
      if (error instanceof ForbiddenException) throw invalid();
      throw error;
    }
    const { user, workspaces, version, intakeRole, platformRole, platformActions } = active;
    if (actor.authorizationVersion !== version || row.expires_at.getTime() <= Date.now()) throw invalid();
    return {
      user,
      workspaces,
      ...(intakeRole ? { intakeRole } : {}),
      ...(platformRole ? { platformRole, platformActions } : {}),
      expiresAt: row.expires_at.toISOString(),
    };
  }

  async list(tx: Tx, actor: AdminActor) {
    return (await this.session(tx, actor)).workspaces;
  }

  /** A proposal survives logout, but not a change of identity or the relevant grant.
   * Only requester IDs from scoped change rows may be checked here. FOR SHARE
   * needs the requester's own row policy even when the reviewer can list assignees.
   * Keep the exact pre-v2 digest for unchanged operator grants so persisted proposals
   * stay reviewable across upgrade while real revocations or role changes invalidate them.
   */
  async proposalGrants(tx: Tx, actor: AdminActor, workspaceId: string, requesterIds: string[]) {
    const grants = new Map<string, { revision: string; until: number }>();
    if (!requesterIds.length) return grants;
    for (const requester of [...new Set(requesterIds)].sort()) {
      await tx.$executeRaw`SELECT set_config('app.current_admin_user_id', ${requester}, true)`;
      const [g] = await tx.$queryRaw<GrantRow[]>`
        SELECT * FROM public.admin_locked_grants(${requester}::uuid)
        WHERE workspace_id = ${workspaceId}::uuid AND role IN ('operator', 'super_admin')`;
      if (!g || g.expires_at.getTime() <= Date.now()) continue;
      const payload = g.role === 'operator'
        ? [
            requester, g.operator_revision, g.identity_revision, g.workspace_id, g.workspace_status_at,
            g.grant_revision, g.role, g.expires_at,
          ]
        : [
            ADMIN_AUTH_POLICY_VERSION, requester, g.operator_revision, g.identity_revision,
            g.workspace_id, g.workspace_status_at, g.grant_revision, g.role,
            // Resource privileges are unrelated to the authority to propose quotas.
            consoleRoleFor(g.role), BEFORE_RESOURCES[g.role], g.expires_at,
          ];
      const revision = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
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
    return scope;
  }

  private validateHighRiskConfirmation(
    confirmation: HighRiskConfirmation | null | undefined,
    expected?: ExpectedHighRiskTarget,
  ) {
    if (!confirmation || confirmation.confirmed !== true) throw highRiskConfirmationRequired();
    const targetId = typeof confirmation.targetId === 'string' ? confirmation.targetId.trim() : '';
    const targetLabel = typeof confirmation.targetLabel === 'string' ? confirmation.targetLabel.trim() : '';
    const consequence = typeof confirmation.consequence === 'string' ? confirmation.consequence.trim() : '';
    if (!targetId || targetId.length > 254 || !targetLabel || targetLabel.length > 254 ||
        !consequence || consequence.length > 400 ||
        /[\p{Cc}\p{Cf}]/u.test(targetId + targetLabel + consequence)) {
      throw highRiskConfirmationRequired();
    }
    if (expected) {
      if (targetId !== expected.targetId.trim()) throw highRiskConfirmationRequired();
      if (expected.targetLabel !== undefined && targetLabel !== expected.targetLabel.trim()) {
        throw highRiskConfirmationRequired();
      }
      if (expected.consequence !== undefined && consequence !== expected.consequence.trim()) {
        throw highRiskConfirmationRequired();
      }
    }
    return { targetId, targetLabel, consequence, confirmed: true as const };
  }

  /** Explicit platform-level authority check. Workspace grants and intake_role never grant platform access. */
  async requirePlatform(tx: Tx, actor: AdminActor, action: AdminPlatformAction) {
    const active = await this.session(tx, actor);
    if (!active.platformRole || !active.platformActions?.includes(action)) {
      throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
    }
    return {
      user: active.user,
      platformRole: active.platformRole,
      platformActions: active.platformActions,
    };
  }

  /** Platform-level high-risk action guard requiring explicit platform super_admin + exact confirmation binding. */
  async requirePlatformHighRisk(
    tx: Tx,
    actor: AdminActor,
    action: 'platform.cooperation.erase' | 'platform.workspaces.manage' | 'platform.resources.manage' | 'platform.governance.manage'
      | 'platform.operations.account' | 'platform.operations.classify' | 'platform.operations.replay',
    confirmation: HighRiskConfirmation | null | undefined,
    expected: ExpectedHighRiskTarget,
  ) {
    const granted = await this.requirePlatform(tx, actor, action);
    if (granted.platformRole !== 'super_admin') throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
    return {
      ...granted,
      confirmation: this.validateHighRiskConfirmation(confirmation, expected),
    };
  }

  /** Base authority and confirmation-field guard for high-risk actions (delete/erase,
   * refund/adjust, emergency switch). Domain callers in PR 02/07/10 must pass server-derived
   * expected target/consequence and bind their own preview token / business state checks.
   */
  async requireHighRisk(
    tx: Tx,
    actor: AdminActor,
    workspaceId: string,
    action: AdminHighRiskAction,
    confirmation: HighRiskConfirmation | null | undefined,
    expected?: ExpectedHighRiskTarget,
  ) {
    const scope = await this.require(tx, actor, workspaceId, action);
    if (scope.consoleRole !== 'super_admin') throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
    return { scope, confirmation: this.validateHighRiskConfirmation(confirmation, expected) };
  }
}
