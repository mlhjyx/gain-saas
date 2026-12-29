import { maskEmailLocalPart } from '@gain-saas/shared';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../shared/prisma.service.js';
import type { ContactAvatarsService } from '../tenant/contact-avatars.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { mailboxSnapshot, verifyAfterHydration } from '../outreach/sent-history.js';
import { forbidden, invalid, purchaseQuery } from './purchase-command.js';
import {
  DELIVERY_DISCOVERY_SELECT,
  inspectDeliveryForPurchase,
  resolveDeliveryDiscoverySource,
} from './purchase-discovery-source.js';
import { purchaseReport } from './purchase-results.js';
import {
  isDepartedOwnerProject,
  purchaseMailAccess,
  restrictedMailSources,
  visibleFollowupEngagementWhere,
  visiblePurchaseProjectWhere,
  visiblePurchaseSourceWhere,
  type PurchaseActor,
} from './purchase-sources.js';

export async function readPurchases(
  db: PrismaService,
  ctx: TenantRequestContext,
  raw: unknown,
  contactAvatars?: ContactAvatarsService,
) {
  const query = purchaseQuery.safeParse(raw);
  if (!query.success) invalid();
  const { workspaceId } = ctx;
  const { leadId, conversationId, cursor, focusId, focusSourceId, sourceBefore } = query.data;
  const { baseResult, avatarTargets, snapshot } = await db.withWorkspace(workspaceId, async tx => {
    const members = await tx.membership.findMany({ where: { workspaceId, status: 'active', user: { status: 'active' } },
      select: { id: true, userId: true, role: true, user: { select: { email: true } } } });
    const me = members.find(m => m.userId === ctx.userId);
    if (!me) forbidden();
    const actor: PurchaseActor = { id: me.id, admin: me.role === 'admin' };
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
    const mail = await purchaseMailAccess(tx, ctx);
    const scope = mail === 'manual-only' ? null : mail;
    const restricted = (ids: string[]) => restrictedMailSources(tx, workspaceId, actor, ids, mail);
    const opportunities = await tx.qgo.findMany({
      where: { workspaceId, ...(leadId && { leadRef: leadId }) },
      orderBy: { createdAt: 'desc' }, take: 100,
      select: { id: true, leadRef: true, title: true, state: true, sao: { select: { id: true, state: true,
        outcomes: { select: { outcome: true, occurredAt: true }, orderBy: { occurredAt: 'asc' } } } } },
    });
    // Imported opportunities retain the QGO id. Do not expose the same
    // project again through the legacy list after its owner becomes inactive.
    const restrictedProjects = !actor.admin && mode && opportunities.length
      ? await tx.purchaseProject.findMany({
          where: { workspaceId, id: { in: opportunities.map(q => q.id) }, NOT: visibleProjectWhere },
          select: { id: true },
        })
      : [];
    const restrictedIds = new Set(restrictedProjects.map(p => p.id));
    const legacy = opportunities.filter(q => !restrictedIds.has(q.id));
    const deliveries = await tx.followupDelivery.findMany({
      where: visibleDeliveryWhere, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
      select: { id: true, ...DELIVERY_DISCOVERY_SELECT,
        purchaseSources: { where: { workspaceId, origin: 'delivery', kind: 'delivery' },
          select: { sellerCompanyId: true, externalId: true } },
        contactPlans: { orderBy: { revision: 'desc' }, take: 1, select: { status: true, missingReason: true } } },
    });
    const sellerOf = (d: (typeof deliveries)[number]) => d.engagement.sellerCompanyId ??
      d.purchaseSources.find(s => s.externalId === d.qualificationEventId)?.sellerCompanyId ?? null;
    const resolveAvatars = Boolean(contactAvatars?.canReadPersonalAvatars(ctx));
    const projectQuery = {
      select: { id: true, sellerCompanyId: true, title: true, version: true, state: true, buyerId: true,
        ownerMembershipId: true,
        owner: { select: { status: true, employeeName: true, user: { select: { status: true, email: true } } } },
        products: true, participants: true, nextStep: true, createdAt: true,
        buyer: { select: { name: true, ...(resolveAvatars ? { canonicalId: true } : {}) } },
        links: { where: { active: true, source: visibleSourceWhere }, select: { sourceId: true, source: { select: { deliveryId: true } } } },
        events: { where: { NOT: { kind: { startsWith: 'handover_' } } },
          orderBy: { version: 'asc' }, select: { id: true, kind: true, occurredAt: true, recordedAt: true,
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
          AND: [visibleSourceWhere],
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
    let before = sourceBefore ? await tx.purchaseSource.findFirst({
      where: { AND: [visibleSourceWhere, { id: sourceBefore }] }, select: { id: true, createdAt: true },
    }) : null;
    if (sourceBefore && (!before || (await restricted([sourceBefore])).size)) invalid();
    // A whole page can be restricted. Advance over fetched rows, but issue a
    // cursor only for a visible row in this repeatable-read snapshot.
    const recent: { id: string }[] = [];
    while (recent.length < 101) {
      const batch: { id: string; createdAt: Date }[] = await tx.purchaseSource.findMany({
        where: before
          ? { AND: [visibleSourceWhere, { OR: [
            { createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } },
          ] }] }
          : visibleSourceWhere,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 101, select: { id: true, createdAt: true },
      });
      const hidden = await restricted(batch.map(row => row.id));
      recent.push(...batch.filter(row => !hidden.has(row.id)));
      if (batch.length < 101) break;
      before = batch[batch.length - 1]!;
    }
    const conversation = conversationId ? await tx.purchaseSource.findMany({
      where: { AND: [visibleSourceWhere, { kind: 'whatsapp', threadId: conversationId }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100, select: { id: true },
    }) : [];
    const candidateSourceIds = [...new Set([
      ...sourceIds,
      ...(focusSourceId ? [focusSourceId] : []),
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
    // Keep the original evidence for server-side financial reconciliation.
    // Apply visibility to the returned projection, including historical events.
    const references = new Set(candidateSourceIds);
    for (const project of page) for (const event of project.events) {
      const detail = event.detail;
      if (!detail || typeof detail !== 'object' || Array.isArray(detail)) continue;
      for (const field of ['sourceId', 'sourceIds', 'inquiryIds']) {
        const value = detail[field];
        for (const id of Array.isArray(value) ? value : [value]) {
          if (typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) references.add(id);
        }
      }
    }
    const restrictedMail = await restricted([...references]);
    const visible = (id: string) => !restrictedMail.has(id.toLowerCase());
    const rows = page.map(({ buyer, links, owner, ...project }) => {
      const needsHandover = isDepartedOwnerProject({ ownerMembershipId: project.ownerMembershipId, owner });
      const formerOwnerName = actor.admin && needsHandover && owner
        ? owner.employeeName?.trim() || maskEmailLocalPart(owner.user.email) : null;
      return {
        ...project, directLead: directLead.has(project.id), relatedConversation: relatedConversation.has(project.id),
        relatedLead: directLead.has(project.id) || (!!project.buyerId && relatedBuyers.has(project.buyerId)),
        buyerName: buyer?.name ?? null, sourceIds: links.map(l => l.sourceId),
        deliveryIds: links.flatMap(l => l.source.deliveryId ? [l.source.deliveryId] : []),
        needsHandover, formerOwnerName,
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
        }, links: { where: { active: true, source: visibleSourceWhere }, select: { source: { select: { id: true, kind: true,
          origin: true, account: true, externalId: true, occurredAt: true } } } },
      } });
      aggregate = purchaseReport(all.map(({ links, ...project }) =>
        ({ ...project, sourceIds: links.map(l => l.source.id) })), all.flatMap(p => p.links.map(l => l.source)));
    }
    const { rows: _details, ...totals } = aggregate;
    const avatarTargets = resolveAvatars
      ? await (async () => {
          const sourceById = new Map(sources.map((s) => [s.id, s]));
          const buyerCanonicalByProject = new Map(
            page.map((p) => [
              p.id,
              (p.buyer as { name: string; canonicalId?: string | null } | null)?.canonicalId ?? null,
            ]),
          );
          return contactAvatars!.preparePurchaseProjectTargetsTx(
            tx,
            ctx,
            rows.map((p) => ({
              id: p.id,
              buyerCanonicalId: buyerCanonicalByProject.get(p.id) ?? null,
              sources: p.sourceIds
                .filter(visible)
                .map((sid) => sourceById.get(sid))
                .filter((s): s is NonNullable<typeof s> => Boolean(s))
                .map((s) => ({
                  id: s.id,
                  origin: s.origin,
                  kind: s.kind,
                  threadId: s.threadId,
                  externalId: s.externalId,
                  summary: s.summary,
                  deliveryBuyerCompanyId: s.delivery?.engagement.buyerCompanyId ?? null,
                })),
            })),
            scope,
          );
        })()
      : [];
    const outcome = new Map(report.rows.map(r => [r.projectId, r.currentEventId]));
    return {
      avatarTargets,
      snapshot: mailboxSnapshot(scope),
      baseResult: {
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
        sources: sources.filter(s => visible(s.id)).map(({ links, delivery, ...s }) => ({
          ...s,
          projectIds: links.map(l => l.projectId),
          ...(s.origin === 'delivery' || s.kind === 'delivery'
            ? { discoverySource: resolveDeliveryDiscoverySource(workspaceId, s.sellerCompanyId, delivery, s.externalId) }
            : {}),
        })),
        projects: rows.map(p => ({ ...p, currentOutcomeId: outcome.get(p.id) ?? null,
          contactAvatar: null as import('../tenant/contact-avatars.service.js').ContactAvatarView | null,
          sourceIds: p.sourceIds.filter(visible),
          events: restrictedMail.size ? p.events.map(event => ({ ...event, detail: visibleEventDetail(event.detail, visible) })) : p.events,
        })),
        nextCursor: projects.length > 50 ? projects[49]!.id : null,
        nextSourceCursor: recent.length > 100 ? recent[99]!.id : null,
        legacy: legacy.map(q => ({ opportunityId: q.id, qgoId: q.id, saoId: q.sao?.id ?? null, title: q.title, state: q.state,
          leadId: q.leadRef, decision: q.sao?.state ?? null, outcomes: q.sao?.outcomes ?? [], readOnly: !!mode })),
        report: { ...report, scope: 'page', totals, rows: report.rows.map(row => ({
          ...row,
          firstSourceId: row.firstSourceId && visible(row.firstSourceId) ? row.firstSourceId : null,
          primarySourceId: row.primarySourceId && visible(row.primarySourceId) ? row.primarySourceId : null,
          assistSourceIds: row.assistSourceIds.filter(visible),
        })) },
      },
    };
  }, { isolationLevel: 'RepeatableRead' });
  if (avatarTargets.length === 0 || !contactAvatars) {
    return baseResult;
  }
  const projectAvatars = await contactAvatars.hydratePurchaseProjectAvatars(ctx, avatarTargets);
  await verifyAfterHydration(db, ctx, { OUTREACH_MAILBOX_OWNERSHIP_ENABLED: ctx.mailboxOwnership === true }, snapshot);
  return {
    ...baseResult,
    projects: baseResult.projects.map((p) => ({
      ...p,
      contactAvatar: projectAvatars.get(p.id) ?? null,
    })),
  };
}

function visibleEventDetail(detail: Prisma.JsonValue, visible: (id: string) => boolean): Prisma.JsonValue {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return detail;
  const result = { ...detail };
  if (typeof detail.sourceId === 'string' && !visible(detail.sourceId)) {
    delete result.sourceId;
    delete result.threadId;
    delete result.parentId;
  }
  for (const key of ['sourceIds', 'inquiryIds']) {
    const ids = detail[key];
    if (Array.isArray(ids)) result[key] = ids.filter(id => typeof id === 'string' && visible(id));
  }
  return result;
}
