import type { Prisma, PurchaseSource } from '@prisma/client';
import type { EngineHttp } from '../bff/engine-http.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { followupRecord, followupUuid, followupDeliveryInput } from '../followup/delivery-projection.js';
import { availableEngagementWhere, lockActiveOwner } from '../followup/ownership.js';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { mailboxReadScope, type MailboxContentScope } from '../outreach/mailbox-content.js';
import { hasClassifiedMailboxes } from '../outreach/mailbox-ownership.js';
import { conflict, forbidden, missing } from './purchase-command.js';
import type { Tx } from './purchase-scope.js';

export type PurchaseActor = { id: string; admin: boolean };

export type OwnerStatusSnapshot = {
  status: string;
  user: { status: string };
};

export type ProjectOwnerSnapshot = {
  ownerMembershipId: string | null;
  owner?: OwnerStatusSnapshot | null;
};

export type EngagementOwnerSnapshot = {
  ownerMembershipId: string | null;
  ownerMembership?: OwnerStatusSnapshot | null;
};

export const PROJECT_OWNER_SELECT = {
  ownerMembershipId: true,
  owner: { select: { status: true, user: { select: { status: true } } } },
} as const;

export const SOURCE_ACCESS_INCLUDE = {
  links: {
    select: {
      active: true,
      project: { select: PROJECT_OWNER_SELECT },
    },
  },
} as const;

export type SourceLinkSnapshot = {
  active: boolean;
  project: ProjectOwnerSnapshot;
};

export function isActiveOwnerStatus(owner: OwnerStatusSnapshot | null | undefined): boolean {
  return owner?.status === 'active' && owner.user.status === 'active';
}

export function activeProjectOwnerId(project: ProjectOwnerSnapshot): string | null {
  if (!project.ownerMembershipId) return null;
  return isActiveOwnerStatus(project.owner) ? project.ownerMembershipId : null;
}

export function isDepartedOwnerProject(project: ProjectOwnerSnapshot): boolean {
  return project.ownerMembershipId !== null && activeProjectOwnerId(project) === null;
}

// A missing active owner is not evidence the project has never been assigned.
// Projects, quotations, receipts and attachments share this rule.
export function canAccessPurchaseProject(actor: PurchaseActor, project: ProjectOwnerSnapshot): boolean {
  return actor.admin || project.ownerMembershipId === null || activeProjectOwnerId(project) === actor.id;
}

export const canReadPurchaseProjectQuotes = canAccessPurchaseProject;

export function canWritePurchaseProject(actor: PurchaseActor, project: ProjectOwnerSnapshot): boolean {
  return !isDepartedOwnerProject(project) && (actor.admin || activeProjectOwnerId(project) === actor.id);
}

export function canAccessFollowupEngagement(actor: PurchaseActor, engagement: EngagementOwnerSnapshot): boolean {
  return actor.admin || engagement.ownerMembershipId === null ||
    (engagement.ownerMembershipId === actor.id && isActiveOwnerStatus(engagement.ownerMembership));
}

export function visiblePurchaseProjectWhere(
  workspaceId: string,
  actor: PurchaseActor,
): Prisma.PurchaseProjectWhereInput {
  if (actor.admin) return { workspaceId };
  return {
    workspaceId,
    OR: [
      { ownerMembershipId: null },
      { ownerMembershipId: actor.id, owner: { is: { status: 'active', user: { status: 'active' } } } },
    ],
  };
}

export const readablePurchaseProjectQuotesWhere = visiblePurchaseProjectWhere;

export function visibleFollowupEngagementWhere(
  workspaceId: string,
  actor: PurchaseActor,
): Prisma.FollowupEngagementWhereInput {
  if (actor.admin) return { workspaceId };
  return {
    workspaceId,
    OR: [
      { ownerMembershipId: null },
      { ownerMembershipId: actor.id, ownerMembership: { is: { status: 'active', user: { status: 'active' } } } },
    ],
  };
}

/**
 * 采购来源权限判定（列表、原消息回看、来源关联与建单、幂等回执）：
 * - 管理员可核实业务记录，邮件内容还需核实实际邮箱权限；
 * - 未归单来源仍需叠加邮件线程的跟进范围，不能用采购关联代替跟进授权；
 * - 存在有效关联时，至少一条有效关联指向成员可见项目；
 * - 解除关联后无有效归属（曾有关联但无 active=true 关联）仅管理员核实。
 */
export function canAccessPurchaseSource(
  actor: PurchaseActor,
  links: readonly SourceLinkSnapshot[],
): boolean {
  if (actor.admin) return true;
  if (links.length === 0) return true;
  const activeLinks = links.filter((link) => link.active);
  if (activeLinks.length === 0) return false;
  return activeLinks.some((link) => canAccessPurchaseProject(actor, link.project));
}

export function visiblePurchaseSourceWhere(
  workspaceId: string,
  actor: PurchaseActor,
): Prisma.PurchaseSourceWhereInput {
  if (actor.admin) return { workspaceId };
  const projectWhere = visiblePurchaseProjectWhere(workspaceId, actor);
  return {
    workspaceId,
    AND: [{ OR: [
      { deliveryId: null },
      { delivery: { engagement: availableEngagementWhere(workspaceId, actor.admin) } },
    ] }],
    OR: [
      { links: { none: {} } },
      { links: { some: { active: true, project: projectWhere } } },
    ],
  };
}

type SourceInput = Pick<PurchaseSource, 'kind' | 'origin' | 'account' | 'externalId' |
  'revision' | 'summary' | 'occurredAt'> & Partial<Pick<PurchaseSource, 'deliveryId' | 'threadId'>>;

// All callers hold lockFollowupProjection. Revisions are never upserted over the
// original source. A later revision is separate until explicitly reviewed.
export async function ingestSource(tx: Tx, workspaceId: string, sellerCompanyId: string, input: SourceInput) {
  const { kind, origin, account, externalId, revision } = input;
  const digest = canonicalDigest({ ...input, occurredAt: input.occurredAt.toISOString() });
  const key = { workspaceId, origin, kind, account, externalId, revision };
  const existing = await tx.purchaseSource.findUnique({
    where: { workspaceId_origin_kind_account_externalId_revision: key },
  });
  if (existing) {
    if (existing.digest !== digest || existing.sellerCompanyId !== sellerCompanyId) {
      conflict('PURCHASE_SOURCE_CONFLICT', '同一来源版本已有不同内容，请核对原件或登记新修订');
    }
    return existing;
  }
  return tx.purchaseSource.create({ data: { ...input, workspaceId, sellerCompanyId, digest } });
}

export type SellerProof = {
  workspaceId: string; deliveryId: string; icpId: string; sellerId: string;
  qualificationEventId: string; icpVersion: number | null; contactRevision: number | null;
};

// Older follow-up records often do not have a seller. Resolve the actual ICP
// under the current user before taking the workspace lock, then compare the
// same immutable delivery in the write transaction. A missing profile is not
// evidence that this is the currently onboarded seller.
export async function readSellerProof(db: PrismaService, engine: EngineHttp, tenant: TenantRequestContext,
  key: { deliveryId?: string; sourceId?: string; projectId?: string; commandId: string }): Promise<SellerProof | undefined> {
  const { workspaceId } = tenant;
  const delivery = await db.withWorkspace(workspaceId, async tx => {
    const me = await tx.membership.findFirst({
      where: { workspaceId, userId: tenant.userId, status: 'active', user: { status: 'active' }, workspace: { status: 'ACTIVE' } },
      select: { id: true, role: true },
    });
    if (!me) return;
    const actor: PurchaseActor = { id: me.id, admin: me.role === 'admin' };
    if (await tx.purchaseEvent.findUnique({
      where: { workspaceId_commandId: { workspaceId, commandId: key.commandId } }, select: { id: true },
    })) return;
    if (key.projectId) {
      const targetProject = await tx.purchaseProject.findFirst({
        where: { workspaceId, id: key.projectId },
        select: PROJECT_OWNER_SELECT,
      });
      if (!targetProject || !canWritePurchaseProject(actor, targetProject)) return;
    }
    let id = key.deliveryId;
    if (!id && key.sourceId) {
      const source = await tx.purchaseSource.findFirst({
        where: { id: key.sourceId, workspaceId },
        select: { deliveryId: true, ...SOURCE_ACCESS_INCLUDE },
      });
      if (!source || !canAccessPurchaseSource(actor, source.links)) return;
      id = source.deliveryId ?? undefined;
    }
    if (!id) return;
    const row = await tx.followupDelivery.findFirst({
      where: { workspaceId, id },
      select: {
        id: true, icpId: true, qualificationEventId: true, icpVersion: true, contactRevision: true,
        engagement: {
          select: {
            ownerMembershipId: true,
            ownerMembership: { select: { status: true, user: { select: { status: true } } } },
          },
        },
        purchaseSources: {
          where: { workspaceId, origin: 'delivery', kind: 'delivery', account: 'engine', revision: 1 },
          select: { externalId: true, ...SOURCE_ACCESS_INCLUDE },
        },
      },
    });
    if (!row || !canAccessFollowupEngagement(actor, row.engagement) ||
        (row.engagement.ownerMembershipId !== null && !isActiveOwnerStatus(row.engagement.ownerMembership))) return;
    const existingDeliverySource = row.purchaseSources.find((s) => s.externalId === row.qualificationEventId);
    if (existingDeliverySource && !canAccessPurchaseSource(actor, existingDeliverySource.links)) return;
    return {
      id: row.id,
      icpId: row.icpId,
      qualificationEventId: row.qualificationEventId,
      icpVersion: row.icpVersion,
      contactRevision: row.contactRevision,
    };
  });
  if (!delivery) return;
  const response = await engine.call(tenant, 'GET', '/icps/' + delivery.icpId, {
    timeoutMs: 5000, redirect: 'error',
  }).catch(() => null);
  const profile = response?.status === 200 ? followupRecord(followupRecord(response.body)?.data) : null;
  const sellerId = followupUuid(profile?.companyId);
  if (!sellerId || followupUuid(profile?.id) !== delivery.icpId) return;
  if (delivery.icpVersion !== null && (typeof profile?.version !== 'number' ||
      !Number.isSafeInteger(profile.version) || profile.version < delivery.icpVersion)) return;
  const { id, ...revision } = delivery;
  return { workspaceId, ...revision, deliveryId: id, sellerId };
}

async function deliverySource(
  tx: Tx,
  workspaceId: string,
  expectedSeller: string | undefined,
  deliveryId: string,
  proof?: SellerProof,
  actor?: PurchaseActor,
) {
  const delivery = await tx.followupDelivery.findFirst({
    where: { workspaceId, id: deliveryId },
    include: {
      qualifiedLead: true,
      engagement: {
        include: {
          ownerMembership: { select: { status: true, user: { select: { status: true } } } },
        },
      },
    },
  });
  if (!delivery) missing();
  if (actor && (!canAccessFollowupEngagement(actor, delivery.engagement) ||
      (delivery.engagement.ownerMembershipId !== null && !isActiveOwnerStatus(delivery.engagement.ownerMembership)))) forbidden();
  if (actor && !actor.admin) {
    const existingDeliverySource = await tx.purchaseSource.findUnique({
      where: {
        workspaceId_origin_kind_account_externalId_revision: {
          workspaceId,
          origin: 'delivery',
          kind: 'delivery',
          account: 'engine',
          externalId: delivery.qualificationEventId,
          revision: 1,
        },
      },
      include: SOURCE_ACCESS_INCLUDE,
    });
    if (existingDeliverySource && !canAccessPurchaseSource(actor, existingDeliverySource.links)) {
      forbidden();
    }
  }
  const sellerCompanyId = expectedSeller ?? proof?.sellerId;
  const basis = followupDeliveryInput(delivery.qualifiedLead);
  if (!sellerCompanyId || typeof basis === 'string' || basis.suppressed || basis.leadId !== delivery.leadId ||
      delivery.qualificationEventId !== delivery.qualifiedLead.eventId ||
      basis.buyerCompanyId !== delivery.engagement.buyerCompanyId || basis.icpId !== delivery.icpId ||
      basis.evidenceDigest !== delivery.evidenceDigest || basis.icpVersion !== delivery.icpVersion ||
      basis.contactRevision !== delivery.contactRevision || basis.snapshotVersion !== delivery.snapshotVersion ||
      basis.candidateBatchRef !== delivery.candidateBatchRef ||
      basis.validUntil?.getTime() !== delivery.validUntil?.getTime() ||
      delivery.qualifiedLead.workspaceId !== workspaceId || delivery.engagement.workspaceId !== workspaceId ||
      delivery.engagement.productLineId !== delivery.icpId ||
      (delivery.engagement.sellerCompanyId !== null && delivery.engagement.sellerCompanyId !== sellerCompanyId) ||
      !proof || proof.workspaceId !== workspaceId || proof.sellerId !== sellerCompanyId ||
      proof.deliveryId !== delivery.id || proof.icpId !== delivery.icpId ||
      proof.qualificationEventId !== delivery.qualificationEventId ||
      proof.icpVersion !== delivery.icpVersion || proof.contactRevision !== delivery.contactRevision) {
    conflict('PURCHASE_DELIVERY_CHANGED', '请核对原交付、卖家和停联状态');
  }
  return ingestSource(tx, workspaceId, sellerCompanyId, {
    kind: 'delivery', origin: 'delivery', account: 'engine', externalId: delivery.qualificationEventId,
    revision: 1, summary: 'LeadQualified', deliveryId, occurredAt: delivery.createdAt,
  });
}

export async function resolveSource(
  tx: Tx,
  workspaceId: string,
  sellerCompanyId: string | undefined,
  key: { sourceId?: string; deliveryId?: string },
  proof?: SellerProof,
  actor?: PurchaseActor,
) {
  if (key.deliveryId) return deliverySource(tx, workspaceId, sellerCompanyId, key.deliveryId, proof, actor);
  if (!key.sourceId) missing();
  const source = await tx.purchaseSource.findFirst({
    where: {
      id: key.sourceId,
      workspaceId,
      ...(sellerCompanyId !== undefined ? { sellerCompanyId } : {}),
    },
    include: SOURCE_ACCESS_INCLUDE,
  });
  if (!source) missing();
  if (actor && !canAccessPurchaseSource(actor, source.links)) forbidden();
  if (actor) await requireMailSourceAccess(tx, workspaceId, actor, source, 'assign');
  if (source.deliveryId) {
    const verified = await deliverySource(tx, workspaceId, source.sellerCompanyId, source.deliveryId, proof, actor);
    if (verified.id !== source.id) conflict('PURCHASE_SOURCE_CONFLICT', '交付来源与所选修订不一致');
    return verified;
  }
  const { links: _links, ...plainSource } = source;
  return plainSource;
}

export async function linkSource(tx: Tx, workspaceId: string, projectId: string, sourceId: string) {
  // This is the common write boundary for manual and verified chat links.
  // A new unassigned project must not make a pending project's evidence public.
  const pending = await tx.purchaseLink.findFirst({
    where: { workspaceId, sourceId, active: true, project: {
      ownerMembershipId: { not: null },
      NOT: { owner: { is: { status: 'active', user: { status: 'active' } } } },
    } },
    select: { projectId: true },
  });
  if (pending) forbidden();
  const key = { workspaceId, projectId, sourceId };
  const prior = await tx.purchaseLink.findUnique({ where: { workspaceId_projectId_sourceId: key } });
  if (prior?.active) conflict('PURCHASE_ALREADY_LINKED', '该来源已经关联');
  if (prior) await tx.purchaseLink.update({ where: { workspaceId_projectId_sourceId: key }, data: { active: true } });
  else await tx.purchaseLink.create({ data: key });
}

// Only a workspace that has never used typed mailboxes can use the old
// workspace-wide mail view. A feature rollback still allows manual records.
type PurchaseMailAccess = MailboxContentScope | 'manual-only' | null;

export async function purchaseMailAccess(tx: Tx, ctx: TenantRequestContext): Promise<PurchaseMailAccess> {
  if (ctx.mailboxOwnership) {
    return await mailboxReadScope(tx, ctx, { OUTREACH_MAILBOX_OWNERSHIP_ENABLED: true }) ?? 'manual-only';
  }
  return await hasClassifiedMailboxes(tx, ctx.workspaceId) ? 'manual-only' : null;
}

// A pending sender check and a pasted message both have a null purchase
// threadId. Resolve the original inbound message even for those sources.
async function inaccessibleMessages(tx: Tx, workspaceId: string, ids: string[], access: PurchaseMailAccess) {
  const hidden = new Set<string>();
  if (!access) return hidden;
  const mail = await tx.purchaseSource.findMany({
    where: { workspaceId, origin: 'mail', id: { in: ids } },
    select: { id: true, externalId: true, threadId: true, account: true, kind: true },
  });
  if (!mail.length) return hidden;
  const messageIds = mail.flatMap(s => followupUuid(s.externalId) ?? []);
  const manual = { workspaceId, mailboxId: null, mailboxScope: 'manual' };
  const message = access === 'manual-only'
    ? { ...manual, erasedAt: null, erasureHoldAt: null, OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] }
    : access.message;
  const thread = access === 'manual-only' ? manual : access.thread;
  const reply = access === 'manual-only' ? { workspaceId, sourceMailbox: null } : access.reply;
  const readable = await tx.followupMessage.findMany({
    where: {
      workspaceId, direction: 'inbound', id: { in: messageIds },
      AND: [
        message,
        { OR: [{ threadId: null }, { thread: { is: thread } }] },
        { OR: [{ replyId: null }, { reply: { is: reply } }] },
      ],
    },
    select: { id: true, mailboxId: true, mailboxScope: true, threadId: true },
  });
  const originals = new Map(readable.map(m => [m.id, m]));
  for (const source of mail) {
    const original = originals.get(source.externalId.toLowerCase());
    if (!original || source.kind !== 'email' ||
        source.account !== (original.mailboxId ?? 'shared') ||
        original.mailboxScope !== (original.mailboxId ? 'mailbox:' + original.mailboxId : 'manual') ||
        (source.threadId && source.threadId !== original.threadId)) hidden.add(source.id);
  }
  return hidden;
}

// Project access, employment checks on linked follow-ups and mailbox
// ownership are independent. Never expose a hidden source through a cursor.
export async function restrictedMailSources(
  tx: Tx, workspaceId: string, actor: PurchaseActor, ids: string[], access: PurchaseMailAccess,
) {
  if (!ids.length) return new Set<string>();
  const hidden = await inaccessibleMessages(tx, workspaceId, ids, access);
  if (actor.admin) return hidden;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM public.purchase_source s
    WHERE s.workspace_id = ${workspaceId}::uuid AND s.origin = 'mail' AND s.thread_id IS NOT NULL
      AND s.id = ANY(${ids}::uuid[])
      AND NOT EXISTS (
        SELECT 1 FROM public.followup_thread t
        LEFT JOIN public.followup_engagement e
          ON e.workspace_id = t.workspace_id AND e.id = t.engagement_id
        LEFT JOIN public.membership m
          ON m.workspace_id = e.workspace_id AND m.id = e.owner_membership_id
        LEFT JOIN public.users u ON u.id = m.user_id
        WHERE t.workspace_id = s.workspace_id AND t.id = s.thread_id
          AND (t.claim_state <> 'linked' OR (e.id IS NOT NULL AND
            (e.owner_membership_id IS NULL OR (m.status = 'active' AND u.status = 'active'))))
      )`;
  for (const row of rows) hidden.add(row.id);
  return hidden;
}

// The caller holds the projection and membership locks. Keep the relationship
// and the current account stable until the purchase command commits.
export async function requireMailSourceAccess(
  tx: Tx, workspaceId: string, actor: PurchaseActor,
  source: Pick<PurchaseSource, 'origin' | 'threadId' | 'externalId'>, use: 'assign' | 'existing',
) {
  if (source.origin !== 'mail' || !source.threadId) return;
  // Threads are immutable to the app role. Lock the originating message,
  // which would have to change or be deleted when its thread is removed.
  const messageId = followupUuid(source.externalId);
  if (!messageId) forbidden();
  const [thread] = await tx.$queryRaw<{ state: string; engagementId: string | null }[]>`
    SELECT t.claim_state AS state, t.engagement_id AS "engagementId" FROM public.followup_thread t
    JOIN public.followup_message m ON m.workspace_id=t.workspace_id AND m.thread_id=t.id
    WHERE t.workspace_id = ${workspaceId}::uuid AND t.id = ${source.threadId}::uuid
      AND m.id = ${messageId}::uuid AND m.erased_at IS NULL AND m.erasure_hold_at IS NULL FOR SHARE OF m`;
  if (!thread) forbidden();
  if (thread.state !== 'linked') return;
  const [engagement] = await tx.$queryRaw<{ ownerId: string | null }[]>`
    SELECT owner_membership_id AS "ownerId" FROM public.followup_engagement
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${thread.engagementId}::uuid FOR SHARE`;
  if (!engagement) forbidden();
  if (!engagement.ownerId) return;
  if (use === 'assign' && !actor.admin && actor.id !== engagement.ownerId) forbidden();
  if (!await lockActiveOwner(tx, workspaceId, engagement.ownerId, 'current')) forbidden();
}

// Check replay's effective source for new results only. Reconciliation and
// read-only receipt lookup must not require a new authorization.
export async function requireOutcomeSource(
  tx: Tx, workspaceId: string, actor: PurchaseActor,
  sources: readonly PurchaseSource[], sourceId: string | null,
) {
  if (!sourceId) return;
  const source = sources.find(s => s.id === sourceId);
  if (!source) missing();
  await requireMailSourceAccess(tx, workspaceId, actor, source, 'existing');
}
