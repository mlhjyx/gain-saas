import type { Source, Envelope } from '../outreach/manual-reply.types.js';
import { formalManualReplyLink, manualReplyLink } from './manual-reply-link.js';
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { normalizeMessageId } from '../outreach/outreach-email-ingest.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';

import { PENDING_CONTENT_PURPOSE, THREAD_META_PURPOSE } from './followup-pii.constants.js';
export { PENDING_CONTENT_PURPOSE, THREAD_META_PURPOSE };
const MESSAGE_PURPOSE = 'followup.message_id';
const ADDRESS_PURPOSE = 'followup.participant_email';
const PENDING_RETENTION_MS = 90 * 24 * 60 * 60_000;

export interface FollowupImapSource {
  mailboxId: string | null;
  accountAddress: string;
  folder: string;
  uidValidity: bigint;
  uid: number;
  truncated?: boolean;
  fullSize?: number;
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
  inboundInReplyToKey: string | null;
  inboundReferenceKeys: string[];
  folderKey: string | null;
  folderKeys: string[];
  uidValidity: bigint | null;
  uid: bigint | null;
}

export interface InboundReferenceMatch {
  id: string;
  threadId: string | null;
  messageKey: string;
  arrivedAt: Date;
  thread: {
    id: string;
    claimState: string;
    engagementId: string | null;
    touchId: string | null;
    mailboxId: string | null;
    mailboxScope: string;
    attribution: {
      senderAddressKey: string | null;
      originKind: string;
      isSharedSender: boolean;
    } | null;
  } | null;
  subjects: Array<{ subjectId: string }>;
}

export type RecordInboundMatchedThread =
  | Prisma.FollowupThreadGetPayload<{ include: typeof threadContext }>
  | { id: string; touch?: null };

export const threadContext = {
  touch: { include: { delivery: { include: { engagement: { select: { buyerCompanyId: true, productLineId: true } } } } } },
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

  primaryAddressKey(workspaceId: string, email: string): string {
    return this.key(workspaceId, email.trim().toLowerCase(), ADDRESS_PURPOSE);
  }

  encryptThreadMeta(workspaceId: string, meta: Record<string, unknown>): string {
    return this.crypto.encryptSecret(workspaceId, JSON.stringify(meta), THREAD_META_PURPOSE).ciphertext;
  }

  decryptThreadMeta(workspaceId: string, ciphertext: string | null | undefined): Record<string, unknown> | null {
    if (!ciphertext) return null;
    try {
      const parsed = JSON.parse(this.crypto.decryptSecret(workspaceId, ciphertext, THREAD_META_PURPOSE));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  decryptPendingContent(workspaceId: string, ciphertext: string | null | undefined): Record<string, unknown> | null {
    if (!ciphertext) return null;
    try {
      const parsed = JSON.parse(this.crypto.decryptSecret(workspaceId, ciphertext, PENDING_CONTENT_PURPOSE));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  keys(workspaceId: string, messageId: string | null, raw: string | Buffer, candidates: string[], inReplyTo: string | null,
    source?: FollowupImapSource): InboundKeys {
    const keyring = this.crypto.requireKeyring();
    const mailboxId = source?.mailboxId ?? null;
    const mailboxScope = mailboxId ? `mailbox:${mailboxId}` : source ? 'legacy' : 'manual';
    const identity = `inbound:${messageId ?? `raw:${createHash('sha256').update(raw).digest('hex')}`}`;
    const folder = source?.folder;
    if (source && (!folder || !Number.isInteger(source.uid) || source.uid < 1 || source.uid > 4294967295 ||
        typeof source.uidValidity !== 'bigint' || source.uidValidity < 1n || source.uidValidity > 9_223_372_036_854_775_807n)) {
      throw new Error('FOLLOWUP_IMAP_DELIVERY_KEY_INVALID');
    }
    const folderName = folder?.toLowerCase() === 'inbox' ? 'INBOX' : folder;
    return {
      mailboxId, mailboxScope,
      messageKey: this.key(workspaceId, identity, MESSAGE_PURPOSE),
      messageKeys: computeAllPiiBlindIndexes(keyring, workspaceId, identity, MESSAGE_PURPOSE),
      inReplyToKey: inReplyTo ? this.key(workspaceId, `outbound:${inReplyTo}`, MESSAGE_PURPOSE) : null,
      referenceKeys: candidates.slice(0, 40).map(ref => this.key(workspaceId, `outbound:${ref}`, MESSAGE_PURPOSE)),
      inboundInReplyToKey: inReplyTo ? this.key(workspaceId, `inbound:${inReplyTo}`, MESSAGE_PURPOSE) : null,
      inboundReferenceKeys: candidates.slice(0, 40).map(ref => this.key(workspaceId, `inbound:${ref}`, MESSAGE_PURPOSE)),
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
      select: { id: true, replyId: true },
    });
  }

  async findErasedInbound(tx: Prisma.TransactionClient, workspaceId: string, keys: InboundKeys) {
    // A manual paste or shared-box retry cannot reconstruct the erased BYO mailbox ID.
    // Independent BYO mailboxes retain separate histories for reused Message-IDs.
    return tx.followupMessage.findFirst({
      where: {
        workspaceId, direction: 'inbound', erasedAt: { not: null }, messageKey: { in: keys.messageKeys },
        ...(keys.mailboxId ? { mailboxScope: { in: [keys.mailboxScope, 'manual', 'legacy'] } } : {}),
      },
      orderBy: [{ arrivedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, replyId: true },
    });
  }

  /** Locate non-erased inbound messages referenced by In-Reply-To / References within this isolated mailbox scope.
   * Shared legacy mailboxes (`mailboxScope === 'legacy'`) never auto-link across messages. */
  async findInboundReferenceMatches(
    tx: Prisma.TransactionClient, workspaceId: string, keys: InboundKeys, references: string[],
  ): Promise<InboundReferenceMatch[]> {
    if (keys.mailboxScope === 'legacy' || !references.length) return [];
    const keyring = this.crypto.requireKeyring();
    const ids = references.slice(0, 41).flatMap(ref =>
      computeAllPiiBlindIndexes(keyring, workspaceId, `inbound:${ref}`, MESSAGE_PURPOSE),
    );
    if (!ids.length) return [];
    return tx.followupMessage.findMany({
      where: {
        workspaceId,
        mailboxScope: keys.mailboxScope,
        direction: 'inbound',
        erasedAt: null,
        messageKey: { in: ids },
      },
      select: {
        id: true,
        threadId: true,
        messageKey: true,
        arrivedAt: true,
        thread: {
          select: {
            id: true,
            claimState: true,
            engagementId: true,
            touchId: true,
            mailboxId: true,
            mailboxScope: true,
            attribution: { select: { senderAddressKey: true, originKind: true, isSharedSender: true } },
          },
        },
        subjects: {
          where: { workspaceId, subjectKind: 'address', role: 'sender' },
          select: { subjectId: true },
        },
      },
      take: 25,
    });
  }

  /** An explicit inbound reference beats an unrelated send with a matching subject.
   * Existence alone cannot authorize a link. The pending thread is checked separately. */
  async referencesInbound(
    tx: Prisma.TransactionClient, workspaceId: string, keys: InboundKeys, references: string[],
  ): Promise<boolean> {
    if (!keys.mailboxId || !references.length) return false;
    const matches = await this.findInboundReferenceMatches(tx, workspaceId, keys, references);
    return matches.length > 0;
  }

  async hasErasedReference(tx: Prisma.TransactionClient, workspaceId: string, candidates: string[]) {
    if (!candidates.length) return false;
    const keyring = this.crypto.requireKeyring();
    const referenceKeys = candidates.slice(0, 40).flatMap(ref =>
      computeAllPiiBlindIndexes(keyring, workspaceId, `outbound:${ref}`, MESSAGE_PURPOSE),
    );
    return Boolean(await tx.followupMessage.findFirst({
      where: { workspaceId, direction: 'outbound', erasedAt: { not: null }, messageKey: { in: referenceKeys } },
      select: { id: true },
    }));
  }

  async recordErasedInbound(tx: Prisma.TransactionClient, workspaceId: string, keys: InboundKeys) {
    const { mailboxId, mailboxScope, messageKey, folderKey, uidValidity, uid } = keys;
    return tx.followupMessage.create({
      data: { workspaceId, direction: 'inbound', mailboxId, mailboxScope,
        messageKey, folderKey, uidValidity, uid, erasedAt: new Date() },
      select: { id: true, replyId: true },
    });
  }

  readAddressBeforeErasure(workspaceId: string, stored: string | null, purpose: string): string | null {
    if (!stored) return null;
    try {
      const email = this.crypto.decryptField(workspaceId, stored, purpose).trim().toLowerCase();
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) && email.length <= 320 ? email : null;
    } catch {
      // A missing historical key must not block deleting the source records.
      return null;
    }
  }

  addressKeysBeforeErasure(workspaceId: string, email: string): string[] {
    return this.crypto.enabled ? this.addressKeys(workspaceId, email) : [];
  }

  async retainLegacyErasureKeys(
    tx: Prisma.TransactionClient, workspaceId: string, now: Date,
    outbound: (string | null)[], inbound: (string | null)[],
  ) {
    if (!this.crypto.enabled) return;
    const rows = [
      ...outbound.flatMap(raw => {
        const id = normalizeMessageId(raw);
        return id ? [{ direction: 'outbound', messageKey: this.key(workspaceId, `outbound:${id}`, MESSAGE_PURPOSE) }] : [];
      }),
      ...inbound.flatMap(raw => {
        // Older paste/IMAP ingestion used the SHA-256 of the raw message when no header existed.
        const id = raw && /^[a-f0-9]{64}$/.test(raw) ? `raw:${raw}` : normalizeMessageId(raw);
        return id ? [{ direction: 'inbound', messageKey: this.key(workspaceId, `inbound:${id}`, MESSAGE_PURPOSE) }] : [];
      }),
    ];
    if (rows.length) await tx.followupMessage.createMany({
      data: rows.map(row => ({ ...row, workspaceId, mailboxScope: 'legacy', erasedAt: now })),
      skipDuplicates: true,
    });
  }

  async bindManualReply(
    tx: Prisma.TransactionClient, source: Omit<Source, 'text'>, envelope: Envelope,
  ): Promise<string> {
    const link = await manualReplyLink(tx, this.crypto, source, envelope);
    if ('existing' in link) return link.existing!;
    const message = await tx.followupMessage.create({ data: link.data, select: { id: true } });
    await this.writeSubjects(tx, envelope.workspaceId, message.id, [{ email: envelope.to, role: 'recipient' }], []);
    return message.id;
  }

  async bindFormalManualReply(
    tx: Prisma.TransactionClient, source: Omit<Source, 'text'>, envelope: Envelope,
  ): Promise<string> {
    const link = await formalManualReplyLink(tx, this.crypto, source, envelope);
    if ('existing' in link) return link.existing!;
    const thread = await tx.followupThread.findFirst({
      where: { workspaceId: envelope.workspaceId, id: envelope.threadId },
      include: threadContext,
    });
    const context = thread?.touch
      ? generatedIds(thread.touch)
      : [
          { subjectKind: 'contact', subjectId: source.contactRef, role: 'context' },
          ...(source.contactPointId ? [{ subjectKind: 'contact_point', subjectId: source.contactPointId, role: 'context' }] : []),
        ];
    const message = await tx.followupMessage.create({ data: link.data, select: { id: true } });
    await this.writeSubjects(tx, envelope.workspaceId, message.id, [{ email: envelope.to, role: 'recipient' }], context);
    return message.id;
  }

  async recordOutbound(
    tx: Prisma.TransactionClient, workspaceId: string, touchId: string, sendId: string,
    messageId: string, recipientEmail: string, mailboxId: string | null,
  ) {
    const touch = await tx.followupTouch.findFirstOrThrow({
      where: { id: touchId, workspaceId },
      include: { delivery: { include: { engagement: { select: { buyerCompanyId: true, productLineId: true } } } } },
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
    matched: RecordInboundMatchedThread | null,
    replyId: string | null, pendingExcerpt: string | null,
    legacyContext: Array<{ subjectKind: string; subjectId: string; role: string }> = [],
  ): Promise<{ messageId: string; threadId: string }> {
    const { messageKeys, folderKeys, inboundInReplyToKey, inboundReferenceKeys, ...identity } = keys;
    const isPureInbound = replyId === null;
    const thread = matched ?? await tx.followupThread.create({
      data: {
        workspaceId, mailboxId: keys.mailboxId, mailboxScope: keys.mailboxScope,
        claimState: replyId ? 'legacy_matched' : 'pending',
      },
      select: { id: true },
    });
    const now = new Date();
    const message = await tx.followupMessage.create({
      data: {
        ...identity,
        ...(isPureInbound ? { inReplyToKey: inboundInReplyToKey, referenceKeys: inboundReferenceKeys } : {}),
        workspaceId,
        threadId: thread.id,
        direction: 'inbound',
        replyId,
        encryptedPendingContent: pendingExcerpt === null
          ? null
          : this.crypto.encryptSecret(workspaceId, pendingExcerpt, PENDING_CONTENT_PURPOSE).ciphertext,
        retentionUntil: pendingExcerpt === null ? null : new Date(now.getTime() + PENDING_RETENTION_MS),
      },
      select: { id: true },
    });
    await this.writeSubjects(
      tx,
      workspaceId,
      message.id,
      participants,
      matched?.touch ? generatedIds(matched.touch) : legacyContext,
    );
    return { messageId: message.id, threadId: thread.id };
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
