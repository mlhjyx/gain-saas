import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';

const MESSAGE_PURPOSE = 'followup.message_id';
const ADDRESS_PURPOSE = 'followup.participant_email';
const CONTENT_PURPOSE = 'followup.pending_excerpt';
const PENDING_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const PENDING_FOLLOWUP_ERASURE = 'PENDING_FOLLOWUP_ERASURE';

export interface FollowupImapSource {
  mailboxId: string | null;
  accountAddress: string;
  folder: string;
  uidValidity: bigint;
  uid: number;
}

export interface MessageParticipant {
  email: string;
  role: 'sender' | 'recipient' | 'cc' | 'referral';
}

export interface MailboxScope {
  mailboxId: string | null;
  mailboxScope: string;
}

export interface InboundKeys extends MailboxScope {
  messageKey: string;
  messageKeys: string[];
  inReplyToKey: string | null;
  referenceKeys: string[];
  folderKey: string | null;
  folderKeys: string[];
  uidValidity: bigint | null;
  uid: bigint | null;
}

export const threadContext = {
  touch: { include: { delivery: { include: { engagement: { select: { buyerCompanyId: true } } } } } },
} satisfies Prisma.FollowupThreadInclude;

function generatedIds(
  touch: { contactId: string | null; contactPointId: string | null; delivery: { engagement: { buyerCompanyId: string } } },
) {
  const company = { subjectKind: 'buyer_company', subjectId: touch.delivery.engagement.buyerCompanyId, role: 'context' };
  const contact = touch.contactId ? [{ subjectKind: 'contact', subjectId: touch.contactId, role: 'context' }] : [];
  const point = touch.contactPointId ? [{ subjectKind: 'contact_point', subjectId: touch.contactPointId, role: 'context' }] : [];
  return [company, ...contact, ...point];
}

@Injectable()
export class FollowupMailLinksService {
  constructor(private readonly crypto: PiiCryptoService) {}

  private key(workspaceId: string, value: string, purpose: string): string {
    this.crypto.requireKeyring();
    return this.crypto.blindIndex(workspaceId, value, purpose)!;
  }

  addressKeys(workspaceId: string, email: string) {
    return computeAllPiiBlindIndexes(this.crypto.requireKeyring(), workspaceId, email.trim().toLowerCase(), ADDRESS_PURPOSE);
  }

  keys(workspaceId: string, messageId: string | null, raw: string, candidates: string[], inReplyTo: string | null,
    source?: FollowupImapSource): InboundKeys {
    const keyring = this.crypto.requireKeyring();
    const mailboxId = source?.mailboxId ?? null;
    const mailboxScope = mailboxId ? `mailbox:${mailboxId}` : source ? 'legacy' : 'manual';
    const identity = `inbound:${messageId ?? `raw:${createHash('sha256').update(raw).digest('hex')}`}`;
    const folder = source?.folder;
    if (source && (!folder || !Number.isInteger(source.uid) || source.uid < 1 || source.uid > 4294967295 ||
        typeof source.uidValidity !== 'bigint' || source.uidValidity < 1n || source.uidValidity > 4294967295n)) {
      throw new Error('FOLLOWUP_IMAP_DELIVERY_KEY_INVALID');
    }
    const folderName = folder?.toLowerCase() === 'inbox' ? 'INBOX' : folder;
    return {
      mailboxId, mailboxScope,
      messageKey: this.key(workspaceId, identity, MESSAGE_PURPOSE),
      messageKeys: computeAllPiiBlindIndexes(keyring, workspaceId, identity, MESSAGE_PURPOSE),
      inReplyToKey: inReplyTo ? this.key(workspaceId, `outbound:${inReplyTo}`, MESSAGE_PURPOSE) : null,
      referenceKeys: candidates.slice(0, 40).map(ref => this.key(workspaceId, `outbound:${ref}`, MESSAGE_PURPOSE)),
      folderKey: folderName ? this.key(workspaceId, folderName, 'followup.imap_folder') : null,
      folderKeys: folderName ? computeAllPiiBlindIndexes(keyring, workspaceId, folderName, 'followup.imap_folder') : [],
      uidValidity: source?.uidValidity ?? null,
      uid: source ? BigInt(source.uid) : null,
    };
  }

  async findInbound(tx: Prisma.TransactionClient, workspaceId: string, keys: InboundKeys) {
    return tx.followupMessage.findFirst({
      where: { workspaceId, mailboxScope: keys.mailboxScope, direction: 'inbound', OR: [
        { messageKey: { in: keys.messageKeys } },
        ...(keys.uid === null ? [] : [{ folderKey: { in: keys.folderKeys }, uidValidity: keys.uidValidity, uid: keys.uid }]),
      ] },
      select: { id: true },
    });
  }

  async recordOutbound(
    tx: Prisma.TransactionClient, workspaceId: string, touchId: string, sendId: string,
    messageId: string, recipientEmail: string, mailboxId: string | null,
  ) {
    const touch = await tx.followupTouch.findFirstOrThrow({
      where: { id: touchId, workspaceId },
      include: { delivery: { include: { engagement: { select: { buyerCompanyId: true } } } } },
    });
    const mailboxScope = mailboxId ? `mailbox:${mailboxId}` : 'legacy';
    const existing = await tx.followupThread.findUnique({
      where: { workspaceId_touchId_mailboxScope: { workspaceId, touchId, mailboxScope } }, select: { id: true },
    });
    const thread = existing ?? await tx.followupThread.create({
      data: { workspaceId, engagementId: touch.engagementId, touchId, mailboxId, mailboxScope, claimState: 'linked' },
      select: { id: true },
    });
    const message = await tx.followupMessage.create({
      data: {
        workspaceId, threadId: thread.id, direction: 'outbound', mailboxId, mailboxScope, sendId,
        messageKey: this.key(workspaceId, `outbound:${messageId}`, MESSAGE_PURPOSE),
      },
      select: { id: true },
    });
    await this.writeSubjects(tx, workspaceId, message.id, [{ email: recipientEmail, role: 'recipient' }], generatedIds(touch));
  }

  async recordInbound(
    tx: Prisma.TransactionClient, workspaceId: string, keys: InboundKeys, participants: MessageParticipant[],
    matched: Prisma.FollowupThreadGetPayload<{ include: typeof threadContext }> | null,
    replyId: string | null, pendingExcerpt: string | null,
    legacyContext: Array<{ subjectKind: string; subjectId: string; role: string }> = [],
  ) {
    const { messageKeys, folderKeys, ...identity } = keys;
    const thread = matched ?? await tx.followupThread.create({
      data: {
        workspaceId, mailboxId: keys.mailboxId, mailboxScope: keys.mailboxScope,
        claimState: replyId ? 'legacy_matched' : 'pending',
      },
      select: { id: true },
    });
    const now = new Date();
    const unresolved = pendingExcerpt !== null && await tx.deletionMirror.findFirst({
      where: { workspaceId, status: PENDING_FOLLOWUP_ERASURE }, select: { id: true },
    });
    const message = await tx.followupMessage.create({
      data: { ...identity, workspaceId, threadId: thread.id, direction: 'inbound', replyId,
        encryptedPendingContent: pendingExcerpt === null ? null : this.crypto.encryptSecret(workspaceId, pendingExcerpt, CONTENT_PURPOSE).ciphertext,
        retentionUntil: pendingExcerpt === null ? null : new Date(now.getTime() + PENDING_RETENTION_MS),
        erasureHoldAt: unresolved ? now : null,
      },
      select: { id: true },
    });
    await this.writeSubjects(tx, workspaceId, message.id, participants, matched?.touch ? generatedIds(matched.touch) : legacyContext);
    return message.id;
  }

  private async writeSubjects(
    tx: Prisma.TransactionClient, workspaceId: string, messageId: string, participants: MessageParticipant[],
    context: Array<{ subjectId: string; subjectKind: string; role: string }>,
  ) {
    const addresses = participants.flatMap(participant =>
      this.addressKeys(workspaceId, participant.email).map(subjectId => ({
        subjectId, subjectKind: 'address', role: participant.role,
      })),
    );
    if (context.length || addresses.length) await tx.followupMessageSubject.createMany({
      data: [...context, ...addresses].map(subject => ({ workspaceId, messageId, ...subject })),
      skipDuplicates: true,
    });
  }
}
