import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AuditLog, Prisma } from '@prisma/client';
import { z } from 'zod';
import { OpsPlatformCapabilitiesService } from '../ops/ops-platform-capabilities.service.js';
import { OpsWorkspacePurgePolicy } from '../ops/ops-workspace-purge-policy.service.js';
import { OpsWorkspacePurgeService, type WorkspacePurgeReceiptDto } from '../ops/ops-workspace-purge.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { VerifiedBridgeClaims } from '../shared/admin-bridge-protocol.js';
import {
  agentLabels,
  expectedGovernanceTarget,
  type GovernanceRead,
  type GovernanceWrite,
} from '../shared/admin-governance.js';

const changed = () => new ConflictException({ error: { code: 'GOVERNANCE_TARGET_CHANGED' } });
const invalid = () => new BadRequestException({ error: { code: 'HIGH_RISK_CONFIRMATION_REQUIRED' } });
const unknown = (requestId: string) =>
  new ServiceUnavailableException({
    error: { code: 'GOVERNANCE_OUTCOME_UNCONFIRMED' },
    meta: { requestId },
  });
const profile = z.object({
  id: z.uuid(),
  agentKey: z.enum(['discovery.source_scout', 'discovery.qualifier']),
  status: z.enum(['ACTIVE', 'DISABLED']),
  updatedAt: z.iso.datetime({ offset: true }),
  // Maintenance records may predate UUID operators. Keep the control
  // visible without exposing arbitrary text as a verified administrator.
  statusUpdatedBy: z
    .string()
    .nullable()
    .transform((value) => uuid(value)),
  statusUpdatedAt: z.iso.datetime({ offset: true }).nullable(),
});
type Profile = z.infer<typeof profile>;
type AgentCommand = Extract<GovernanceWrite, { op: 'agent.status' }>;
type AuditQuery = Extract<GovernanceRead, { op: 'audit' }>['query'];
const uuid = (value: unknown) => (typeof value === 'string' && z.uuid().safeParse(value).success ? value : null);
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const statuses = new Set([
  'ACTIVE',
  'DISABLED',
  'ARCHIVED',
  'RETIRED',
  'PAUSED',
  'ENABLED',
  'AUTO_DISABLED',
  'RUNNING',
  'APPROVED',
  'REJECTED',
  'PENDING',
  'COMPLETED',
  'IN_PROGRESS',
  'FAILED',
]);
const state = (value: unknown) => (typeof value === 'string' && statuses.has(value) ? value : null);

function auditItem(row: AuditLog) {
  const d = object(row.detail);
  const isAgent = row.action === 'admin.agent.requested' || row.action === 'admin.agent.completed';
  const receipt = isAgent || row.action === 'admin.resources.requested' || row.action === 'admin.resources.completed';
  const isSwitch = ['workspace.status', 'source.status', 'source.update', 'provider.status'].includes(row.action);
  // No free-text notes, rule contents, contacts, original payloads or guessed
  // matches by timestamp. A legacy status request alone is not its after-state.
  const before = isSwitch ? state(object(d.before).status) : isAgent ? state(d.before) : null;
  const after = isSwitch ? state(object(d.after).status) : isAgent ? state(d.after) : null;
  const requestId = receipt ? uuid(d.requestId) : null;
  const outcome =
    receipt && row.action.endsWith('.requested')
      ? 'requested'
      : receipt && (d.outcome === 'applied' || d.outcome === 'rejected' || d.outcome === 'unconfirmed')
        ? d.outcome
        : row.action === 'workspace.purge.failed'
          ? 'failed'
          : row.action === 'workspace.purge'
            ? 'local-complete'
            : ['workspace.purge.started', 'workspace.purge.retried'].includes(row.action)
              ? 'submitted'
              : isSwitch && after
                ? 'applied'
                : row.action === 'ops_agent.status' && typeof d.engineStatus === 'number'
                  ? d.engineStatus >= 200 && d.engineStatus < 300
                    ? 'accepted'
                    : d.engineStatus < 500
                      ? 'rejected'
                      : 'unconfirmed'
                  : 'recorded';
  const target = uuid(row.target) ?? (row.target && Object.hasOwn(agentLabels, row.target) ? row.target : null);
  const operation =
    receipt && typeof d.operation === 'string' && /^[a-z.]{1,70}$/.test(d.operation) ? d.operation : null;
  return {
    id: row.id,
    at: row.at.toISOString(),
    realm: row.realm,
    actorId: uuid(row.actorId),
    workspaceId: row.workspaceId,
    action: row.action,
    operation,
    target,
    reference: requestId ?? target ?? row.id,
    outcome,
    before,
    after,
    requested: isAgent || row.action === 'ops_agent.status' ? state(d.status) : null,
  };
}

function receiptView(row: WorkspacePurgeReceiptDto) {
  const {
    id,
    workspaceId,
    status,
    requestedBy,
    exceptionApprovalId,
    approvedBy,
    approvedAt,
    startedAt,
    updatedAt,
    completedAt,
    enginePurgeReceiptId,
    enginePurgeStatus,
    errorCode,
    revokedSessions,
    deletedCounts,
  } = row;
  return {
    id,
    workspaceId,
    status,
    requestedBy,
    exceptionApprovalId,
    approvedBy,
    approvedAt,
    startedAt,
    updatedAt,
    completedAt,
    enginePurgeReceiptId,
    enginePurgeStatus,
    errorCode: errorCode && /^[A-Z_0-9]{1,64}$/.test(errorCode) ? errorCode : null,
    revokedSessions,
    deletedCounts,
    canRetry:
      status === 'FAILED' || (status === 'COMPLETED' && enginePurgeStatus === 'FAILED' && !!enginePurgeReceiptId),
  };
}

@Injectable()
export class AdminBridgeGovernanceService {
  constructor(
    private readonly db: PrismaService,
    private readonly platform: OpsPlatformCapabilitiesService,
    private readonly policy: OpsWorkspacePurgePolicy,
    private readonly purge: OpsWorkspacePurgeService,
  ) {}

  async read(actorId: string, cmd: GovernanceRead) {
    switch (cmd.op) {
      case 'audit':
        return this.audit(actorId, cmd.query);
      case 'agents':
        return this.agents(actorId);
      case 'purge': {
        const { workspaceId } = cmd;
        const workspace = await this.workspace(workspaceId);
        const eligibility = await this.policy.eligibility(workspaceId, actorId);
        const receipt = await this.purge.getPurgeReceipt(workspaceId);
        return { workspace, eligibility, receipt: receipt ? receiptView(receipt) : null };
      }
    }
  }

  private async audit(actorId: string, q: AuditQuery) {
    // Freeze the database timestamp on page one. The read receipt written
    // below and any later inserts must not join this traversal.
    const [now] = await this.db.$queryRaw<Array<{ at: Date }>>`SELECT LOCALTIMESTAMP(3) AS at`;
    const asOf = q.asOf && Date.parse(q.asOf) < now.at.getTime() ? new Date(q.asOf) : now.at;
    const clauses: Prisma.AuditLogWhereInput[] = [{ at: { lt: asOf } }];
    if (q.reference) {
      const id = uuid(q.reference);
      clauses.push({
        OR: [{ target: q.reference }, ...(id ? [{ id }, { detail: { path: ['requestId'], equals: id } }] : [])],
      });
    }
    if (q.before && q.beforeId) {
      const at = new Date(q.before);
      clauses.push({ OR: [{ at: { lt: at } }, { at, id: { lt: q.beforeId } }] });
    }
    const take = 50;
    const rows = await this.db.auditLog.findMany({
      where: {
        realm: q.realm ?? 'ops',
        workspaceId: q.workspaceId,
        actorId: q.actorId,
        action: q.action,
        AND: clauses,
      },
      orderBy: [{ at: 'desc' }, { id: 'desc' }],
      take: take + 1,
    });
    const items = rows.slice(0, take).map(auditItem);
    const last = items.at(-1);
    await this.db.auditLog.create({
      data: {
        realm: 'ops',
        actorId,
        action: 'admin.platform.audit.read',
        detail: {
          realm: q.realm ?? 'ops',
          filtered: Boolean(q.reference || q.action || q.actorId || q.workspaceId),
          returned: items.length,
          truncated: rows.length > take,
        },
      },
    });
    return {
      items,
      next: rows.length > take && last ? { asOf: asOf.toISOString(), before: last.at, beforeId: last.id } : null,
    };
  }

  private async agents(actorId: string): Promise<Profile[]> {
    const rows = await this.platform.listOpsAgents(actorId);
    if (!Array.isArray(rows)) throw new BadGatewayException({ error: { code: 'AGENT_RESPONSE_INVALID' } });
    const selected = rows.filter((value) => {
      const key = object(value).agentKey;
      return typeof key === 'string' && Object.hasOwn(agentLabels, key);
    });
    const parsed = z.array(profile).safeParse(selected);
    if (!parsed.success || new Set(parsed.data.map((x) => x.agentKey)).size !== selected.length) {
      throw new BadGatewayException({ error: { code: 'AGENT_RESPONSE_INVALID' } });
    }
    return parsed.data;
  }

  private async workspace(id: string) {
    const row = await this.db.withWorkspace(id, (tx) =>
      tx.workspace.findUnique({
        where: { id },
        select: { id: true, name: true, status: true },
      }),
    );
    if (!row) throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND' } });
    return row;
  }

  async manage(claims: VerifiedBridgeClaims, cmd: GovernanceWrite) {
    const { actorId } = claims;
    if (cmd.op === 'purge.request') return this.policy.requestApproval(cmd.workspaceId, actorId, cmd.input);
    const expected = expectedGovernanceTarget(cmd);
    const { confirmation } = cmd.input;
    if (
      confirmation.targetId !== expected.targetId ||
      confirmation.targetLabel !== expected.targetLabel ||
      confirmation.consequence !== expected.consequence
    )
      throw invalid();
    if (cmd.op === 'agent.status') return this.changeAgent(claims, cmd);
    const id = cmd.workspaceId;
    const workspace = await this.workspace(id);
    if (workspace.name !== confirmation.targetLabel) throw changed();
    if (cmd.op === 'purge.approve') return this.policy.approve(id, cmd.approvalId, actorId, workspace.name);
    if (cmd.op === 'purge.execute') {
      const { confirmName, approvalId } = cmd.input;
      return receiptView(
        await this.purge.purgeWorkspace(id, { confirmName, approvalId }, actorId, { kind: 'first' }),
      );
    }
    this.policy.assertExecutor(actorId);
    const receipt = await this.purge.getPurgeReceipt(id);
    if (
      !receipt ||
      receipt.id !== cmd.input.receiptId ||
      receipt.updatedAt !== cmd.input.expectedUpdatedAt ||
      !receiptView(receipt).canRetry
    )
      throw changed();
    return receiptView(
      await this.purge.purgeWorkspace(id, { idempotencyKey: receipt.idempotencyKey }, actorId, {
        kind: 'retry',
        receiptId: receipt.id,
        name: workspace.name,
        expectedUpdatedAt: receipt.updatedAt,
      }),
    );
  }

  private async changeAgent({ actorId, jti: requestId }: VerifiedBridgeClaims, cmd: AgentCommand) {
    const key = cmd.agentKey;
    const { status, expectedStatus, expectedUpdatedAt, reason } = cmd.input;
    const common = { realm: 'ops', actorId, target: key };
    const detail = { requestId, operation: cmd.op, before: expectedStatus, status };
    // Serialize admin submissions per profile across processes. The original
    // engine API stays authoritative; a fresh read must confirm the reply.
    return this.db.$transaction(
      async (tx) => {
        const [lock] = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(
        hashtext('admin.ops-agent'),hashtext(${key})) AS ok`;
        if (!lock.ok) throw changed();
        const find = async () => (await this.agents(actorId)).find((item) => item.agentKey === key);
        const prior = await find();
        if (
          !prior ||
          prior.status !== expectedStatus ||
          prior.status === status ||
          prior.updatedAt !== expectedUpdatedAt
        )
          throw changed();
        // Write outside the lock transaction so the intent survives a lost response.
        try {
          await this.db.auditLog.create({
            data: { ...common, id: requestId, action: 'admin.agent.requested', detail },
          });
        } catch {
          throw new ServiceUnavailableException({
            error: { code: 'RESOURCE_AUDIT_UNAVAILABLE' },
            meta: { requestId },
          });
        }
        const record = (outcome: string, after?: Profile) =>
          this.db.auditLog.create({
            data: {
              ...common,
              action: 'admin.agent.completed',
              detail: { ...detail, outcome, ...(after ? { after: after.status } : {}) },
            },
          });
        let after: Profile;
        let accepted = false;
        try {
          const result = object(await this.platform.setOpsAgentStatus(actorId, key, { status, reason }));
          accepted = true;
          const current = await find();
          if (
            result.agentKey !== key ||
            result.status !== status ||
            !current ||
            current.id !== prior.id ||
            current.status !== status ||
            current.statusUpdatedBy !== actorId
          )
            throw unknown(requestId);
          after = current;
        } catch (error) {
          const rejected = !accepted && error instanceof HttpException && error.getStatus() < 500;
          await record(rejected ? 'rejected' : 'unconfirmed').catch(() => undefined);
          if (rejected)
            throw new HttpException(
              { error: { code: 'GOVERNANCE_REJECTED' }, meta: { requestId } },
              error.getStatus(),
            );
          throw unknown(requestId);
        }
        try {
          await record('applied', after);
        } catch {
          throw unknown(requestId);
        }
        return after;
      },
      { timeout: 40_000 },
    );
  }
}
