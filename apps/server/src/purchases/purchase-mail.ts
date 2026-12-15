import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { ingestSource } from './purchase-sources.js';
import type { Tx } from './purchase-scope.js';

/** Caller holds the followup projection lock. Only an exact verified parent,
 * or a thread explicitly associated by sales, can determine the purchase.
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
  const source = await ingestSource(tx, workspaceId, scope.sellerCompanyId, {
    kind: 'email', origin: 'mail', account: message.mailboxId ?? 'shared', externalId: message.id,
    threadId: allowThreadLink ? message.threadId : null, revision: 1, occurredAt: message.arrivedAt,
    summary,
  });
  // Pasted MIME or ambiguous outbound replies cannot auto-link a purchase project.
  if (!allowThreadLink || !message.threadId) return;
  const keys = [...new Set([message.inReplyToKey, ...message.referenceKeys].filter((v): v is string => !!v))];
  if (!keys.length) return;
  // Outbound replies hash references with outbound:, while pure-inbound threads hash references with inbound:.
  // Join strictly through verified parent/reference keys within the same thread, never by domain or recency.
  const messages = await tx.followupMessage.findMany({
    where: { workspaceId, mailboxScope: message.mailboxScope, messageKey: { in: keys },
      erasedAt: null, erasureHoldAt: null },
    select: { id: true, messageKey: true, threadId: true, direction: true, inReplyToKey: true, referenceKeys: true },
  });
  if (!messages.length || messages.some(row => row.threadId !== message.threadId)) return;
  const parent = messages.find(row => row.messageKey === message.inReplyToKey);
  const referenced = new Set(messages.map(row => row.messageKey));
  const candidates = await tx.purchaseLink.findMany({
    where: { workspaceId, active: true, source: { origin: 'mail', threadId: message.threadId,
      summary: { in: ['INBOUND_MESSAGE', 'OFFSITE_FIRST_INQUIRY'] },
      account: source.account, id: { not: source.id } } },
    select: { projectId: true, source: { select: { externalId: true } } },
  });
  if (!candidates.length) return;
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
  const project = await tx.purchaseProject.findFirst({ where: {
    workspaceId, id: projectId, state: { not: 'review' }, sellerCompanyId: scope.sellerCompanyId,
  } });
  if (!project || await tx.purchaseLink.findFirst({ where: { workspaceId, sourceId: source.id } })) return;
  await tx.purchaseLink.create({ data: { workspaceId, sourceId: source.id, projectId } });
  await tx.purchaseProject.update({ where: { workspaceId_id: { workspaceId, id: projectId } },
    data: { version: { increment: 1 } } });
  await tx.purchaseEvent.create({ data: {
    workspaceId, projectId, sourceId: source.id, kind: 'mail_received', commandId: randomUUID(),
    version: project.version + 1, occurredAt: message.arrivedAt, digest: canonicalDigest([message.id, projectId]),
    detail: { sourceId: source.id, parentId: parent?.id ?? null, threadId: message.threadId },
  } });
}
