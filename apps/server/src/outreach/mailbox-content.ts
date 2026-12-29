import { Prisma, type OutreachMailbox } from '@prisma/client';
import type { AppConfig } from '../config/configuration.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { requireBoundMailbox, type MailboxBinding } from './mailbox-binding.js';
import {
  mailboxDenied,
  mailboxOwnershipEnabled,
  mailboxUseScope,
  ownerContinuous,
  requireMailboxActor,
  requireMailboxRuntime,
  verifyMailboxDeadline,
} from './mailbox-ownership.js';

type Tx = Prisma.TransactionClient;
export type MailboxReader = OutreachTenant | { binding: MailboxBinding };
export type MailboxContentScope = {
  readonly workspaceId: string;
  readonly readerUserId: string;
  ids: string[];
  versions: Map<string, number>;
  addressesById: Map<string, string>;
  issuedAt: Date;
  reply: Prisma.OutreachReplyWhereInput;
  message: Prisma.FollowupMessageWhereInput;
  thread: Prisma.FollowupThreadWhereInput;
  sent: Prisma.OutreachSentRecordWhereInput;
  review: Prisma.OutreachRecipientReviewWhereInput;
  send: Prisma.OutreachSendWhereInput;
};

/** Keep the stored audit immutable. A visible draft may have originally
 * been created with a different sender from the final confirmed mailbox. */
export function visibleSenderEvent<T extends { type: string; detail: Prisma.JsonValue | null }>(
  event: T,
  mailboxId: string | null,
  sender: string | null,
): T {
  const detail = event.detail;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return event;
  const publicDetail = { ...detail };
  const matches = (value: unknown, expected: string | null | undefined) =>
    !!expected && typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
  // An earlier mailbox can share a domain with the confirmed one. A
  // conflicting ID or address rules out the entire historical sender.
  const sameSender =
    !!sender &&
    !!mailboxId &&
    (detail.mailboxId == null || matches(detail.mailboxId, mailboxId)) &&
    (detail.mailboxAddress == null || matches(detail.mailboxAddress, sender));
  const domain = sameSender ? sender.split('@')[1]?.toLowerCase() : undefined;
  if (!sameSender || !matches(detail.mailboxId, mailboxId)) delete publicDetail.mailboxId;
  if (!sameSender || !matches(detail.mailboxAddress, sender)) delete publicDetail.mailboxAddress;
  if (!matches(detail.mailboxDomain, domain)) delete publicDetail.mailboxDomain;
  if (!domain || typeof detail.messageId !== 'string' || !detail.messageId.toLowerCase().endsWith('@' + domain))
    delete publicDetail.messageId;
  // A historical diagnostic can quote a different sender, even when the
  // reader is allowed to use the order's current mailbox.
  if (event.type === 'BATCH_REJECTED') delete publicDetail.message;
  if (event.type === 'SEND_HARD_REJECTED') delete publicDetail.response;
  return { ...event, detail: publicDetail };
}

/** This only limits mailbox content. The calling service still applies its
 * original session, workflow, workspace, object, retention and role checks. */
export async function requireMailboxRead(
  tx: Tx,
  workspaceId: string,
  mailboxId: string,
  reader: MailboxReader | undefined,
  expectedVersion?: number,
  lockForWrite = false,
  issuedAt = new Date(),
): Promise<OutreachMailbox> {
  if (!reader) throw mailboxDenied();
  if ('binding' in reader) {
    const { binding } = reader;
    if (
      !binding ||
      binding.mailboxId !== mailboxId ||
      (expectedVersion !== undefined && binding.mailboxOwnershipVersion !== expectedVersion)
    )
      throw mailboxDenied();
    return requireBoundMailbox(tx, workspaceId, binding, lockForWrite);
  }
  if (reader.workspaceId !== workspaceId || reader.identityOnly) throw mailboxDenied();
  const { member, deadline } = await requireMailboxActor(tx, reader, issuedAt);
  const box = await requireMailboxRuntime(tx, workspaceId, mailboxId, expectedVersion, lockForWrite, member);
  verifyMailboxDeadline(deadline);
  return box;
}

/** Filter before cursor, count and hydration. A missing mailbox ID with a
 * retained mailbox scope is never the same as a manually entered record. */
export async function mailboxReadScope(
  tx: Tx,
  actor: OutreachTenant,
  config?: Pick<AppConfig, 'OUTREACH_MAILBOX_OWNERSHIP_ENABLED'>,
  issuedAt = new Date(),
): Promise<MailboxContentScope | null> {
  if (!mailboxOwnershipEnabled(config)) return null;
  if (actor.identityOnly) throw mailboxDenied();
  const { workspaceId } = actor;
  const { member, deadline } = await requireMailboxActor(tx, actor, issuedAt);
  const possible = await tx.outreachMailbox.findMany({
    where: { workspaceId, ...mailboxUseScope(member) },
    select: {
      id: true,
      workspaceId: true,
      kind: true,
      membershipId: true,
      ownerUserId: true,
      ownershipSince: true,
      ownershipVersion: true,
    },
    orderBy: { id: 'asc' },
  });
  const visible = [];
  for (const box of possible) if (await ownerContinuous(tx, box)) visible.push(box);
  // The calling operation may use raw SQL or several consecutive reads.
  // Keep the exact set stable without fetching any credentials.
  const locked = visible.length
    ? await tx.$queryRaw<
        { id: string; address: string; version: number }[]
      >`SELECT id,lower(address) AS address,ownership_version AS version FROM public.outreach_mailbox
    WHERE workspace_id=${workspaceId}::uuid AND state='ACTIVE' AND NOT management_paused
    AND (id,ownership_version) IN (${Prisma.join(visible.map((b) => Prisma.sql`(${b.id}::uuid,${b.ownershipVersion}::int)`))})
    ORDER BY id FOR SHARE`
    : [];
  verifyMailboxDeadline(deadline);
  const ids = locked.map((row) => row.id);
  const scoped = { mailboxId: { in: ids } };
  const sources = [scoped, { mailboxId: null, mailboxScope: 'manual' }];
  const message: Prisma.FollowupMessageWhereInput = {
    workspaceId,
    erasedAt: null,
    erasureHoldAt: null,
    AND: [{ OR: sources }, { OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] }],
  };
  const thread: Prisma.FollowupThreadWhereInput = { workspaceId, OR: sources };
  // A mailbox-scoped reply needs a real inbound link. Its visible source
  // address must belong to a visible mailbox too, including for manual imports.
  const addresses = locked.map((row) => row.address);
  // A manually imported reply may also have a refusal review tied to a
  // specific original send. Check that provenance from either read path.
  // A retained legacy sender may have no outbound archive.
  const reviewedSend: Prisma.OutreachSendWhereInput = {
    workspaceId,
    mailboxAddress: { in: addresses, mode: 'insensitive' },
    batch: { is: { workspaceId, OR: [scoped, { mailboxId: null }] } },
    OR: [{ followupMessage: { is: null } }, { followupMessage: { is: { ...message, ...scoped } } }],
  };
  const reply: Prisma.OutreachReplyWhereInput = {
    workspaceId,
    recipientReviews: { every: { workspaceId, send: { is: reviewedSend } } },
    OR: [
      {
        followupMessage: { is: message },
        OR: [{ sourceMailbox: null }, { sourceMailbox: { in: addresses, mode: 'insensitive' } }],
      },
      { sourceMailbox: null, followupMessage: { is: null } },
    ],
  };
  const send: Prisma.OutreachSendWhereInput = {
    workspaceId,
    followupMessage: { is: { ...message, ...scoped } },
    mailboxAddress: { in: addresses, mode: 'insensitive' },
  };
  const sent: Prisma.OutreachSentRecordWhereInput = {
    workspaceId,
    ...scoped,
    anchor: { is: message },
    thread: { is: thread },
    AND: [
      { OR: [{ replyId: null }, { reply: { is: reply } }] },
      { OR: [{ sourceSendId: null }, { sourceSend: { is: send } }] },
    ],
  };
  const review: Prisma.OutreachRecipientReviewWhereInput = {
    workspaceId,
    reply: { is: reply },
    OR: [
      { ...scoped, inboundMessage: { is: message } },
      { mailboxId: null, inboundMessage: { is: { ...message, mailboxScope: 'manual' } } },
      {
        mailboxId: null,
        inboundMessageId: null,
        reply: { is: { sourceMailbox: null, followupMessage: { is: null } } },
      },
    ],
  };
  return {
    workspaceId,
    readerUserId: actor.userId,
    ids,
    issuedAt,
    versions: new Map(locked.map((b) => [b.id, b.version])),
    addressesById: new Map(locked.map((b) => [b.id, b.address])),
    reply,
    message,
    thread,
    sent,
    review,
    send,
  };
}
