import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { forbidden, invalid, purchaseQuery } from './purchase-command.js';
import {
  DELIVERY_DISCOVERY_SELECT,
  inspectDeliveryForPurchase,
  resolveDeliveryDiscoverySource,
} from './purchase-discovery-source.js';
import { purchaseReport } from './purchase-results.js';
import {
  canReadPurchaseProjectQuotes,
  PROJECT_OWNER_SELECT,
  visibleFollowupEngagementWhere,
  visiblePurchaseProjectWhere,
  visiblePurchaseSourceWhere,
  type PurchaseActor,
} from './purchase-sources.js';

function isQuoteEventKind(kind: string): boolean {
  return kind === 'quote' || kind.startsWith('quote_');
}

function collectHiddenQuoteEventIds(
  events: ReadonlyArray<{ id: string; kind: string; detail: unknown }>,
): Set<string> {
  const hidden = new Set<string>();
  for (const event of events) {
    if (isQuoteEventKind(event.kind)) {
      hidden.add(event.id);
      continue;
    }
    if (
      event.kind === 'correct' &&
      event.detail &&
      typeof event.detail === 'object' &&
      !Array.isArray(event.detail)
    ) {
      const targetId = (event.detail as Record<string, unknown>).eventId;
      if (typeof targetId === 'string' && hidden.has(targetId)) {
        hidden.add(event.id);
      }
    }
  }
  return hidden;
}

export async function readPurchases(db: PrismaService, ctx: TenantRequestContext, raw: unknown) {
  const query = purchaseQuery.safeParse(raw);
  if (!query.success) invalid();
  const { workspaceId } = ctx;
  const { leadId, conversationId, cursor, focusId, sourceBefore } = query.data;
  return db.withWorkspace(workspaceId, async tx => {
    const members = await tx.membership.findMany({ where: { workspaceId, status: 'active', user: { status: 'active' } },
      select: { id: true, userId: true, role: true, user: { select: { email: true } } } });
    const me = members.find(m => m.userId === ctx.userId);
    if (!me) forbidden();
    const actor: PurchaseActor = { id: me.id, admin: me.role === 'admin' };
    const activeMemberIds = new Set(members.map(m => m.id));
    const visibleProjectWhere = visiblePurchaseProjectWhere(workspaceId, actor);
    const visibleSourceWhere = visiblePurchaseSourceWhere(workspaceId, actor);
    const visibleEngagementWhere = visibleFollowupEngagementWhere(workspaceId, actor);
    const visibleDeliveryWhere: Prisma.FollowupDeliveryWhereInput = actor.admin
      ? { workspaceId, ...(leadId && { leadId }) }
      : {
          workspaceId,
          ...(leadId && { leadId }),
          engagement: visibleEngagementWhere,
          OR: [
            { purchaseSources: { none: { workspaceId, origin: 'delivery', kind: 'delivery' } } },
            { purchaseSources: { some: { AND: [{ workspaceId, origin: 'delivery', kind: 'delivery' }, visibleSourceWhere] } } },
          ],
        };
    const space = await tx.workspace.findUniqueOrThrow({
      where: { id: workspaceId }, select: { status: true, onboardingCompanyId: true, purchaseMode: true },
    });
    if (space.status !== 'ACTIVE') forbidden();
    const mode = space.purchaseMode;
    if (mode && mode.sellerCompanyId !== space.onboardingCompanyId) forbidden();
    const legacy = await tx.qgo.findMany({
      where: { workspaceId, ...(leadId && { leadRef: leadId }) },
      orderBy: { createdAt: 'desc' }, take: 100,
      select: { id: true, leadRef: true, title: true, state: true, sao: { select: { id: true, state: true,
        outcomes: { select: { outcome: true, occurredAt: true }, orderBy: { occurredAt: 'asc' } } } } },
    });
    const deliveries = await tx.followupDelivery.findMany({
      where: visibleDeliveryWhere, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
      select: { id: true, ...DELIVERY_DISCOVERY_SELECT,
        purchaseSources: { where: { workspaceId, origin: 'delivery', kind: 'delivery' },
          select: { sellerCompanyId: true, externalId: true } },
        contactPlans: { orderBy: { revision: 'desc' }, take: 1, select: { status: true, missingReason: true } } },
    });
    const sellerOf = (d: (typeof deliveries)[number]) => d.engagement.sellerCompanyId ??
      d.purchaseSources.find(s => s.externalId === d.qualificationEventId)?.sellerCompanyId ?? null;
    const projectQuery = {
      select: { id: true, sellerCompanyId: true, title: true, version: true, state: true, buyerId: true,
        ...PROJECT_OWNER_SELECT,
        products: true, participants: true, nextStep: true, createdAt: true, buyer: { select: { name: true } },
        links: { where: { active: true }, select: { sourceId: true, source: { select: { deliveryId: true } } } },
        events: { orderBy: { version: 'asc' }, select: { id: true, kind: true, occurredAt: true, recordedAt: true,
          detail: true, version: true, actorId: true } } },
    } as const;
    // Rank by the actual delivery or conversation, not a name match or the
    // first random UUID page. Keep an independent all-project cursor for linking.
    const directLead = new Set<string>();
    const relatedBuyers = new Set<string>();
    const relatedConversation = new Set<string>();
    if (leadId || conversationId) {
      if (leadId) for (const row of legacy) directLead.add(row.id);
      const matches = await tx.purchaseLink.findMany({ where: { workspaceId, active: true,
        project: visibleProjectWhere,
        source: {
          OR: [...(leadId ? [{ delivery: { leadId } }] : []),
            ...(conversationId ? [{ origin: 'chat', threadId: conversationId }] : [])],
        } }, select: { projectId: true, project: { select: { buyerId: true, state: true } },
        source: { select: { deliveryId: true } } } });
      for (const l of matches) {
        if (l.source.deliveryId) {
          directLead.add(l.projectId);
          if (l.project.buyerId && l.project.state !== 'review') relatedBuyers.add(l.project.buyerId);
        } else relatedConversation.add(l.projectId);
      }
      if (leadId && deliveries.length > 0) {
        const buyerOr = deliveries.flatMap(d => {
          const sellerCompanyId = sellerOf(d);
          return sellerCompanyId ? [{ sellerCompanyId, canonicalId: d.engagement.buyerCompanyId }] : [];
        });
        if (buyerOr.length > 0) {
          const buyers = await tx.purchaseBuyer.findMany({ where: { workspaceId, OR: buyerOr }, select: { id: true } });
          for (const b of buyers) relatedBuyers.add(b.id);
        }
      }
    }
    const projects = await tx.purchaseProject.findMany({ ...projectQuery,
      where: cursor ? { AND: [visibleProjectWhere, { id: { gt: cursor } }] } : visibleProjectWhere,
      take: 51, orderBy: { id: 'asc' } });
    const page = projects.slice(0, 50);
    if (!cursor && (leadId || conversationId)) {
      const rankOr: Prisma.PurchaseProjectWhereInput[] = [];
      const directIds = [...directLead, ...relatedConversation];
      if (directIds.length > 0) rankOr.push({ id: { in: directIds } });
      if (relatedBuyers.size > 0) rankOr.push({ buyerId: { in: [...relatedBuyers] } });
      if (rankOr.length > 0) {
        const first = await tx.purchaseProject.findMany({ ...projectQuery,
          where: { AND: [visibleProjectWhere, { OR: rankOr }] },
          take: 50, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
        const included = new Set(first.map(item => item.id));
        page.splice(0, page.length, ...first, ...page.filter(item => !included.has(item.id)));
      }
    }
    if (focusId && !page.some(p => p.id === focusId)) {
      const selected = await tx.purchaseProject.findFirst({ ...projectQuery,
        where: { AND: [visibleProjectWhere, { id: focusId }] } });
      if (selected) page.push(selected);
    }
    const sourceIds = page.flatMap(project => project.links.map(l => l.sourceId));
    // Keep linked evidence on the page even after it leaves the recent inbox.
    const before = sourceBefore ? await tx.purchaseSource.findFirst({
      where: { AND: [visibleSourceWhere, { id: sourceBefore }] }, select: { id: true, createdAt: true },
    }) : null;
    if (sourceBefore && !before) invalid();
    const recent = await tx.purchaseSource.findMany({
      where: before
        ? { AND: [visibleSourceWhere, { OR: [
          { createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } },
        ] }] }
        : visibleSourceWhere,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 101, select: { id: true },
    });
    const conversation = conversationId ? await tx.purchaseSource.findMany({
      where: { AND: [visibleSourceWhere, { kind: 'whatsapp', threadId: conversationId }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100, select: { id: true },
    }) : [];
    const candidateSourceIds = [...new Set([
      ...sourceIds,
      ...recent.slice(0, 100).map(s => s.id),
      ...conversation.map(s => s.id),
    ])];
    const sources = candidateSourceIds.length > 0
      ? await tx.purchaseSource.findMany({
          where: { AND: [visibleSourceWhere, { id: { in: candidateSourceIds } }] },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, sellerCompanyId: true, kind: true, origin: true, threadId: true, account: true, externalId: true, revision: true,
            occurredAt: true, summary: true,
            links: { where: { active: true, project: visibleProjectWhere }, select: { projectId: true } },
            delivery: { select: DELIVERY_DISCOVERY_SELECT } },
        })
      : [];
    const hiddenQuoteEventsByProject = new Map<string, Set<string>>();
    const rows = page.map(({ buyer, links, owner, ...project }) => {
      if (!canReadPurchaseProjectQuotes(actor, { ownerMembershipId: project.ownerMembershipId, owner })) {
        hiddenQuoteEventsByProject.set(project.id, collectHiddenQuoteEventIds(project.events));
      }
      return {
        ...project, directLead: directLead.has(project.id), relatedConversation: relatedConversation.has(project.id),
        relatedLead: directLead.has(project.id) || (!!project.buyerId && relatedBuyers.has(project.buyerId)),
        buyerName: buyer?.name ?? null, sourceIds: links.map(l => l.sourceId),
        deliveryIds: links.flatMap(l => l.source.deliveryId ? [l.source.deliveryId] : []),
        ownerMembershipId: project.ownerMembershipId && activeMemberIds.has(project.ownerMembershipId)
          ? project.ownerMembershipId : null,
      };
    });
    const report = purchaseReport(rows, sources);
    // Keep financial totals independent of navigation, strictly scoped to visible projects.
    // Skip draft-only histories on the extra read and avoid carrying text or identities to clients.
    let aggregate = report;
    if (cursor || projects.length > 50) {
      const all = await tx.purchaseProject.findMany({ where: visibleProjectWhere, select: {
        id: true, buyerId: true, state: true, events: {
          where: { kind: { in: ['accepted','won','lost','quote','correct','revoke','confirm','unlink'] } },
          select: { id: true, version: true, kind: true, occurredAt: true, detail: true },
        }, links: { where: { active: true }, select: { source: { select: { id: true, kind: true,
          origin: true, account: true, externalId: true, occurredAt: true } } } },
      } });
      aggregate = purchaseReport(all.map(({ links, ...project }) =>
        ({ ...project, sourceIds: links.map(l => l.source.id) })), all.flatMap(p => p.links.map(l => l.source)));
    }
    const { rows: _details, ...totals } = aggregate;
    const sanitizedReportRows = report.rows.map(r => {
      const hidden = hiddenQuoteEventsByProject.get(r.projectId);
      return hidden && r.currentEventId && hidden.has(r.currentEventId)
        ? { ...r, currentEventId: null }
        : r;
    });
    const outcome = new Map(sanitizedReportRows.map(r => [r.projectId, r.currentEventId]));
    return {
      mode: mode?.mode ?? 'legacy', canManage: me.role === 'admin', membershipId: me.id,
      sellerCompanyId: space.onboardingCompanyId, members: members.map(m => ({ id: m.id, name: m.user.email })),
      deliveries: deliveries.flatMap(d => {
        const inspected = inspectDeliveryForPurchase(workspaceId, sellerOf(d), d);
        if (!inspected) return [];
        return [{ id: d.id, sellerCompanyId: sellerOf(d), leadId: d.leadId, buyerCompanyId: d.engagement.buyerCompanyId,
          companyName: inspected.companyName,
          planStatus: d.contactPlans[0]?.status ?? null, planMissingReason: d.contactPlans[0]?.missingReason ?? null,
          sourceCount: inspected.discoverySource.status === 'recorded' ? 1 : 0,
          discoverySource: inspected.discoverySource }];
      }),
      sources: sources.map(({ links, delivery, ...s }) => ({
        ...s,
        projectIds: links.map(l => l.projectId),
        ...(s.origin === 'delivery' || s.kind === 'delivery'
          ? { discoverySource: resolveDeliveryDiscoverySource(workspaceId, s.sellerCompanyId, delivery, s.externalId) }
          : {}),
      })),
      projects: rows.map(p => {
        const hidden = hiddenQuoteEventsByProject.get(p.id);
        return {
          ...p,
          events: hidden ? p.events.filter(e => !hidden.has(e.id)) : p.events,
          currentOutcomeId: outcome.get(p.id) ?? null,
        };
      }),
      nextCursor: projects.length > 50 ? projects[49]!.id : null,
      nextSourceCursor: recent.length > 100 ? recent[99]!.id : null,
      legacy: legacy.map(q => ({ opportunityId: q.id, qgoId: q.id, saoId: q.sao?.id ?? null, title: q.title, state: q.state,
        leadId: q.leadRef, decision: q.sao?.state ?? null, outcomes: q.sao?.outcomes ?? [], readOnly: !!mode })),
      report: { ...report, rows: sanitizedReportRows, scope: 'page', totals },
    };
  }, { isolationLevel: 'RepeatableRead' });
}
