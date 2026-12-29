import { EngineHttp } from '../bff/engine-http.js';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Prisma, PurchaseSource } from '@prisma/client';
import { lockActiveOwner } from '../followup/ownership.js';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { commandSchema, conflict, forbidden, invalid, missing, type PurchaseCommand } from './purchase-command.js';
import { actorForWrite, intakeSeller, lockScope, requireActive, type Tx } from './purchase-scope.js';
import {
  activeProjectOwnerId,
  canAccessPurchaseProject,
  canAccessPurchaseSource,
  canReadPurchaseProjectQuotes,
  canWritePurchaseProject,
  ingestSource,
  isDepartedOwnerProject,
  linkSource,
  PROJECT_OWNER_SELECT,
  purchaseMailAccess,
  readSellerProof,
  resolveSource,
  requireMailSourceAccess,
  requireOutcomeSource,
  restrictedMailSources,
  SOURCE_ACCESS_INCLUDE,
  visiblePurchaseSourceWhere,
  type SellerProof,
} from './purchase-sources.js';
import { PurchaseResultError, replayPurchase } from './purchase-results.js';

type Change = Extract<PurchaseCommand, { projectId: string }>;
type Actor = { id: string; admin: boolean };
type Receipt = { projectId: string | null; sourceId: string | null };
type EventData = Receipt & { kind: string; occurredAt: Date; detail: Prisma.InputJsonObject; version: number | null };

async function matchBuyer(tx: Tx, workspaceId: string, sources: PurchaseSource[]) {
  const ids = sources.flatMap(s => s.deliveryId ? [s.deliveryId] : []);
  const rows = await tx.followupDelivery.findMany({
    where: { id: { in: ids }, workspaceId }, select: { engagement: { select: { buyerCompanyId: true } } },
  });
  const companies = new Set(rows.map(row => row.engagement.buyerCompanyId));
  if (companies.size > 1 || rows.length !== new Set(ids).size) {
    conflict('PURCHASE_BUYER_CONFLICT', '来源对应不同采购主体，请先解除错误关联');
  }
  return rows[0]?.engagement.buyerCompanyId ?? null;
}

// A confirmed inbound buyer may acquire a canonical ID only via a real,
// still-linked delivery. Derive this relationship instead of permanently
// mutating a buyer when the operator can later undo that link.
async function buyerForCanonical(tx: Tx, workspaceId: string, sellerCompanyId: string, canonicalId: string) {
  const buyers = await tx.purchaseBuyer.findMany({ where: { workspaceId, sellerCompanyId, OR: [
    { canonicalId }, { projects: { some: { workspaceId, state: { not: 'review' }, links: {
      some: { active: true, source: { delivery: { engagement: { buyerCompanyId: canonicalId } } } },
    } } } },
  ] }, take: 2 });
  if (buyers.length > 1) conflict('PURCHASE_BUYER_CONFLICT', '该法人已有多个买家关联，请人工核对');
  return buyers[0] ?? null;
}

async function checkBuyerLinks(tx: Tx, workspaceId: string, buyerId: string, companyId: string) {
  const conflictLink = await tx.purchaseProject.findFirst({
    where: { workspaceId, buyerId, links: { some: { active: true, source: { delivery: {
      engagement: { buyerCompanyId: { not: companyId } },
    } } } } }, select: { id: true },
  });
  if (conflictLink) conflict('PURCHASE_BUYER_CONFLICT', '该买家已关联另一法人，请先核对原交付');
}

async function confirmBuyer(tx: Tx, workspaceId: string, sellerCompanyId: string,
  sources: PurchaseSource[], action: Extract<Change, { kind: 'confirm' }>) {
  const canonicalId = await matchBuyer(tx, workspaceId, sources);
  const linked = canonicalId ? await buyerForCanonical(tx, workspaceId, sellerCompanyId, canonicalId) : null;
  const existing = action.buyerId
    ? await tx.purchaseBuyer.findFirst({ where: { workspaceId, sellerCompanyId, id: action.buyerId } })
    : linked;
  if (action.buyerId && !existing) missing();
  if (existing && canonicalId) await checkBuyerLinks(tx, workspaceId, existing.id, canonicalId);
  if (existing && (existing.name !== action.buyerName || (linked && linked.id !== existing.id) ||
      (canonicalId && existing.canonicalId && existing.canonicalId !== canonicalId))) {
    conflict('PURCHASE_BUYER_CONFLICT', '买家与原确认记录不符，请核对法人和原始资料');
  }
  return existing ?? tx.purchaseBuyer.create({ data: { workspaceId, sellerCompanyId, canonicalId, name: action.buyerName } });
}

async function changeProject(tx: Tx, workspaceId: string, actor: Actor,
  action: Change, proof?: SellerProof): Promise<EventData> {
  const { projectId, version, kind } = action;
  const project = await tx.purchaseProject.findFirst({
    where: { workspaceId, id: projectId },
    include: {
      buyer: true, owner: { select: { status: true, user: { select: { status: true } } } },
      events: { orderBy: { version: 'asc' } },
      links: { where: { active: true }, include: { source: true } },
    },
  });
  if (!project) missing();
  if (kind === 'assign' && !actor.admin) forbidden();
  if (kind === 'claim' && project.ownerMembershipId !== null) {
    conflict('PURCHASE_ALREADY_CLAIMED', '此项目已被领取');
  }
  if (kind === 'assign' && project.ownerMembershipId !== null &&
      !await lockActiveOwner(tx, workspaceId, project.ownerMembershipId, 'current')) {
    conflict('PURCHASE_ALREADY_CLAIMED', '原负责人已失效，请通过交接流程处理');
  }
  if (kind !== 'claim' && kind !== 'assign') {
    if (!canWritePurchaseProject(actor, project)) forbidden();
    if (project.ownerMembershipId && !await lockActiveOwner(tx, workspaceId, project.ownerMembershipId, 'current')) forbidden();
  }
  const { sellerCompanyId } = project;
  if ((project.buyer && project.buyer.sellerCompanyId !== sellerCompanyId) ||
      project.links.some(link => link.source.sellerCompanyId !== sellerCompanyId)) {
    conflict('PURCHASE_SELLER_CHANGED', '请核对项目的卖家和来源');
  }
  if (project.version !== version) conflict('PURCHASE_VERSION_CONFLICT', '记录已经更新，请刷新后核对');
  const data: Prisma.PurchaseProjectUncheckedUpdateManyInput = { version: version + 1 };
  const owner = activeProjectOwnerId(project);
  const sources = project.links.map(link => link.source);
  const event: EventData = {
    projectId, sourceId: null, kind, occurredAt: new Date(), version: version + 1, detail: {},
  };
  switch (action.kind) {
    case 'assign':
    case 'claim': {
      const id = action.kind === 'assign' ? action.ownerMembershipId : actor.id;
      if (!await lockActiveOwner(tx, workspaceId, id, 'recipient')) missing();
      data.ownerMembershipId = id;
      event.detail = { previousOwnerId: project.ownerMembershipId, ownerMembershipId: id };
      break;
    }
    case 'edit': {
      const { title, products, participants, nextStep } = action;
      Object.assign(data, { title, products, participants, nextStep });
      event.detail = { title, products, participants, nextStep };
      break;
    }
    case 'link': {
      const src = await resolveSource(tx, workspaceId, sellerCompanyId, action, proof, actor);
      const company = await matchBuyer(tx, workspaceId, [...sources, src]);
      const other = company && project.buyer ? await buyerForCanonical(tx, workspaceId, sellerCompanyId, company) : null;
      if (company && project.buyer) await checkBuyerLinks(tx, workspaceId, project.buyer.id, company);
      if ((other && other.id !== project.buyerId) ||
          (company && project.buyer?.canonicalId && company !== project.buyer.canonicalId)) {
        conflict('PURCHASE_BUYER_CONFLICT', '请先核对该采购主体');
      }
      await linkSource(tx, workspaceId, projectId, src.id);
      event.sourceId = src.id;
      event.detail = { sourceId: src.id };
      sources.push(src);
      break;
    }
    case 'unlink': {
      const { sourceId, reason } = action;
      const index = sources.findIndex(s => s.id === sourceId);
      if (index < 0) missing();
      await requireMailSourceAccess(tx, workspaceId, actor, sources[index]!, 'existing');
      await tx.purchaseLink.update({ where: { workspaceId_projectId_sourceId: { workspaceId, projectId, sourceId } },
        data: { active: false } });
      const removedInquiry = sources[index]!.kind !== 'delivery';
      sources.splice(index, 1);
      event.sourceId = sourceId;
      event.detail = { sourceId, reason, removedInquiry, remainingInquiryCount: sources.filter(s => s.kind !== 'delivery').length };
      break;
    }
    case 'confirm': {
      if (project.buyerId && project.state !== 'review') conflict('PURCHASE_ALREADY_CONFIRMED', '请先撤销原确认');
      if (!sources.length) conflict('PURCHASE_SOURCE_REQUIRED', '请先核对采购来源');
      if (action.buyerId && project.buyerId && action.buyerId !== project.buyerId) {
        conflict('PURCHASE_BUYER_CONFLICT', '变更买家前必须先撤销原关联');
      }
      const buyer = await confirmBuyer(tx, workspaceId, sellerCompanyId, sources,
        { ...action, buyerId: project.buyerId ?? action.buyerId });
      data.buyerId = buyer.id;
      event.detail = { buyerId: buyer.id, buyerName: buyer.name, evidence: action.evidence };
      break;
    }
    case 'revoke': {
      if (!project.buyerId) conflict('PURCHASE_NOT_CONFIRMED', '此项目尚未确认采购方');
      data.buyerId = null;
      event.detail = { previousBuyerId: project.buyerId, reason: action.reason };
      break;
    }
    case 'accept': {
      if (!owner || !project.buyerId || !sources.some(s => s.kind !== 'delivery')) {
        conflict('PURCHASE_HANDOFF_INCOMPLETE', '请先领取项目、确认买家并补充实际来询来源');
      }
      for (const source of sources) await requireMailSourceAccess(tx, workspaceId, actor, source, 'existing');
      event.kind = 'accepted';
      data.nextStep = action.nextStep;
      event.detail = { evidence: action.evidence, nextStep: action.nextStep, buyerId: project.buyerId,
        ownerMembershipId: owner, sourceIds: sources.map(s => s.id),
        inquiryIds: sources.filter(s => s.kind !== 'delivery').map(s => s.id) };
      break;
    }
    case 'outcome': {
      if (!owner || !project.buyerId || project.state === 'review') conflict('PURCHASE_NEEDS_REVIEW', '请先核对项目');
      if (action.sourceId && !sources.some(s => s.id === action.sourceId)) missing();
      event.kind = action.outcome;
      event.occurredAt = new Date(action.occurredAt);
      event.sourceId = action.sourceId ?? null;
      event.detail = { evidence: action.evidence, sourceId: event.sourceId, outcome: action.outcome,
        ...(action.outcome === 'won' ? { transactionRef: action.transactionRef!, amount: action.amount!,
          currency: action.currency! } : {}) };
      break;
    }
    case 'correct': {
      event.detail = { eventId: action.eventId, reason: action.reason };
      break;
    }
  }
  const history = project.events.map(e => ({ ...e, version: e.version! }));
  const replay = replayPurchase({
    id: projectId, buyerId: typeof data.buyerId === 'string' || data.buyerId === null ? data.buyerId : project.buyerId, sourceIds: sources.map(s => s.id),
    events: [...history, { ...event, id: randomUUID(), version: version + 1 }],
  }, sources);
  if (action.kind === 'outcome') {
    await requireOutcomeSource(tx, workspaceId, actor, sources, replay.outcomeSourceId);
  }
  if (replay.transactionRef && await tx.purchaseProject.findFirst({
    where: { workspaceId, id: { not: projectId }, transactionRef: replay.transactionRef }, select: { id: true },
  })) conflict('PURCHASE_DUPLICATE_TRANSACTION', '交易凭据已经关联其他项目');
  data.state = replay.state;
  data.transactionRef = replay.transactionRef;
  const updated = await tx.purchaseProject.updateMany({ where: { workspaceId, id: projectId, version }, data });
  if (updated.count !== 1) conflict('PURCHASE_VERSION_CONFLICT', '记录已经更新，请刷新后核对');
  return event;
}

// Old QGO is the stable identifier. Do not copy disputed outcomes, infer an
// owner from the last edit, or turn test/demo records into live opportunities.
// The original QGO/SAO remains readable for confirmation in the project.
async function carryOpenOpportunities(tx: Tx, workspaceId: string, sellerCompanyId: string) {
  const scope = await tx.followupWorkspaceClass.findUnique({ where: { workspaceId } });
  if (scope?.dataClass === 'test' || scope?.dataClass === 'demo') return;
  const open = await tx.qgo.findMany({
    where: { workspaceId, OR: [
      { state: 'OPEN' }, { sao: { state: 'ACCEPTED', outcomes: {
        none: { outcome: { in: ['WON', 'LOST', 'DISQUALIFIED'] } },
      } } },
    ] },
    select: { id: true, title: true, nextStep: true, createdAt: true, sao: { select: { id: true, state: true } } },
  });
  if (!open.length) return;
  await tx.purchaseProject.createMany({ data: open.map(row => ({
    id: row.id, workspaceId, sellerCompanyId, title: row.title, nextStep: row.nextStep, createdAt: row.createdAt,
  })) });
  await tx.purchaseEvent.createMany({ data: open.map(row => ({
    workspaceId, projectId: row.id, commandId: randomUUID(), digest: canonicalDigest(['legacy', row.id]),
    version: 1, kind: 'legacy_import', occurredAt: row.createdAt,
    detail: { qgoId: row.id, saoId: row.sao?.id ?? null, previousDecision: row.sao?.state ?? null },
  })) });
}

async function apply(tx: Tx, workspaceId: string, sellerCompanyId: string, actor: Actor,
  action: PurchaseCommand, proof?: SellerProof): Promise<EventData> {
  const base = { projectId: null, sourceId: null, version: null, kind: action.kind, occurredAt: new Date() };
  if (action.kind === 'mode') {
    if (!actor.admin) forbidden();
    const previous = await tx.purchaseMode.findUnique({ where: { workspaceId } });
    if (!previous && action.mode !== 'active') invalid();
    if (previous) await tx.purchaseMode.update({ where: { workspaceId }, data: { mode: action.mode } });
    else {
      await tx.purchaseMode.create({ data: { workspaceId, sellerCompanyId, mode: 'active' } });
      await carryOpenOpportunities(tx, workspaceId, sellerCompanyId);
    }
    return { ...base, detail: { previous: previous?.mode ?? 'legacy', mode: action.mode } };
  }
  if (action.kind === 'intake') {
    const seller = await intakeSeller(tx, workspaceId, sellerCompanyId, actor, action.projectId);
    const source = await ingestSource(tx, workspaceId, seller, {
      ...action.source, origin: 'manual', occurredAt: new Date(action.source.occurredAt),
    });
    if (!actor.admin) {
      const links = await tx.purchaseLink.findMany({
        where: { workspaceId, sourceId: source.id },
        select: { active: true, project: { select: PROJECT_OWNER_SELECT } },
      });
      if (!canAccessPurchaseSource(actor, links)) forbidden();
    }
    return { ...base, sourceId: source.id, detail: { origin: 'manual' } };
  }
  if (action.kind === 'open') {
    // A new project inherits its verified delivery or persisted inquiry seller.
    const source = await resolveSource(tx, workspaceId, undefined, action, proof, actor);
    const { title, products, participants, nextStep = '' } = action;
    const info = { title, products, participants, nextStep };
    const project = await tx.purchaseProject.create({ data: { workspaceId, sellerCompanyId: source.sellerCompanyId, ...info } });
    await linkSource(tx, workspaceId, project.id, source.id);
    return { ...base, projectId: project.id, sourceId: source.id, version: 1, detail: { ...info, sourceId: source.id } };
  }
  return changeProject(tx, workspaceId, actor, action, proof);
}

@Injectable()
export class PurchaseService {
  constructor(private readonly db: PrismaService, private readonly engine: EngineHttp) {}

  async act(ctx: TenantRequestContext, raw: unknown): Promise<Receipt> {
    const parsed = commandSchema.safeParse(raw);
    if (!parsed.success) invalid();
    const action = parsed.data;
    const { workspaceId, userId } = ctx;
    const digest = canonicalDigest({ userId, action });
    const proof = action.kind === 'link' || action.kind === 'open'
      ? await readSellerProof(this.db, this.engine, ctx, action) : undefined;
    try {
      return await this.db.withWorkspace(workspaceId, async tx => {
        const space = await lockScope(tx, workspaceId);
        const actor = await actorForWrite(tx, ctx);
        const prior = await tx.purchaseEvent.findUnique({
          where: { workspaceId_commandId: { workspaceId, commandId: action.commandId } },
          select: { projectId: true, sourceId: true, digest: true },
        });
        if (prior) {
          if (prior.digest !== digest) conflict('PURCHASE_COMMAND_CONFLICT', '相同请求编号不能更换操作内容或用户');
          if ((action.kind === 'mode' || action.kind === 'assign') && !actor.admin) forbidden();
          if (action.kind === 'intake' && action.projectId && !actor.admin) {
            const targetProject = await tx.purchaseProject.findFirst({
              where: { workspaceId, id: action.projectId },
              select: PROJECT_OWNER_SELECT,
            });
            if (!targetProject || !canAccessPurchaseProject(actor, targetProject)) forbidden();
          }
          if (prior.projectId && !actor.admin) {
            const project = await tx.purchaseProject.findFirst({
              where: { workspaceId, id: prior.projectId },
              select: PROJECT_OWNER_SELECT,
            });
            if (!project) forbidden();
            const allowed = action.kind === 'open'
              ? canReadPurchaseProjectQuotes(actor, project)
              : canWritePurchaseProject(actor, project);
            if (!allowed) forbidden();
          }
          if (prior.sourceId &&
              (await restrictedMailSources(tx, workspaceId, actor, [prior.sourceId], await purchaseMailAccess(tx, ctx))).size) forbidden();
          if (prior.sourceId && action.kind !== 'unlink' && !actor.admin) {
            const source = await tx.purchaseSource.findFirst({
              where: { ...visiblePurchaseSourceWhere(workspaceId, actor), id: prior.sourceId },
              include: SOURCE_ACCESS_INCLUDE,
            });
            if (!source || !canAccessPurchaseSource(actor, source.links)) forbidden();
          }
          return { projectId: prior.projectId, sourceId: prior.sourceId };
        }
        if (action.kind !== 'mode') requireActive(space.purchaseMode?.mode);
        if (!space.onboardingCompanyId) conflict('PURCHASE_SELLER_REQUIRED', '请先完成卖家建档');
        // Explicit references require the same visibility as the inbox. Keep
        // the project's automatic history and financial replay intact.
        if ('sourceId' in action && action.sourceId) {
          const access = await purchaseMailAccess(tx, ctx);
          if (access && (await restrictedMailSources(tx, workspaceId, actor, [action.sourceId], access)).size) forbidden();
        }
        const event = await apply(tx, workspaceId, space.onboardingCompanyId, actor, action, proof);
        await tx.purchaseEvent.create({ data: { workspaceId, commandId: action.commandId, actorId: userId, digest, ...event } });
        return { projectId: event.projectId, sourceId: event.sourceId };
      });
    } catch (e) {
      if (e instanceof PurchaseResultError) conflict(e.code, e.message);
      throw e;
    }
  }

  /**
   * A5：在单个主库事务中将一条或多条已由渠道服务核实的入站聊天消息归入已有采购项目或新建项目。
   * - 按 commandId 幂等，重复提交返回原结果；
   * - 多条来源共用同一事务，自动维护单调递增的项目版本；
   * - 不假定已购买、已接手或已授权联系，严格保留卖家一致性与买方冲突校验。
   */
  async assignVerifiedChatSources(
    ctx: TenantRequestContext,
    input: {
      commandId: string;
      conversationId: string;
      verifiedRebindAccountIds: readonly string[];
      sources: Array<{
        account: string;
        externalId: string;
        occurredAt: Date;
      }>;
      existingSourceIds?: string[];
      target:
        | { mode: 'existing'; projectId: string; expectedVersion?: number }
        | {
            mode: 'new';
            title: string;
            products?: string[];
            participants?: string[];
            nextStep?: string;
            buyerName?: string;
            buyerId?: string;
          };
    },
  ): Promise<{ projectId: string; sourceIds: string[]; projectVersion: number; createdProject: boolean }> {
    const { workspaceId, userId } = ctx;
    if (input.sources.length === 0 && (!input.existingSourceIds || input.existingSourceIds.length === 0)) {
      invalid();
    }
    const requestDigest = canonicalDigest({
      userId,
      commandId: input.commandId,
      conversationId: input.conversationId,
      sources: input.sources.map((s) => ({
        account: s.account,
        externalId: s.externalId,
        occurredAt: s.occurredAt.toISOString(),
      })),
      existingSourceIds: input.existingSourceIds ?? [],
      target: input.target,
    });

    return this.db.withWorkspace(workspaceId, async (tx) => {
      const space = await lockScope(tx, workspaceId);
      const actor = await actorForWrite(tx, ctx);
      requireActive(space.purchaseMode?.mode);
      if (!space.onboardingCompanyId) conflict('PURCHASE_SELLER_REQUIRED', '请先完成卖家建档');

      const prior = await tx.purchaseEvent.findUnique({
        where: { workspaceId_commandId: { workspaceId, commandId: input.commandId } },
        select: { projectId: true, sourceId: true, digest: true, version: true, detail: true },
      });
      if (prior) {
        if (prior.digest !== requestDigest) {
          conflict('PURCHASE_COMMAND_CONFLICT', '相同请求编号不能更换归单内容或用户');
        }
        const detail = (prior.detail ?? {}) as { sourceIds?: string[]; createdProject?: boolean };
        const replaySourceIds = Array.isArray(detail.sourceIds)
          ? detail.sourceIds
          : prior.sourceId
            ? [prior.sourceId]
            : [];
        if (!actor.admin) {
          if (!prior.projectId) forbidden();
          const replayProject = await tx.purchaseProject.findFirst({
            where: { workspaceId, id: prior.projectId },
            select: PROJECT_OWNER_SELECT,
          });
          if (!replayProject || !canReadPurchaseProjectQuotes(actor, replayProject)) forbidden();
          if (replaySourceIds.length > 0) {
            const replaySources = await tx.purchaseSource.findMany({
              where: { workspaceId, id: { in: replaySourceIds } },
              include: SOURCE_ACCESS_INCLUDE,
            });
            if (
              replaySources.length !== new Set(replaySourceIds).size ||
              replaySources.some((src) => !canAccessPurchaseSource(actor, src.links))
            ) {
              forbidden();
            }
          }
        }
        return {
          projectId: prior.projectId!,
          sourceIds: replaySourceIds,
          projectVersion: prior.version ?? 1,
          createdProject: Boolean(detail.createdProject),
        };
      }

      const sellerCompanyId = await intakeSeller(
        tx,
        workspaceId,
        space.onboardingCompanyId,
        actor,
        input.target.mode === 'existing' ? input.target.projectId : undefined,
      );

      // 归单只登记原始版本。其他修订仍须明确选择其来源 ID。
      const originalSources = await tx.purchaseSource.findMany({
        where: {
          workspaceId,
          origin: 'chat',
          kind: 'whatsapp',
          externalId: { in: input.sources.map((item) => item.externalId) },
          revision: 1,
        },
        include: SOURCE_ACCESS_INCLUDE,
      });
      const originalsByMessage = new Map<string, (typeof originalSources)[number]>();
      for (const source of originalSources) {
        if (originalsByMessage.has(source.externalId)) {
          conflict('PURCHASE_SOURCE_CONFLICT', '同一消息有多条原始来源，请核对原件');
        }
        originalsByMessage.set(source.externalId, source);
      }

      const resolvedSources: PurchaseSource[] = [];
      for (const item of input.sources) {
        const original = originalsByMessage.get(item.externalId);
        if (original && !canAccessPurchaseSource(actor, original.links)) {
          forbidden();
        }
        if (original && (
          original.threadId !== input.conversationId ||
          original.sellerCompanyId !== sellerCompanyId ||
          original.deliveryId !== null ||
          original.occurredAt.getTime() !== item.occurredAt.getTime() ||
          (original.account !== item.account && !input.verifiedRebindAccountIds.includes(original.account))
        )) {
          conflict('PURCHASE_SOURCE_CONFLICT', '同一来源版本已有不同内容，请核对原件或登记新修订');
        }
        // 旧记录沿用存档值校验指纹。新来源只保留引用，与预登记入口一致。
        const src = await ingestSource(tx, workspaceId, sellerCompanyId, {
          kind: 'whatsapp',
          origin: 'chat',
          account: original?.account ?? item.account,
          externalId: item.externalId,
          summary: original?.summary ?? 'WHATSAPP_INBOUND',
          occurredAt: item.occurredAt,
          threadId: input.conversationId,
          revision: 1,
        });
        if (!resolvedSources.some((existing) => existing.id === src.id)) {
          resolvedSources.push(src);
        }
      }

      // 续办场景：支持引用此前已经登记成功但尚未关联项目的 sourceIds
      if (input.existingSourceIds?.length) {
        const uniqueExistingIds = [...new Set(input.existingSourceIds)];
        const existingRows = await tx.purchaseSource.findMany({
          where: {
            workspaceId,
            id: { in: uniqueExistingIds },
          },
          include: SOURCE_ACCESS_INCLUDE,
        });
        for (const row of existingRows) {
          if (!canAccessPurchaseSource(actor, row.links)) forbidden();
        }
        const matchedRows = existingRows.filter(
          (row) =>
            row.origin === 'chat' &&
            row.kind === 'whatsapp' &&
            row.threadId === input.conversationId &&
            row.sellerCompanyId === sellerCompanyId,
        );
        if (matchedRows.length !== uniqueExistingIds.length) {
          missing();
        }
        for (const { links: _links, ...row } of matchedRows) {
          if (!resolvedSources.some((existing) => existing.id === row.id)) {
            resolvedSources.push(row);
          }
        }
      }

      if (resolvedSources.length === 0) invalid();
      const sourceIds = resolvedSources.map((s) => s.id);

      // 2. 新建或归入已有项目
      if (input.target.mode === 'new') {
        const title = input.target.title.trim();
        if (!title || title.length > 120) invalid();
        let buyerId: string | null = null;
        if (input.target.buyerId) {
          const buyer = await tx.purchaseBuyer.findFirst({
            where: { workspaceId, sellerCompanyId, id: input.target.buyerId },
            select: { id: true },
          });
          if (!buyer) missing();
          buyerId = buyer.id;
        }
        const project = await tx.purchaseProject.create({
          data: {
            workspaceId,
            sellerCompanyId,
            buyerId,
            ownerMembershipId: actor.id,
            title,
            products: input.target.products ?? [],
            participants: input.target.participants ?? [],
            nextStep: input.target.nextStep ?? '',
          },
        });
        for (const src of resolvedSources) {
          await linkSource(tx, workspaceId, project.id, src.id);
        }
        await tx.purchaseEvent.create({
          data: {
            workspaceId,
            projectId: project.id,
            sourceId: sourceIds[0]!,
            commandId: input.commandId,
            actorId: userId,
            digest: requestDigest,
            kind: 'open',
            version: 1,
            occurredAt: new Date(),
            detail: {
              title,
              products: project.products,
              participants: project.participants,
              nextStep: project.nextStep,
              sourceId: sourceIds[0]!,
              sourceIds,
              createdProject: true,
            },
          },
        });
        return { projectId: project.id, sourceIds, projectVersion: 1, createdProject: true };
      }

      // 归入已有项目
      const project = await tx.purchaseProject.findFirst({
        where: { workspaceId, id: input.target.projectId },
        include: {
          buyer: true,
          owner: { select: { status: true, user: { select: { status: true } } } },
          links: { where: { active: true }, include: { source: true } },
        },
      });
      if (!project) missing();
      if (
        (project.buyer && project.buyer.sellerCompanyId !== project.sellerCompanyId) ||
        project.links.some((link) => link.source.sellerCompanyId !== project.sellerCompanyId)
      ) {
        conflict('PURCHASE_SELLER_CHANGED', '请核对项目的卖家和来源');
      }
      if (isDepartedOwnerProject(project) || !canReadPurchaseProjectQuotes(actor, project)) forbidden();
      if (input.target.expectedVersion !== undefined && project.version !== input.target.expectedVersion) {
        conflict('PURCHASE_VERSION_CONFLICT', '采购项目已更新，请刷新后核对');
      }
      if (resolvedSources.some((s) => s.sellerCompanyId !== project.sellerCompanyId)) {
        conflict('PURCHASE_SELLER_CHANGED', '来源卖家与目标采购项目不一致');
      }
      const existingSources = project.links.map((l) => l.source);
      const company = await matchBuyer(tx, workspaceId, [...existingSources, ...resolvedSources]);
      if (company && project.buyer) {
        const other = await buyerForCanonical(tx, workspaceId, project.sellerCompanyId, company);
        await checkBuyerLinks(tx, workspaceId, project.buyer.id, company);
        if (
          (other && other.id !== project.buyerId) ||
          (project.buyer.canonicalId && company !== project.buyer.canonicalId)
        ) {
          conflict('PURCHASE_BUYER_CONFLICT', '请先核对该采购主体');
        }
      }

      for (const src of resolvedSources) {
        await linkSource(tx, workspaceId, project.id, src.id);
      }

      const nextVersion = project.version + 1;
      const updated = await tx.purchaseProject.updateMany({
        where: { workspaceId, id: project.id, version: project.version },
        data: { version: nextVersion },
      });
      if (updated.count !== 1) conflict('PURCHASE_VERSION_CONFLICT', '采购项目已更新，请刷新后重试');

      await tx.purchaseEvent.create({
        data: {
          workspaceId,
          projectId: project.id,
          sourceId: sourceIds[0]!,
          commandId: input.commandId,
          actorId: userId,
          digest: requestDigest,
          kind: 'link',
          version: nextVersion,
          occurredAt: new Date(),
          detail: { sourceId: sourceIds[0]!, sourceIds, createdProject: false },
        },
      });

      return { projectId: project.id, sourceIds, projectVersion: nextVersion, createdProject: false };
    });
  }
}
