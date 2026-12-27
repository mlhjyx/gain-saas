import type { Prisma } from '@prisma/client';
import type { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import type { OutreachImapMessage } from './outreach-imap.poller.js';
import { headerValues, parseEmail } from './outreach-email-ingest.js';
import { mailbox } from './manual-reply-headers.js';
import { reviewAddressKey } from './outreach-recipient-review.store.js';
import { applySentFollowup } from './sent-followup.js';

interface SentInput {
  workspaceId: string; mailboxId: string; address: string; scope: string;
  folder: string; uidValidity: bigint; message: OutreachImapMessage;
  crypto: PiiCryptoService; mailLinks: FollowupMailLinksService;
}

function readSentHeaders({ message, address }: SentInput) {
  if (message.truncated || !message.raw.length) return;
  const email = parseEmail(message.raw);
  const fields = (name: string) => headerValues(email.headers, name);
  const one = (name: string) => fields(name)[0]?.trim() ?? '';
  if (email.truncated || ['from','sender','to','message-id','date','in-reply-to','references','auto-submitted']
    .some(name => fields(name).length > 1)) return;
  const from = mailbox(one('from'));
  const to = mailbox(one('to'));
  if (!to || !from || from === to || from !== address.trim().toLowerCase()
    || (fields('sender').length && mailbox(one('sender')) !== from)
    || ['cc','bcc','list-id','precedence','x-autoreply','resent-from','resent-to'].some(name => fields(name).length)
    || !['','no'].includes(one('auto-submitted').toLowerCase())) return;
  const validId = (s: string) => /^<[^<>\s@]+@[^<>\s@]+>$/.test(s) && s.length <= 258;
  if (!email.messageId || !validId(one('message-id')) ||
      (fields('in-reply-to').length && !validId(one('in-reply-to'))) ||
      (fields('references').length && !one('references').split(/\s+/).every(validId))) return;
  const sentAt = new Date(one('date'));
  if (!Number.isFinite(+sentAt) || +sentAt > Date.now() + 300_000) return;
  return { sentAt, to, id: email.messageId, parent: email.inReplyTo ?? email.references.at(-1), direct: !!email.inReplyTo };
}

type Tx = Prisma.TransactionClient;

/** The caller holds the workspace stop lock and a verified mailbox lease in this transaction. */
export async function importSentMessage(tx: Tx, input: SentInput): Promise<'imported'|'duplicate'|'skipped'> {
  const { workspaceId, mailboxId, message, crypto, mailLinks, scope, folder, uidValidity } = input;
  if (!['threads','contacts'].includes(scope) || message.folder !== folder || message.uidValidity !== uidValidity) return 'skipped';
  const header = readSentHeaders(input);
  if (!header) return 'skipped';
  const { to, sentAt, id, parent, direct } = header;
  const keys = (value: string) => computeAllPiiBlindIndexes(crypto.requireKeyring(), workspaceId, value, 'followup.message_id');
  const messageKeys = keys('outbound:' + id);
  const messageKey = crypto.blindIndex(workspaceId, 'outbound:' + id, 'followup.message_id')!;
  const locator = mailLinks.keys(workspaceId, id, message.raw, [], null, {
    mailboxId, accountAddress: input.address, folder, uidValidity, uid: message.uid,
  });
  const base = { workspaceId, mailboxId };
  if (await tx.outreachSentRecord.findFirst({ where: { ...base, OR: [
    { messageKey: { in: messageKeys } },
    { folderKey: { in: locator.folderKeys }, uidValidity, uid: BigInt(message.uid) },
  ] }, select: { id: true } }) ||
    await tx.outreachSend.findFirst({ where: { workspaceId, messageId: id,
      mailboxAddress: { equals: input.address, mode: 'insensitive' } }, select: { id: true } }) ||
    await tx.followupMessage.findFirst({ where: { ...base, messageKey: { in: messageKeys } }, select: { id: true } })) {
    return 'duplicate';
  }
  if (!parent && scope !== 'contacts') return 'skipped';
  const addresses = mailLinks.addressKeys(workspaceId, to);
  const participant = (role: string) => ({ subjects: { some: { workspaceId, role, subjectKind: 'address', subjectId: { in: addresses } } } });
  const inboundKeys = parent ? keys('inbound:' + parent) : [];
  const live = { ...base, mailboxScope: locator.mailboxScope, erasedAt: null, erasureHoldAt: null,
    OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] };
  // Never fall back to a same-address guess if a supplied parent cannot be verified.
  const anchors = await tx.followupMessage.findMany({
    where: { ...live, threadId: { not: null }, AND: [
      { OR: [
        { direction: 'inbound', ...participant('sender') },
        { direction: 'outbound', ...participant('recipient') },
      ] },
      ...(parent ? [{ messageKey: { in: [...inboundKeys, ...keys('outbound:' + parent)] } }] : []),
    ] },
    select: { id: true, threadId: true, messageKey: true, direction: true, replyId: true, sendId: true, arrivedAt: true,
      reply: { select: { kind: true, receivedAt: true } },
      thread: { select: { claimState: true, attribution: { select: { isSharedSender: true, targetKind: true } } } } },
    orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }], take: 51,
  });
  const anchor = anchors[0];
  if (!anchor?.threadId || anchors.length > 50 || (parent && anchors.length !== 1)
      || anchors.some(a => a.threadId !== anchor.threadId)) return 'skipped';
  if (!parent && (!anchor.thread || !['linked', 'legacy_matched'].includes(anchor.thread.claimState) || !anchors.some(a => !!a.sendId)
      || anchor.thread.attribution?.isSharedSender)) return 'skipped';
  if (anchor.thread?.claimState === 'pending' &&
      (!anchor.thread.attribution || anchor.thread.attribution.targetKind === 'unassigned')) return 'skipped';
  // Recheck the erasure boundary under a row lock. Never recreate links on a tombstone.
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM followup_message WHERE workspace_id=${workspaceId}::uuid AND mailbox_id=${mailboxId}::uuid
      AND id=${anchor.id}::uuid AND thread_id=${anchor.threadId}::uuid AND erased_at IS NULL AND erasure_hold_at IS NULL
      AND (retention_until IS NULL OR retention_until>clock_timestamp()) FOR SHARE`;
  if (!locked.length) return 'skipped';
  const isReply = direct && anchor.direction === 'inbound' && inboundKeys.includes(anchor.messageKey)
    && (!anchor.reply || anchor.reply.kind === 'REPLY');
  const replyId = isReply ? anchor.replyId : null;
  const source = anchor.sendId ? [] : await tx.followupMessage.findMany({
    where: { ...live, threadId: anchor.threadId, direction: 'outbound', sendId: { not: null }, ...participant('recipient'),
      send: { batch: { manualReplyId: null } } }, take: 2, select: { sendId: true },
  });
  const sourceSendId = anchor.sendId ?? (source.length === 1 ? source[0]!.sendId : null);
  const link = { ...base, threadId: anchor.threadId, sourceSendId, sentAt };
  const created = await tx.outreachSentRecord.createMany({ skipDuplicates: true, data: [{
    ...link, anchorId: anchor.id, replyId, messageKey, kind: isReply ? 'reply' : 'outbound',
    recipientKey: reviewAddressKey(crypto, workspaceId, to), folderKey: locator.folderKey!,
    uidValidity, uid: BigInt(message.uid),
  }] });
  if (!created.count) return 'duplicate';
  if (replyId) await applySentFollowup(tx, { ...link, replyId }, crypto);
  return 'imported';
}
