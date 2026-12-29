import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, AdminDocumentChange, AdminDocumentEntitlement } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AdminDatabase } from './admin-database.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { applyLimits, readLimits } from './engine-admin.client.js';

export const MIN_BYTES_PER_WORKSPACE = 1_048_576n; // 1 MiB
export const MAX_BYTES_PER_WORKSPACE = 1_099_511_627_776n; // 1 TiB

type Tx = Prisma.TransactionClient;
type Snapshot = Awaited<ReturnType<typeof readLimits>>;
export type LimitChangeInput = {
  operationId: string;
  expectedVersion: number;
  maxPerWorkspace: number;
  maxPerCompany: number;
  maxBytesPerWorkspace?: string;
  reason: string;
  snapshot: string;
};

// A historical count-only proposal stored a digest of the per-company counts, before the
// engine started including byte usage. Reconstruct only that snapshot for persisted proposals.
// A grant revision is rotated by the entitlement trigger, so a new contract never inherits it.
function legacyProposalMatches(
  proposal: Pick<AdminDocumentChange, 'snapshot' | 'mode' | 'maxBytesPerWorkspace' | 'expectedVersion'>,
  s: Snapshot,
  grant: AdminDocumentEntitlement | null,
) {
  if (proposal.mode !== 'two_person' || proposal.maxBytesPerWorkspace !== null ||
      !grant || grant.maxBytesPerWorkspace !== null || proposal.expectedVersion !== s.version) return false;
  const usage = createHash('sha256').update(JSON.stringify([
    s.workspaceCount, s.pendingCount, s.companies.map(c => [c.companyId, c.count, c.pendingCount]),
  ])).digest('hex');
  return proposal.snapshot === createHash('sha256').update(JSON.stringify([
    s.workspaceId, s.version, s.maxPerWorkspace, s.maxPerCompany, s.workspaceCount, s.pendingCount,
    usage, grant.revision, grant.maxPerWorkspace, grant.maxPerCompany, grant.validUntil,
  ])).digest('hex');
}

export function fingerprint(s: Snapshot, grant: AdminDocumentEntitlement | null) {
  return createHash('sha256').update(JSON.stringify([
    s.workspaceId, s.version, s.maxPerWorkspace, s.maxPerCompany, s.maxBytesPerWorkspace,
    s.workspaceCount, s.pendingCount, s.workspaceBytes, s.pendingBytes,
    s.usageDigest, grant?.revision,
    grant?.maxPerWorkspace, grant?.maxPerCompany,
    grant?.maxBytesPerWorkspace?.toString() ?? null, grant?.validUntil,
  ])).digest('hex');
}

function validate(
  change: {
    expectedVersion: number;
    maxPerWorkspace: number;
    maxPerCompany: number;
    maxBytesPerWorkspace: bigint | null;
    snapshot: string;
  },
  current: Snapshot,
  grant: AdminDocumentEntitlement | null,
  persistedProposal?: AdminDocumentChange,
) {
  if (
    !grant ||
    grant.validUntil.getTime() <= Date.now() ||
    change.maxPerWorkspace > grant.maxPerWorkspace ||
    change.maxPerCompany > grant.maxPerCompany ||
    (change.maxBytesPerWorkspace === null
      ? grant.maxBytesPerWorkspace !== null && BigInt(current.maxBytesPerWorkspace) > grant.maxBytesPerWorkspace
      : grant.maxBytesPerWorkspace === null ||
        change.maxBytesPerWorkspace < MIN_BYTES_PER_WORKSPACE ||
        change.maxBytesPerWorkspace > grant.maxBytesPerWorkspace)
  ) {
    throw new ForbiddenException({ code: 'ENTITLEMENT_REQUIRED' });
  }
  if (change.expectedVersion !== current.version ||
      (change.snapshot !== fingerprint(current, grant) &&
       !(persistedProposal && legacyProposalMatches(persistedProposal, current, grant)))) {
    throw new ConflictException({ code: 'PREVIEW_CHANGED' });
  }
  return grant;
}

async function serialize(tx: Tx, workspace: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspace}::uuid::text, 12221500))`;
}

const visible = {
  id: true,
  state: true,
  mode: true,
  createdAt: true,
  expiresAt: true,
  expectedVersion: true,
  maxPerCompany: true,
  maxPerWorkspace: true,
  maxBytesPerWorkspace: true,
  reason: true,
  snapshot: true,
} as const;

function serializeEntitlement(entitlement: AdminDocumentEntitlement | null) {
  if (!entitlement) return null;
  return {
    workspaceId: entitlement.workspaceId,
    maxPerWorkspace: entitlement.maxPerWorkspace,
    maxPerCompany: entitlement.maxPerCompany,
    maxBytesPerWorkspace: entitlement.maxBytesPerWorkspace?.toString() ?? null,
    validUntil: entitlement.validUntil.toISOString(),
    revision: entitlement.revision,
  };
}

@Injectable()
export class AdminDocumentLimitsService {
  constructor(private readonly db: AdminDatabase, private readonly access: AdminAccessService) {}

  private async current(actor: AdminActor, workspace: string, requestId?: string) {
    await this.db.$transaction(tx => this.access.require(tx, actor, workspace, 'diagnose'));
    return readLimits(actor.opsUserId, workspace, requestId);
  }

  async inspect(actor: AdminActor, workspaceId: string, requestId?: string) {
    const s = await this.current(actor, workspaceId, requestId);
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      const entitlement = await tx.adminDocumentEntitlement.findUnique({ where: { workspaceId } });
      const configuredRow = await tx.workspaceStorageQuota.findUnique({
        where: { workspaceId },
        select: {
          maxDocumentsPerWorkspace: true,
          maxDocumentsPerCompany: true,
          maxBytesPerWorkspace: true,
        },
      });
      const configured = configuredRow ? {
        maxDocumentsPerWorkspace: configuredRow.maxDocumentsPerWorkspace,
        maxDocumentsPerCompany: configuredRow.maxDocumentsPerCompany,
        maxBytesPerWorkspace: configuredRow.maxBytesPerWorkspace.toString(),
      } : null;
      const grants = await this.access.list(tx, actor);
      const canManage = grants.find(g => g.id === workspaceId)?.actions.some(a => a.startsWith('quota.'));
      const changes = canManage ? await tx.adminDocumentChange.findMany({
        where: { workspaceId, OR: [{ state: 'pending' }, { state: 'proposed', expiresAt: { gt: new Date() } }] },
        orderBy: [{ state: 'asc' }, { createdAt: 'desc' }],
        take: 30,
        select: { ...visible, requester: true, authorizationVersion: true },
      }) : [];
      await tx.adminDocumentAudit.create({
        data: {
          actor: actor.opsUserId,
          workspaceId,
          action: 'inspect',
          detail: { requestId: requestId ?? null, version: s.version },
        },
      });
      const history = canManage ? await tx.adminDocumentAudit.findMany({
        where: { workspaceId, operationId: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { action: true, operationId: true, createdAt: true },
      }) : [];
      const requesters = await this.access.proposalGrants(
        tx,
        actor,
        workspaceId,
        changes.filter(c => c.state === 'proposed').map(c => c.requester),
      );
      const snapshot = fingerprint(s, entitlement);
      return {
        current: s,
        snapshot,
        configured,
        history,
        changes: changes.flatMap(({ requester, authorizationVersion, maxBytesPerWorkspace, ...change }) =>
          change.state === 'pending' || requesters.get(requester)?.revision === authorizationVersion
            ? [{
                ...change,
                // Only the view is adapted. Approval still checks the untouched persisted snapshot.
                snapshot: change.state === 'proposed' &&
                  legacyProposalMatches({ ...change, maxBytesPerWorkspace }, s, entitlement)
                  ? snapshot : change.snapshot,
                maxBytesPerWorkspace: maxBytesPerWorkspace?.toString() ?? null,
                own: requester === actor.opsUserId,
              }]
            : [],
        ),
        entitlement: serializeEntitlement(entitlement),
      };
    });
  }

  /** Authorized single-actor direct apply (`quota.change`), writing exact counts + optional workspace bytes limit. */
  async applyDirect(actor: AdminActor, workspaceId: string, input: LimitChangeInput) {
    const current = await this.current(actor, workspaceId);
    const id = input.operationId;
    const targetBytes = input.maxBytesPerWorkspace !== undefined ? BigInt(input.maxBytesPerWorkspace) : null;
    const where = { workspaceId_id: { workspaceId, id } };

    const dispatch = await this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      await this.access.require(tx, actor, workspaceId, 'quota.change');
      const old = await tx.adminDocumentChange.findUnique({ where });
      if (old) {
        if (
          old.mode !== 'direct' ||
          old.requester !== actor.opsUserId ||
          old.expectedVersion !== input.expectedVersion ||
          old.maxPerWorkspace !== input.maxPerWorkspace ||
          old.maxPerCompany !== input.maxPerCompany ||
          old.maxBytesPerWorkspace !== targetBytes ||
          old.reason !== input.reason ||
          old.snapshot !== input.snapshot
        ) {
          throw new ConflictException({ code: 'OPERATION_MISMATCH' });
        }
        if (old.state === 'applied' || old.state === 'superseded') {
          return { id, state: old.state };
        }
        if (old.state === 'pending') {
          const reconciled = await this.reconcilePendingRow(tx, actor, old, current);
          return { id, state: reconciled.state };
        }
        throw new ConflictException({ code: 'OPERATION_MISMATCH' });
      }
      if (await tx.adminDocumentChange.count({ where: { workspaceId, state: 'pending' } })) {
        throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
      }
      const grant = validate(
        {
          expectedVersion: input.expectedVersion,
          maxPerWorkspace: input.maxPerWorkspace,
          maxPerCompany: input.maxPerCompany,
          maxBytesPerWorkspace: targetBytes,
          snapshot: input.snapshot,
        },
        current,
        await tx.adminDocumentEntitlement.findUnique({ where: { workspaceId } }),
      );
      const authority = (await this.access.proposalGrants(tx, actor, workspaceId, [actor.opsUserId])).get(actor.opsUserId);
      if (!authority) throw new ForbiddenException();

      const sentAt = new Date();
      const expiresAt = new Date(Math.min(Date.now() + 10 * 60_000, grant.validUntil.getTime(), authority.until));
      const deadline = Math.min(sentAt.getTime() + 15_000, expiresAt.getTime());
      const command = {
        operationId: id,
        expectedUsage: current.usageDigest,
        expectedVersion: input.expectedVersion,
        version: input.expectedVersion + 1,
        maxPerWorkspace: input.maxPerWorkspace,
        maxPerCompany: input.maxPerCompany,
        ...(targetBytes !== null ? { maxBytesPerWorkspace: targetBytes.toString() } : {}),
      };
      await tx.adminDocumentChange.create({
        data: {
          id,
          workspaceId,
          requester: actor.opsUserId,
          reviewer: actor.opsUserId,
          sessionId: actor.sessionId,
          authorizationVersion: authority.revision,
          expectedVersion: input.expectedVersion,
          maxPerWorkspace: input.maxPerWorkspace,
          maxPerCompany: input.maxPerCompany,
          maxBytesPerWorkspace: targetBytes,
          mode: 'direct',
          reason: input.reason,
          snapshot: input.snapshot,
          state: 'pending',
          expiresAt,
          updatedAt: sentAt,
        },
      });
      await tx.adminDocumentAudit.create({
        data: {
          actor: actor.opsUserId,
          workspaceId,
          operationId: id,
          action: 'direct_applied_requested',
          detail: {
            expectedVersion: input.expectedVersion,
            state: 'pending',
            before: [current.maxPerWorkspace, current.maxPerCompany, current.maxBytesPerWorkspace],
            after: [input.maxPerWorkspace, input.maxPerCompany, targetBytes?.toString() ?? current.maxBytesPerWorkspace],
            entitlement: grant.revision,
          },
        },
      });
      return { command, deadline };
    });

    if (!('command' in dispatch) || !dispatch.command) return dispatch;
    // No external I/O under a DB lock. Inconclusive responses leave a single reconcilable pending row.
    const ack = await applyLimits(actor.opsUserId, workspaceId, dispatch.command, dispatch.deadline);
    return this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      await this.access.require(tx, actor, workspaceId, 'quota.change');
      const row = await tx.adminDocumentChange.findUniqueOrThrow({ where });
      const result = row.state === 'pending' ? await this.recordReceipt(tx, actor, row, ack) : { state: row.state };
      return { id, ...result };
    });
  }

  /** Legacy two-person proposal path (kept for backwards compatibility with existing proposals). */
  async propose(actor: AdminActor, workspaceId: string, input: LimitChangeInput) {
    const current = await this.current(actor, workspaceId);
    const targetBytes = input.maxBytesPerWorkspace !== undefined ? BigInt(input.maxBytesPerWorkspace) : null;
    return this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      await this.access.require(tx, actor, workspaceId, 'quota.change');
      const { operationId: id, maxBytesPerWorkspace: _rawBytes, ...data } = input;
      const old = await tx.adminDocumentChange.findUnique({ where: { workspaceId_id: { workspaceId, id } } });
      if (old) {
        if (
          old.mode !== 'two_person' ||
          old.requester !== actor.opsUserId ||
          old.maxBytesPerWorkspace !== targetBytes ||
          Object.entries(data).some(([k, value]) => old[k as keyof typeof data] !== value)
        ) {
          throw new ConflictException({ code: 'OPERATION_MISMATCH' });
        }
        return { id, state: old.state };
      }
      const grant = validate(
        { ...data, maxBytesPerWorkspace: targetBytes },
        current,
        await tx.adminDocumentEntitlement.findUnique({ where: { workspaceId } }),
      );
      if (await tx.adminDocumentChange.count({ where: { workspaceId, state: 'pending' } })) {
        throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
      }
      const authority = (await this.access.proposalGrants(tx, actor, workspaceId, [actor.opsUserId])).get(actor.opsUserId);
      if (!authority) throw new ForbiddenException();
      const saved = await tx.adminDocumentChange.create({
        data: {
          ...data,
          maxBytesPerWorkspace: targetBytes,
          mode: 'two_person',
          id,
          workspaceId,
          requester: actor.opsUserId,
          sessionId: actor.sessionId,
          authorizationVersion: authority.revision,
          state: 'proposed',
          expiresAt: new Date(Math.min(Date.now() + 10 * 60_000, grant.validUntil.getTime(), authority.until)),
        },
        select: visible,
      });
      await tx.adminDocumentAudit.create({
        data: {
          actor: actor.opsUserId,
          workspaceId,
          operationId: id,
          action: 'proposed',
          detail: {
            ...data,
            maxBytesPerWorkspace: targetBytes?.toString() ?? null,
            before: [current.maxPerWorkspace, current.maxPerCompany, current.maxBytesPerWorkspace],
            companies: current.companies.map(c => [c.companyId, c.count, c.pendingCount]),
            entitlement: grant.revision,
          },
        },
      });
      return { ...saved, maxBytesPerWorkspace: saved.maxBytesPerWorkspace?.toString() ?? null };
    });
  }

  /** Reconcile a single pending operation (direct or two-person) without ever re-sending an unknown write. */
  async reconcile(actor: AdminActor, workspaceId: string, id: string) {
    const current = await this.current(actor, workspaceId);
    const where = { workspaceId_id: { workspaceId, id } };
    return this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      const grants = await this.access.list(tx, actor);
      const scope = grants.find(g => g.id === workspaceId);
      if (!scope) throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${scope.id}, true)`;
      const row = await tx.adminDocumentChange.findUnique({ where });
      if (!row) throw new NotFoundException();
      if (row.mode === 'direct') {
        if (!scope.actions.includes('quota.change') && !scope.actions.includes('quota.approve')) {
          throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
        }
      } else {
        if (!scope.actions.includes('quota.approve') || row.requester === actor.opsUserId) {
          throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
        }
      }
      if (row.state === 'applied' || row.state === 'superseded') return { state: row.state };
      if (row.state !== 'pending') throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
      return this.reconcilePendingRow(tx, actor, row, current);
    });
  }

  /** Legacy two-person approval path (preserves strict requester !== reviewer separation for legacy proposals). */
  async approve(actor: AdminActor, workspaceId: string, id: string) {
    const current = await this.current(actor, workspaceId);
    const where = { workspaceId_id: { workspaceId, id } };
    const dispatch = await this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      await this.access.require(tx, actor, workspaceId, 'quota.approve');
      const row = await tx.adminDocumentChange.findUnique({ where });
      if (!row) throw new NotFoundException();
      if (row.mode === 'direct') {
        if (row.state === 'applied' || row.state === 'superseded') return { state: row.state };
        if (row.state === 'pending') return this.reconcilePendingRow(tx, actor, row, current);
        throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
      }
      if (row.requester === actor.opsUserId) throw new ForbiddenException();
      if (row.state === 'applied' || row.state === 'superseded') return { state: row.state };
      if (row.state === 'pending') {
        return this.reconcilePendingRow(tx, actor, row, current);
      }
      if (row.expiresAt.getTime() <= Date.now() || (row.reviewer && row.reviewer !== actor.opsUserId)) {
        throw new ConflictException({ code: 'APPROVAL_EXPIRED' });
      }
      const authority = (await this.access.proposalGrants(tx, actor, workspaceId, [row.requester])).get(row.requester);
      if (!authority || authority.revision !== row.authorizationVersion) {
        await tx.adminDocumentChange.update({ where, data: { state: 'superseded' } });
        await tx.adminDocumentAudit.create({
          data: {
            actor: actor.opsUserId,
            workspaceId,
            operationId: id,
            action: 'requester_invalidated',
            detail: { expectedVersion: row.expectedVersion },
          },
        });
        return { invalidated: true };
      }
      validate(row, current, await tx.adminDocumentEntitlement.findUnique({ where: { workspaceId } }), row);
      const other = await tx.adminDocumentChange.findFirst({ where: { workspaceId, state: 'pending', id: { not: id } } });
      if (other) throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
      const command = {
        operationId: id,
        expectedUsage: current.usageDigest,
        expectedVersion: row.expectedVersion,
        version: row.expectedVersion + 1,
        maxPerWorkspace: row.maxPerWorkspace,
        maxPerCompany: row.maxPerCompany,
        ...(row.maxBytesPerWorkspace !== null ? { maxBytesPerWorkspace: row.maxBytesPerWorkspace.toString() } : {}),
      };
      const sentAt = new Date();
      const deadline = Math.min(sentAt.getTime() + 15_000, row.expiresAt.getTime());
      await tx.adminDocumentChange.update({ where, data: { state: 'pending', reviewer: actor.opsUserId, updatedAt: sentAt } });
      await tx.adminDocumentAudit.create({
        data: {
          actor: actor.opsUserId,
          workspaceId,
          operationId: id,
          action: 'approved',
          detail: command,
        },
      });
      return { command, deadline };
    });
    // Report a conflict only after committing the invalidation and its audit.
    if ('invalidated' in dispatch) throw new ConflictException({ code: 'REQUESTER_AUTHORIZATION_CHANGED' });
    if (!('command' in dispatch) || !dispatch.command) return dispatch;
    // No external I/O under a DB lock. Inconclusive responses leave a single reconcilable pending row.
    const ack = await applyLimits(actor.opsUserId, workspaceId, dispatch.command, dispatch.deadline);
    return this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      await this.access.require(tx, actor, workspaceId, 'quota.approve');
      const row = await tx.adminDocumentChange.findUniqueOrThrow({ where });
      return row.state === 'pending' ? this.recordReceipt(tx, actor, row, ack) : { state: row.state };
    });
  }

  private async reconcilePendingRow(tx: Tx, actor: AdminActor, row: AdminDocumentChange, current: Snapshot) {
    const { workspaceId, id } = row;
    // A lost reply is reconciled by exact operation + version, never by matching amounts alone.
    if (current.version > row.expectedVersion) return this.recordReceipt(tx, actor, row, current);
    // The engine observes this under the admission lock and checks the same
    // absolute deadline again before committing. Never re-send an unknown write.
    if (current.version !== row.expectedVersion || Date.parse(current.observedAt) <= row.updatedAt.getTime() + 30_000) {
      return { state: 'pending' as const };
    }
    await tx.adminDocumentChange.update({ where: { workspaceId_id: { workspaceId, id } }, data: { state: 'superseded' } });
    await tx.adminDocumentAudit.create({
      data: {
        actor: actor.opsUserId,
        workspaceId,
        operationId: id,
        action: 'expired_unapplied',
        detail: { observedAt: current.observedAt, version: current.version, state: 'superseded' },
      },
    });
    return { state: 'superseded' as const };
  }

  private async recordReceipt(tx: Tx, actor: AdminActor, row: AdminDocumentChange, ack: Snapshot) {
    const { workspaceId, id } = row;
    if (ack.version <= row.expectedVersion) throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
    const exact =
      ack.operationId === id &&
      ack.version === row.expectedVersion + 1 &&
      ack.maxPerWorkspace === row.maxPerWorkspace &&
      ack.maxPerCompany === row.maxPerCompany &&
      (row.maxBytesPerWorkspace === null || ack.maxBytesPerWorkspace === row.maxBytesPerWorkspace.toString());
    if (ack.operationId === id && !exact) throw new ConflictException({ code: 'RECEIPT_MISMATCH' });
    const state = exact ? 'applied' : 'superseded';
    if (exact) {
      const values = {
        maxDocumentsPerWorkspace: row.maxPerWorkspace,
        maxDocumentsPerCompany: row.maxPerCompany,
        // A count-only command never changes contracted bytes on an existing space.
        ...(row.maxBytesPerWorkspace !== null ? { maxBytesPerWorkspace: row.maxBytesPerWorkspace } : {}),
        updatedBy: row.reviewer ?? row.requester,
      };
      await tx.workspaceStorageQuota.upsert({
        where: { workspaceId },
        create: { workspaceId, maxBytesPerWorkspace: BigInt(ack.maxBytesPerWorkspace), ...values },
        update: values,
      });
    }
    await tx.adminDocumentChange.update({ where: { workspaceId_id: { workspaceId, id } }, data: { state } });
    await tx.adminDocumentAudit.create({
      data: {
        actor: actor.opsUserId,
        workspaceId,
        operationId: id,
        action: state,
        detail: { version: ack.version, operationId: ack.operationId, observedAt: ack.observedAt, state },
      },
    });
    return { state };
  }
}
