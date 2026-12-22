import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, AdminDocumentChange, AdminDocumentEntitlement } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AdminDatabase } from './admin-database.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { applyLimits, readLimits } from './engine-admin.client.js';

type Tx = Prisma.TransactionClient;
type Snapshot = Awaited<ReturnType<typeof readLimits>>;
type Proposal = Pick<AdminDocumentChange, 'maxPerWorkspace' | 'maxPerCompany' | 'snapshot' | 'reason' | 'expectedVersion'> &
  { operationId: string };

function fingerprint(s: Snapshot, grant: AdminDocumentEntitlement | null) {
  return createHash('sha256').update(JSON.stringify([
    s.workspaceId, s.version, s.maxPerWorkspace, s.maxPerCompany, s.workspaceCount, s.pendingCount,
    s.usageDigest, grant?.revision,
    grant?.maxPerWorkspace, grant?.maxPerCompany, grant?.validUntil,
  ])).digest('hex');
}

function validate(change: Omit<Proposal, 'operationId'>, current: Snapshot, grant: AdminDocumentEntitlement | null) {
  if (!grant || grant.validUntil.getTime() <= Date.now() ||
      change.maxPerWorkspace > grant.maxPerWorkspace || change.maxPerCompany > grant.maxPerCompany) {
    throw new ForbiddenException({ code: 'ENTITLEMENT_REQUIRED' });
  }
  if (change.expectedVersion !== current.version || change.snapshot !== fingerprint(current, grant)) {
    throw new ConflictException({ code: 'PREVIEW_CHANGED' });
  }
  return grant;
}

async function serialize(tx: Tx, workspace: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspace}::uuid::text, 12221500))`;
}
const visible = { id: true, state: true, createdAt: true, expiresAt: true, expectedVersion: true,
  maxPerCompany: true, maxPerWorkspace: true, reason: true, snapshot: true } as const;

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
      const configured = await tx.workspaceStorageQuota.findUnique({ where: { workspaceId },
        select: { maxDocumentsPerWorkspace: true, maxDocumentsPerCompany: true } });
      const grants = await this.access.list(tx, actor);
      const canManage = grants.find(g => g.id === workspaceId)?.actions.some(a => a.startsWith('quota.'));
      const changes = canManage ? await tx.adminDocumentChange.findMany({
        where: { workspaceId, OR: [{ state: 'pending' }, { state: 'proposed', expiresAt: { gt: new Date() } }] },
        orderBy: [{ state: 'asc' }, { createdAt: 'desc' }], take: 30, select: { ...visible, requester: true, authorizationVersion: true },
      }) : [];
      await tx.adminDocumentAudit.create({ data: { actor: actor.opsUserId, workspaceId, action: 'inspect',
        detail: { requestId: requestId ?? null, version: s.version } } });
      const history = canManage ? await tx.adminDocumentAudit.findMany({
        where: { workspaceId, operationId: { not: null } }, orderBy: { createdAt: 'desc' }, take: 20,
        select: { action: true, operationId: true, createdAt: true },
      }) : [];
      const requesters = await this.access.proposalGrants(tx, actor, workspaceId,
        changes.filter(c => c.state === 'proposed').map(c => c.requester));
      return { current: s, snapshot: fingerprint(s, entitlement), configured, history,
        changes: changes.flatMap(({ requester, authorizationVersion, ...change }) =>
          change.state === 'pending' || requesters.get(requester)?.revision === authorizationVersion
            ? [{ ...change, own: requester === actor.opsUserId }] : []), entitlement };
    });
  }

  async propose(actor: AdminActor, workspaceId: string, input: Proposal) {
    const current = await this.current(actor, workspaceId);
    return this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      await this.access.require(tx, actor, workspaceId, 'quota.change');
      const { operationId: id, ...data } = input;
      const old = await tx.adminDocumentChange.findUnique({ where: { workspaceId_id: { workspaceId, id } } });
      if (old) {
        if (old.requester !== actor.opsUserId || Object.entries(data).some(([k, value]) => old[k as keyof typeof data] !== value)) {
          throw new ConflictException({ code: 'OPERATION_MISMATCH' });
        }
        return { id, state: old.state };
      }
      const grant = validate(input, current, await tx.adminDocumentEntitlement.findUnique({ where: { workspaceId } }));
      if (await tx.adminDocumentChange.count({ where: { workspaceId, state: 'pending' } })) {
        throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
      }
      const authority = (await this.access.proposalGrants(tx, actor, workspaceId, [actor.opsUserId])).get(actor.opsUserId);
      if (!authority) throw new ForbiddenException();
      const saved = await tx.adminDocumentChange.create({ data: {
        ...data, id, workspaceId, requester: actor.opsUserId, sessionId: actor.sessionId,
        authorizationVersion: authority.revision, state: 'proposed',
        expiresAt: new Date(Math.min(Date.now() + 10 * 60_000, grant.validUntil.getTime(), authority.until)),
      }, select: visible });
      await tx.adminDocumentAudit.create({ data: { actor: actor.opsUserId, workspaceId, operationId: id,
        action: 'proposed', detail: { ...data, before: [current.maxPerWorkspace, current.maxPerCompany],
          companies: current.companies.map(c => [c.companyId, c.count, c.pendingCount]), entitlement: grant.revision } } });
      return saved;
    });
  }

  async approve(actor: AdminActor, workspaceId: string, id: string) {
    const current = await this.current(actor, workspaceId);
    const where = { workspaceId_id: { workspaceId, id } };
    const dispatch = await this.db.$transaction(async tx => {
      await serialize(tx, workspaceId);
      await this.access.require(tx, actor, workspaceId, 'quota.approve');
      const row = await tx.adminDocumentChange.findUnique({ where });
      if (!row) throw new NotFoundException();
      if (row.requester === actor.opsUserId) throw new ForbiddenException();
      if (row.state === 'applied' || row.state === 'superseded') return { state: row.state };
      // A lost reply is reconciled by exact operation + version, never by matching amounts alone.
      if (row.state === 'pending') {
        if (current.version > row.expectedVersion) return this.recordReceipt(tx, actor, row, current);
        // The engine observes this under the admission lock and checks the same
        // absolute deadline again before committing. Never re-send an unknown write.
        if (current.version !== row.expectedVersion || Date.parse(current.observedAt) <= row.updatedAt.getTime() + 30_000) {
          return { state: 'pending' };
        }
        await tx.adminDocumentChange.update({ where, data: { state: 'superseded' } });
        await tx.adminDocumentAudit.create({ data: { actor: actor.opsUserId, workspaceId, operationId: id,
          action: 'expired_unapplied', detail: { observedAt: current.observedAt, version: current.version } } });
        return { state: 'superseded' };
      }
      if (row.expiresAt.getTime() <= Date.now() || (row.reviewer && row.reviewer !== actor.opsUserId)) {
        throw new ConflictException({ code: 'APPROVAL_EXPIRED' });
      }
      const authority = (await this.access.proposalGrants(tx, actor, workspaceId, [row.requester])).get(row.requester);
      if (!authority || authority.revision !== row.authorizationVersion) {
        await tx.adminDocumentChange.update({ where, data: { state: 'superseded' } });
        await tx.adminDocumentAudit.create({ data: { actor: actor.opsUserId, workspaceId, operationId: id,
          action: 'requester_invalidated', detail: { expectedVersion: row.expectedVersion } } });
        return { invalidated: true };
      }
      validate(row, current, await tx.adminDocumentEntitlement.findUnique({ where: { workspaceId } }));
      const other = await tx.adminDocumentChange.findFirst({ where: { workspaceId, state: 'pending', id: { not: id } } });
      if (other) throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
      const command = { operationId: id, expectedUsage: current.usageDigest, expectedVersion: row.expectedVersion, version: row.expectedVersion + 1,
        maxPerWorkspace: row.maxPerWorkspace, maxPerCompany: row.maxPerCompany };
      const sentAt = new Date();
      const deadline = Math.min(sentAt.getTime() + 15_000, row.expiresAt.getTime());
      await tx.adminDocumentChange.update({ where, data: { state: 'pending', reviewer: actor.opsUserId, updatedAt: sentAt } });
      await tx.adminDocumentAudit.create({ data: { actor: actor.opsUserId, workspaceId,
        operationId: id, action: 'approved', detail: command } });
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

  private async recordReceipt(tx: Tx, actor: AdminActor, row: AdminDocumentChange, ack: Snapshot) {
    const { workspaceId, id } = row;
    if (ack.version <= row.expectedVersion) throw new ConflictException({ code: 'RECONCILE_REQUIRED' });
    const exact = ack.operationId === id && ack.version === row.expectedVersion + 1 &&
      ack.maxPerWorkspace === row.maxPerWorkspace && ack.maxPerCompany === row.maxPerCompany;
    if (ack.operationId === id && !exact) throw new ConflictException({ code: 'RECEIPT_MISMATCH' });
    const state = exact ? 'applied' : 'superseded';
    if (exact) {
      const values = { maxDocumentsPerWorkspace: row.maxPerWorkspace, maxDocumentsPerCompany: row.maxPerCompany,
        updatedBy: row.reviewer };
      await tx.workspaceStorageQuota.upsert({ where: { workspaceId }, create: { workspaceId, ...values }, update: values });
    }
    await tx.adminDocumentChange.update({ where: { workspaceId_id: { workspaceId, id } }, data: { state } });
    await tx.adminDocumentAudit.create({ data: { actor: actor.opsUserId, workspaceId, operationId: id,
      action: state, detail: { version: ack.version, operationId: ack.operationId, observedAt: ack.observedAt } } });
    return { state };
  }
}
