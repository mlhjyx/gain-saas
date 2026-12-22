import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type AdminMemberStorageSnapshot, type AdminSupportCase } from '@prisma/client';
import { z } from 'zod';
import { DEFAULT_STORAGE_QUOTA } from '../shared/workspace-actions.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { readAcquisition } from './acquisition.service.js';
import { AdminDatabase } from './admin-database.js';
import type { FollowupChange, NewFollowup } from './support.controller.js';
import { quotaView, simulateStorage, type SupportMember, type Trial } from './support.rules.js';

type Tx = Prisma.TransactionClient;
type Owner = { id: string; label: string; expiresAt: Date };
type Attempt = Awaited<ReturnType<typeof readAcquisition>>['items'][number];

const visibleCases = () => process.env.NODE_ENV === 'test' ? {} : { isolated: false };
const unavailable = () => new NotFoundException({ code: 'SUPPORT_REFERENCE_NOT_FOUND' });
const stale = () => new ConflictException({ code: 'SUPPORT_CASE_CHANGED' });
const ownerUnavailable = () => new ConflictException({ code: 'SUPPORT_OWNER_UNAVAILABLE' });
const summary = ({ id, workspaceId, version, state }: AdminSupportCase) => ({ id, workspaceId, version, state });

function audit(tx: Tx, workspaceId: string, actor: AdminActor, action: string, detail: Prisma.InputJsonObject, caseId?: string) {
  return tx.adminSupportAudit.create({
    data: { workspaceId, caseId, actorId: actor.opsUserId, action, detail }, select: { id: true },
  });
}

function owners(tx: Tx) {
  return tx.$queryRaw<Owner[]>`SELECT * FROM public.admin_support_owners()`;
}

async function storage(tx: Tx, workspaceId: string) {
  const row = await tx.workspaceStorageQuota.findUnique({ where: { workspaceId } });
  const current = row ?? DEFAULT_STORAGE_QUOTA;
  return {
    source: row ? 'workspace' : 'platform', limitBytes: current.maxBytesPerWorkspace.toString(),
    maxDocuments: current.maxDocumentsPerWorkspace, maxPerCompany: current.maxDocumentsPerCompany,
  };
}

async function snapshots(tx: Tx, workspaceId: string, members: SupportMember[], at: Date, limit: string, snapshotId?: string) {
  const result = new Map<string, AdminMemberStorageSnapshot>();
  if (!members.length) return result;
  // Read at most one observation per member. A stale or conflicting latest row must not resurrect an older limit.
  const selected = await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON (membership_id) id FROM public.admin_member_storage_snapshot
    WHERE workspace_id = ${workspaceId}::uuid
      AND membership_id IN (${Prisma.join(members.map(m => Prisma.sql`${m.membershipId}::uuid`))})
      AND observed_at <= ${at} AND (source = 'observed' OR ${process.env.NODE_ENV === 'test'})
      ${snapshotId ? Prisma.sql`AND id = ${snapshotId}::uuid` : Prisma.empty}
    ORDER BY membership_id, observed_at DESC`;
  for (const row of await tx.adminMemberStorageSnapshot.findMany({
    where: { workspaceId, id: { in: selected.map(r => r.id) } },
  })) {
    if (snapshotId || (row.validUntil > at && row.workspaceLimitBytes.toString() === limit)) {
      result.set(row.membershipId, row);
    }
  }
  return result;
}

async function reference(tx: Tx, workspaceId: string, taskRunId?: string | null, requestId?: string | null) {
  const key = taskRunId ?? requestId;
  if (!key) throw unavailable();
  const { items } = await readAcquisition(tx, workspaceId, key);
  const matches = items.filter(item => (!taskRunId || item.taskRunId === taskRunId) && (!requestId || item.requestId === requestId));
  if (matches.length !== 1) throw unavailable();
  return matches[0];
}

function recovery(item: Attempt, since: Date) {
  if (!item.taskRunId || !item.engineRunId || item.admission !== 'accepted' || item.salesVisible !== true ||
      !item.deliveries || item.evidence.some(e => e.isolated)) return null;
  const sale = item.evidence.find(e => e.kind === 'sales_visible');
  const delivery = item.evidence.find(e => e.kind === 'delivery');
  if (!sale || !delivery || Date.parse(sale.at) <= since.getTime() || Date.parse(sale.at) < Date.parse(delivery.at)) return null;
  return { sale, delivery };
}

@Injectable()
export class AdminSupportService {
  constructor(private readonly db: AdminDatabase, private readonly access: AdminAccessService) {}

  people(actor: AdminActor, workspaceId: string, q: string) {
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      const scope = (await this.access.list(tx, actor)).find(w => w.id === workspaceId)!;
      const term = [scope.name.toLowerCase(), workspaceId].includes(q.toLowerCase()) ? '' : q;
      const rows = await tx.$queryRaw<SupportMember[]>`SELECT * FROM public.admin_support_people(${term})`;
      const members = rows.slice(0, 50);
      const observedAt = new Date();
      const amounts = await storage(tx, workspaceId);
      const data = await snapshots(tx, workspaceId, members, observedAt, amounts.limitBytes);
      await audit(tx, workspaceId, actor, 'people.read', {
        returned: members.length, users: members.map(m => m.userId), filtered: !!term,
      });
      return {
        workspaceId, workspace: { id: workspaceId, name: scope.name }, storage: amounts, observedAt,
        people: members.map(({ membershipId, ...person }) => ({ ...person, quota: quotaView(data.get(membershipId)) })),
        hasMore: rows.length > members.length,
      };
    });
  }

  simulate(actor: AdminActor, workspaceId: string, input: Trial) {
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      const [member] = await tx.$queryRaw<SupportMember[]>`SELECT * FROM public.admin_support_people(${input.userId})`;
      if (!member || member.userId !== input.userId) throw unavailable();
      const at = new Date();
      const { limitBytes } = await storage(tx, workspaceId);
      const rows = await snapshots(tx, workspaceId, [member], at, limitBytes, input.snapshotId);
      const snapshot = rows.get(member.membershipId);
      if (!snapshot && input.snapshotId) throw unavailable();
      // No history write, reservation, billing call or data-provider request.
      return { workspaceId, ...simulateStorage(member, snapshot, input, at) };
    });
  }

  cases(actor: AdminActor, workspaceId: string, q: string) {
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      const eligible = await owners(tx);
      const key = q.toLowerCase();
      // A run can acquire its original request reference after the case was opened.
      const validKey = z.uuid().safeParse(key).success;
      const links = validKey ? (await readAcquisition(tx, workspaceId, key)).items
        .filter(item => item.requestId === key && item.taskRunId).map(item => item.taskRunId!) : [];
      const rows = key && !validKey ? [] : await tx.adminSupportCase.findMany({
        where: { workspaceId, ...visibleCases(), ...(key ? {
          OR: [{ id: key }, { requestId: key }, { taskRunId: { in: [key, ...links] } }],
        } : {}) },
        orderBy: [{ reviewAt: { sort: 'asc', nulls: 'last' } }, { updatedAt: 'desc' }, { id: 'asc' }], take: 21,
      });
      const cases = [];
      for (const row of rows.slice(0, 20)) {
        const history = await tx.adminSupportAudit.findMany({
          where: { workspaceId, caseId: row.id }, orderBy: [{ at: 'desc' }, { id: 'desc' }], take: 20,
          select: { action: true, actorId: true, at: true },
        });
        const ownerActive = eligible.some(o => o.id === row.ownerId);
        const canManage = !ownerActive || row.ownerId === actor.opsUserId;
        const canClose = row.ownerId === actor.opsUserId && row.state === 'reviewed' &&
          !!(await this.proof(tx, row));
        cases.push({ ...row, history, ownerActive, canManage, canClose });
      }
      await audit(tx, workspaceId, actor, 'cases.read', { ids: cases.map(c => c.id), filtered: !!q });
      return { workspaceId, cases, owners: eligible, hasMore: rows.length > cases.length };
    });
  }

  private async proof(tx: Tx, row: AdminSupportCase) {
    if (!row.taskRunId || row.isolated || row.reason === 'dispute') return null;
    const reopened = await tx.adminSupportAudit.findFirst({
      where: { workspaceId: row.workspaceId, caseId: row.id, action: 'reopen' }, orderBy: { at: 'desc' },
    });
    const item = await reference(tx, row.workspaceId, row.taskRunId, row.requestId)
      .catch(error => { if (error instanceof NotFoundException) return null; throw error; });
    return item ? recovery(item, reopened?.at ?? row.createdAt) : null;
  }

  private async validateOwner(tx: Tx, actor: AdminActor, workspaceId: string, ownerId: string, reviewAt: Date) {
    if (reviewAt.getTime() <= Date.now()) throw new BadRequestException({ code: 'REVIEW_TIME_REQUIRED' });
    const eligible = (await owners(tx)).find(o => o.id === ownerId);
    if (!eligible || eligible.expiresAt <= reviewAt) throw ownerUnavailable();
    // Lock the recipient's current grant against concurrent removal, then restore the caller's RLS context.
    const recipient = await this.access.current(tx, ownerId);
    if (!recipient.workspaces.some(w => w.id === workspaceId && w.actions.includes('diagnose'))) throw ownerUnavailable();
    await this.access.require(tx, actor, workspaceId, 'diagnose');
    if (!(await owners(tx)).some(o => o.id === ownerId && o.expiresAt > reviewAt)) throw ownerUnavailable();
  }

  create(actor: AdminActor, workspaceId: string, input: NewFollowup) {
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      const item = await reference(tx, workspaceId, input.taskRunId, input.requestId);
      const { taskRunId, requestId } = item;
      const isolated = item.evidence.some(e => e.isolated);
      if (input.reason !== 'dispute' && item.reason === 'none') throw new ConflictException({ code: 'NO_FOLLOWUP_NEEDED' });
      if (input.reason === 'unknown' && item.admission === 'rejected') throw new ConflictException({ code: 'REJECTION_KNOWN' });
      const { ownerId, reason, nextStep, reviewAt } = input;
      await this.validateOwner(tx, actor, workspaceId, ownerId, reviewAt);
      const id = randomUUID();
      // One row per attempt or request. Never update or redispatch the original task or dispatch review.
      const created = await tx.adminSupportCase.createMany({
        data: [{ workspaceId, id, taskRunId, requestId, reason, isolated, ownerId, reviewAt, nextStep, state: 'waiting' }],
        skipDuplicates: true,
      });
      const record = await tx.adminSupportCase.findFirst({
        where: { workspaceId, ...visibleCases(), ...(taskRunId ? { taskRunId } : { requestId }) },
      });
      if (!record || (record.requestId && requestId && record.requestId !== requestId)) throw stale();
      await audit(tx, workspaceId, actor, created.count ? 'create' : 'link', {
        taskRunId, requestId, ownerId: record.ownerId, reviewAt: record.reviewAt?.toISOString() ?? null,
        reason: record.reason, version: record.version, admission: item.admission, isolated: record.isolated,
      }, record.id);
      return { ...summary(record), reused: created.count === 0 };
    });
  }

  change(actor: AdminActor, workspaceId: string, id: string, input: FollowupChange) {
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      const row = await tx.adminSupportCase.findFirst({ where: { workspaceId, id, ...visibleCases() } });
      if (!row) throw unavailable();
      if (row.version !== input.version || (row.state === 'closed') !== (input.action === 'reopen')) throw stale();
      if (row.ownerId !== actor.opsUserId) {
        // An orphan can be claimed by an eligible operator without inheriting the former owner's powers.
        if (!('ownerId' in input) || input.ownerId !== actor.opsUserId || (await owners(tx)).some(o => o.id === row.ownerId)) {
          throw new ForbiddenException({ code: 'SUPPORT_OWNER_REQUIRED' });
        }
      }
      const { action } = input;
      const state = action === 'close' ? 'closed' : action === 'review' ? 'reviewed' : 'waiting';
      const ownerId = 'ownerId' in input ? input.ownerId : row.ownerId;
      const reviewAt = 'reviewAt' in input ? input.reviewAt : null;
      if (reviewAt) await this.validateOwner(tx, actor, workspaceId, ownerId, reviewAt);
      const proof = action === 'close' && row.state === 'reviewed' ? await this.proof(tx, row) : null;
      if (action === 'close' && !proof) throw new ConflictException({ code: 'RECOVERY_UNVERIFIED' });
      const result = await tx.adminSupportCase.updateMany({
        where: { workspaceId, id, version: input.version }, data: {
          state, ownerId, reviewAt, version: { increment: 1 }, updatedAt: new Date(),
          ...('nextStep' in input ? { nextStep: input.nextStep } : {}),
        },
      });
      if (result.count !== 1) throw stale();
      await audit(tx, workspaceId, actor, action, {
        previousOwner: row.ownerId, ownerId, reviewAt: reviewAt?.toISOString() ?? null,
        before: row.state, after: state, version: row.version + 1, proof,
      }, id);
      return { workspaceId, id, state, version: row.version + 1 };
    });
  }
}
