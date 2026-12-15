import { randomUUID } from 'node:crypto';
import { Prisma, type PurchaseSource } from '@prisma/client';
import { draftSourceSchema } from '../followup/draft-source.js';
import { followupRecord } from '../followup/delivery-projection.js';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { ingestSource } from './purchase-sources.js';
import type { Tx } from './purchase-scope.js';

/** Caller holds the followup projection lock. Only a unique verified delivery
 * or exact mail references within an associated thread can determine the purchase.
 * No match by address, company, lead, last update or acceptance time. */
export async function receivePurchaseMail(
  tx: Tx,
  workspaceId: string,
  messageId: string,
  verified: boolean,
  pasted = false,
  mode: 'outbound_reply' | 'offsite_first_inquiry' | 'possible_outbound_reply' = 'outbound_reply',
) {
  const scope = await tx.purchaseMode.findUnique({ where: { workspaceId }, include: {
    workspace: { select: { onboardingCompanyId: true, status: true } },
  } });
  if (scope?.mode !== 'active' || scope.workspace.status !== 'ACTIVE' ||
      scope.sellerCompanyId !== scope.workspace.onboardingCompanyId) return;
  const message = await tx.followupMessage.findFirst({
    where: { workspaceId, id: messageId, direction: 'inbound', erasedAt: null, erasureHoldAt: null },
    include: { thread: { select: {
      claimState: true,
      touch: { select: {
        draftId: true, draft: { select: { batchId: true } },
        delivery: { select: {
          id: true, engagementId: true, qualificationEventId: true, icpId: true, qualifiedLeadId: true,
          leadId: true, icpVersion: true, snapshotVersion: true,
          engagement: { select: { sellerCompanyId: true, buyerCompanyId: true } },
          purchaseSources: { where: { workspaceId, kind: 'delivery', origin: 'delivery' },
            select: { sellerCompanyId: true, externalId: true,
              links: { where: { active: true }, select: { projectId: true } } } },
        } },
      } },
    } } },
  });
  if (!message) return;
  const summary = pasted
    ? 'MANUAL_MAIL_REVIEW'
    : mode === 'possible_outbound_reply'
      ? 'PENDING_OUTBOUND_LINK'
      : mode === 'offsite_first_inquiry'
        ? (verified ? 'OFFSITE_FIRST_INQUIRY' : 'PENDING_SENDER_VERIFICATION')
        : (verified ? 'INBOUND_MESSAGE' : 'PENDING_SENDER_VERIFICATION');
  const allowThreadLink = !pasted && verified && mode !== 'possible_outbound_reply';
  const account = message.mailboxId ?? 'shared';
  const threadId = allowThreadLink ? message.threadId : null;
  const touch = message.thread?.claimState === 'linked' ? message.thread.touch : null;
  const sellers = new Set<string>();
  const deliveryProjects = new Set<string>();
  if (touch) {
    const { delivery } = touch;
    if (delivery.engagement.sellerCompanyId) sellers.add(delivery.engagement.sellerCompanyId);
    for (const row of delivery.purchaseSources) {
      if (row.externalId !== delivery.qualificationEventId) continue;
      sellers.add(row.sellerCompanyId);
      for (const link of row.links) deliveryProjects.add(link.projectId);
    }
    // A reply can arrive before the delivery has ever been opened as a project.
    if (!sellers.size) {
      const event = await tx.outreachBatchEvent.findFirst({
        where: { workspaceId, batchId: touch.draft.batchId, type: { in: ['DRAFT_ADDED', 'DRAFT_EDITED'] },
          AND: [{ detail: { path: ['draftId'], equals: touch.draftId } },
            { detail: { path: ['source'], not: Prisma.AnyNull } }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { detail: true },
      });
      const detail = followupRecord(event?.detail);
      const proof = draftSourceSchema.safeParse(detail?.source);
      if (proof.success && detail?.deliveryId === delivery.id && detail.engagementId === delivery.engagementId &&
          proof.data.workspaceId === workspaceId && proof.data.qualificationEventId === delivery.qualificationEventId &&
          proof.data.qualifiedLeadId === delivery.qualifiedLeadId && proof.data.icpId === delivery.icpId &&
          proof.data.leadId === delivery.leadId && proof.data.buyerCompanyId === delivery.engagement.buyerCompanyId &&
          proof.data.icpVersion === delivery.icpVersion && proof.data.snapshotVersion === delivery.snapshotVersion) {
        sellers.add(proof.data.sellerCompanyId);
      }
    }
  }
  const candidates = threadId ? await tx.purchaseLink.findMany({
    where: { workspaceId, active: true, source: { origin: 'mail', threadId, account,
      summary: { in: ['INBOUND_MESSAGE', 'OFFSITE_FIRST_INQUIRY'] }, externalId: { not: message.id } } },
    select: { projectId: true, project: { select: { sellerCompanyId: true } },
      source: { select: { externalId: true } } },
  }) : [];
  for (const candidate of candidates) sellers.add(candidate.project.sellerCompanyId);
  // Contradictory evidence must not be turned into a primary-seller inquiry.
  if (sellers.size > 1) return;
  const seller = [...sellers][0] ?? scope.sellerCompanyId;
  const source = await ingestSource(tx, workspaceId, seller, {
    kind: 'email', origin: 'mail', account, externalId: message.id,
    threadId, revision: 1, occurredAt: message.arrivedAt, summary,
  });
  if (!threadId) return;
  const keys = [...new Set([message.inReplyToKey, ...message.referenceKeys].filter((v): v is string => !!v))];
  // Outbound replies hash references with outbound:, while pure-inbound threads hash references with inbound:.
  // Join strictly through verified parent/reference keys within the same thread, never by domain or recency.
  const messages = await tx.followupMessage.findMany({
    where: { workspaceId, mailboxScope: message.mailboxScope, messageKey: { in: keys },
      erasedAt: null, erasureHoldAt: null },
    select: { id: true, messageKey: true, threadId: true, direction: true, inReplyToKey: true, referenceKeys: true },
  });
  if (messages.some(row => row.threadId !== threadId)) return;
  const parent = messages.find(row => row.messageKey === message.inReplyToKey);
  const referenced = new Set(messages.map(row => row.messageKey));
  // Only the first verified reply can use the unique original delivery alone.
  // Once a conversation has purchase links, require the existing reference checks.
  if (!candidates.length) {
    if (deliveryProjects.size !== 1 || (keys.length && !messages.length)) return;
    return attachMail(tx, workspaceId, source, [...deliveryProjects][0], parent?.id);
  }
  if (!messages.length) return;
  const prior = await tx.followupMessage.findMany({
    where: { workspaceId, mailboxScope: message.mailboxScope, threadId: message.threadId,
      id: { in: candidates.map(row => row.source.externalId) }, direction: 'inbound',
      erasedAt: null, erasureHoldAt: null },
    select: { id: true, messageKey: true, inReplyToKey: true, referenceKeys: true },
  });
  // In-Reply-To may pick a parent, but it cannot resolve conflicting purchases
  // in References. A known parent must also point to the sole project itself.
  const linked = new Set(prior.filter(row =>
    referenced.has(row.messageKey) || (row.inReplyToKey && referenced.has(row.inReplyToKey)) ||
    row.referenceKeys.some(key => referenced.has(key))).map(row => row.id));
  const projects = new Set(candidates.filter(c => linked.has(c.source.externalId)).map(c => c.projectId));
  if (projects.size !== 1) return;
  if (
    parent &&
    !prior.some(
      row =>
        row.messageKey === parent.messageKey ||
        row.inReplyToKey === parent.messageKey ||
        (parent.direction === 'inbound' &&
          (parent.inReplyToKey === row.messageKey || parent.referenceKeys.includes(row.messageKey))),
    )
  ) {
    return;
  }
  const projectId = [...projects][0];
  if (deliveryProjects.size && !deliveryProjects.has(projectId)) return;
  return attachMail(tx, workspaceId, source, projectId, parent?.id);
}

async function attachMail(tx: Tx, workspaceId: string, source: PurchaseSource, projectId: string, parentId?: string) {
  const project = await tx.purchaseProject.findFirst({ where: {
    workspaceId, id: projectId, state: { not: 'review' }, sellerCompanyId: source.sellerCompanyId,
  } });
  if (!project || await tx.purchaseLink.findFirst({ where: { workspaceId, sourceId: source.id } })) return;
  await tx.purchaseLink.create({ data: { workspaceId, sourceId: source.id, projectId } });
  await tx.purchaseProject.update({ where: { workspaceId_id: { workspaceId, id: projectId } },
    data: { version: { increment: 1 } } });
  await tx.purchaseEvent.create({ data: {
    workspaceId, projectId, sourceId: source.id, kind: 'mail_received', commandId: randomUUID(),
    version: project.version + 1, occurredAt: source.occurredAt, digest: canonicalDigest([source.externalId, projectId]),
    detail: { sourceId: source.id, parentId: parentId ?? null, threadId: source.threadId },
  } });
}
