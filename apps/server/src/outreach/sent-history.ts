import type { FollowupThreadAttribution, Prisma } from '@prisma/client';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { reviewAddressKeys } from './outreach-recipient-review.store.js';
import { mailbox } from './manual-reply-headers.js';
import { headerValues, type ParsedEmail } from './outreach-email-ingest.js';
import type { FollowupImapSource, FollowupMailLinksService } from '../followup/mail-links.service.js';
import { followupRecord, followupUuid } from '../followup/delivery-projection.js';
import type { AppConfig } from '../config/configuration.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { mailboxReadScope, type MailboxContentScope } from './mailbox-content.js';
import { mailboxChanged } from './mailbox-ownership.js';

export type MailboxSnapshot = Pick<MailboxContentScope, 'versions' | 'issuedAt'> | null;

export function mailboxSnapshot(scope: MailboxContentScope | null): MailboxSnapshot {
  return scope && { versions: scope.versions, issuedAt: scope.issuedAt };
}

export function verifyMailboxSnapshot(before: MailboxSnapshot, current: MailboxContentScope | null) {
  if (!before) return;
  if (!current) throw mailboxChanged();
  for (const [id, version] of before.versions) {
    if (current.versions.get(id) !== version) throw mailboxChanged();
  }
}

// Avatar hydration happens outside the transaction. Do not return a stale
// page after losing a mailbox, even if it was handed back while we waited.
export async function verifyAfterHydration(
  prisma: PrismaService, tenant: OutreachTenant,
  config: Pick<AppConfig, 'OUTREACH_MAILBOX_OWNERSHIP_ENABLED'> | undefined, before: MailboxSnapshot,
) {
  if (!before) return;
  await prisma.withWorkspace(tenant.workspaceId, async tx => {
    verifyMailboxSnapshot(before, await mailboxReadScope(tx, tenant, config, before.issuedAt));
  });
}

export const liveSent = {
  anchor: { erasedAt: null, erasureHoldAt: null },
} satisfies Prisma.OutreachSentRecordWhereInput;

export function visibleSent(scope?: Prisma.OutreachSentRecordWhereInput) {
  return {
    ...liveSent,
    AND: [
      { anchor: { OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] } },
      ...(scope ? [scope] : []),
    ],
  } satisfies Prisma.OutreachSentRecordWhereInput;
}

export function threadHistory(scope?: Prisma.OutreachSentRecordWhereInput) {
  return {
    where: visibleSent(scope),
    orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
    take: 20,
    select: { id: true, kind: true, sentAt: true, anchorId: true },
  } satisfies Prisma.FollowupThread$sentRecordsArgs;
}

export function threadLabelFields(scope: MailboxContentScope | null) {
  return {
    customerLabel: true,
    ...(scope && { encryptedMeta: true, inheritedFromThreadId: true, assignedVia: true }),
  } satisfies Prisma.FollowupThreadAttributionSelect;
}

type Attribution = Pick<FollowupThreadAttribution, 'customerLabel'> &
  Partial<Pick<FollowupThreadAttribution, 'encryptedMeta' | 'inheritedFromThreadId' | 'assignedVia'>>;

// Older links could use the sending account or subject as the customer label.
// Check each referenced mailbox independently, even for a readable shared thread.
export async function readableThreadReferences(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  scope: MailboxContentScope | null,
  links: FollowupMailLinksService | undefined,
  attributions: readonly (Attribution | null)[],
  audits: readonly { detail: unknown }[] = [],
) {
  if (!scope) return null;
  const threadIds = new Set<string>();
  const sendIds = new Set<string>();
  const decoded = new Map<string, Record<string, unknown> | null>();
  function meta(attr: Attribution | null) {
    const key = attr?.encryptedMeta;
    if (!key) return null;
    if (!decoded.has(key)) decoded.set(key, links?.decryptThreadMeta(workspaceId, key) ?? null);
    return decoded.get(key) ?? null;
  }
  function collect(target: Set<string>, raw: unknown) {
    const id = followupUuid(raw);
    if (id) target.add(id);
  }
  for (const attr of attributions) {
    const data = meta(attr);
    collect(threadIds, attr?.inheritedFromThreadId);
    collect(threadIds, data?.headerRefThreadId);
    collect(sendIds, data?.linkedSendId);
    if (Array.isArray(data?.candidateSendIds)) {
      for (const id of data.candidateSendIds) collect(sendIds, id);
    }
  }
  for (const audit of audits) {
    const detail = followupRecord(audit.detail);
    collect(threadIds, detail?.inheritedFromThreadId);
    for (const target of [followupRecord(detail?.previousTarget), followupRecord(detail?.nextTarget)]) {
      collect(sendIds, target?.linkedSendId);
    }
  }
  const threads = threadIds.size ? await tx.followupThread.findMany({
    where: { workspaceId, id: { in: [...threadIds] }, AND: [scope.thread], messages: { some: scope.message } },
    select: { id: true, attribution: { select: threadLabelFields(scope) } },
  }) : [];
  const sources = new Map(threads.map(t => [t.id, t.attribution]));
  for (const source of sources.values()) collect(sendIds, meta(source)?.linkedSendId);
  const sends = sendIds.size ? await tx.outreachSend.findMany({
    where: { workspaceId, id: { in: [...sendIds] }, AND: [scope.send] },
    select: { id: true },
  }) : [];
  const readableSends = new Set(sends.map(s => s.id));
  const canReadSend = (id: unknown) => readableSends.has(followupUuid(id) ?? '');
  const canReadThread = (id: unknown) => sources.has(followupUuid(id) ?? '');
  function directLabel(attr: Attribution) {
    const data = meta(attr);
    if (attr.encryptedMeta && !data) return false;
    return data?.linkedSendId == null || canReadSend(data.linkedSendId);
  }
  function inheritedLabel(id: unknown, label: unknown) {
    const source = sources.get(followupUuid(id) ?? '');
    return !!source && source.assignedVia === 'sales_manual' && source.customerLabel === label && directLabel(source);
  }
  function canReadLabel(attr: Attribution | null) {
    if (!attr) return true;
    if (attr.assignedVia === 'inherited_sender' || attr.inheritedFromThreadId) {
      return inheritedLabel(attr.inheritedFromThreadId, attr.customerLabel);
    }
    return directLabel(attr);
  }
  return { meta, canReadSend, canReadThread, canReadLabel, inheritedLabel };
}

// An external message can be the only parent in the customer's next reply.
// Reuse the original, still-live local anchor. Never synthesize a campaign send.
export async function externalParent(
  tx: Prisma.TransactionClient, workspaceId: string, source: FollowupImapSource, email: ParsedEmail,
  crypto: PiiCryptoService,
) {
  const from = headerValues(email.headers, 'from');
  const sender = from.length === 1 ? mailbox(from[0]!) : null;
  if (!source.mailboxId || !sender || !email.inReplyTo || headerValues(email.headers, 'in-reply-to').length !== 1) return;
  const ids = computeAllPiiBlindIndexes(crypto.requireKeyring(), workspaceId, 'outbound:' + email.inReplyTo, 'followup.message_id');
  const records = await tx.outreachSentRecord.findMany({
    where: { ...visibleSent(), workspaceId, mailboxId: source.mailboxId, messageKey: { in: ids },
      recipientKey: { in: reviewAddressKeys(crypto, workspaceId, sender) } },
    select: {
      threadId: true, sourceSendId: true,
      anchor: { select: { id: true, threadId: true, mailboxId: true, direction: true, messageKey: true, arrivedAt: true,
        subjects: { where: { workspaceId, subjectKind: 'address', role: 'sender' }, select: { subjectId: true } },
        thread: { select: { id: true, claimState: true, engagementId: true, touchId: true, mailboxId: true, mailboxScope: true,
          attribution: { select: { senderAddressKey: true, originKind: true, isSharedSender: true } } } },
      } },
    }, take: 2,
  });
  const row = records[0];
  if (records.length !== 1 || !row || row.anchor.mailboxId !== source.mailboxId || row.threadId !== row.anchor.threadId) return;
  if (row.sourceSendId && (row.anchor.thread?.claimState === 'linked' || row.anchor.thread?.claimState === 'legacy_matched')) {
    const send = await tx.outreachSend.findFirst({
      where: { workspaceId, id: row.sourceSendId, mailboxAddress: { equals: source.accountAddress, mode: 'insensitive' },
        followupMessage: { threadId: row.threadId, mailboxId: source.mailboxId, erasedAt: null, erasureHoldAt: null },
        OR: [{ deliveryState: 'ACCEPTED' }, { status: 'SENT', deliveryState: null }] },
      select: { id: true, batchId: true, draftId: true, messageId: true, mailboxAddress: true, recipientEmail: true },
    });
    if (send) return { send };
  }
  if (row.anchor.direction === 'inbound' && row.anchor.thread?.claimState === 'pending') return { inbound: row.anchor };
}
