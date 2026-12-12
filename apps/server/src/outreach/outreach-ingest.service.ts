import { receivePurchaseMail } from '../purchases/purchase-mail.js';
import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { rejectServiceActor, recordServiceAudit, requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { appendFollowupOutcome, linkOutcomeTouch } from '../followup/followup-outcome.service.js';
import {
  FollowupMailLinksService, threadContext, type FollowupImapSource, type InboundKeys, type MessageParticipant,
} from '../followup/mail-links.service.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { requireOutreachUser, type OutreachActor } from './outreach-actor.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import {
  classifyReplyIntent, headerValues, isAutoReplyOrOoo, replyComplianceKind, parseArf, parseDsn, parseEmail,
  MAX_RAW_EMAIL_BYTES, type OutreachReplyIntent, type ParsedEmail,
} from './outreach-email-ingest.js';
import { OutreachReplyService, type OutreachReplyInput } from './outreach-reply.service.js';
import {
  assessRecipientReview, isRecipientReviewPilot, normalizeReviewAddress, routeRecipientReview,
} from './outreach-recipient-review.js';
import { createRecipientReviewTx } from './outreach-recipient-review.store.js';
import { lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { OutreachBounceWritebackService } from './outreach-bounce-writeback.service.js';

const EMAIL = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,63}/gi;

export type OutreachIngestOutcome =
  | {
      outcome: 'REPLY' | 'UNSUBSCRIBE' | 'BOUNCE' | 'COMPLAINT';
      replyId: string;
      contactRef: string;
      hardBounce?: boolean;
      saoId?: string;
      replyIntent?: OutreachReplyIntent;
      referredEmails?: readonly string[];
      /** 试点空间里疑似拒联进入待核时返回。 */
      recipientReviewId?: string;
    }
  | { outcome: 'DUPLICATE'; externalId: string; messageId?: string; replyId?: string }
  | { outcome: 'UNMATCHED'; reason: string; messageId?: string };

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

function addresses(values: readonly string[]) {
  return [...new Set(values.flatMap(value => (value.match(EMAIL) ?? []).map(email => email.toLowerCase())))].slice(0, 15);
}

function participants(email: ParsedEmail, referredEmails: readonly string[]): MessageParticipant[] {
  return [
    ...addresses(headerValues(email.headers, 'from')).map(email => ({ email, role: 'sender' as const })),
    ...addresses(headerValues(email.headers, 'to')).map(email => ({ email, role: 'recipient' as const })),
    ...addresses(headerValues(email.headers, 'cc')).map(email => ({ email, role: 'cc' as const })),
    ...addresses([...headerValues(email.headers, 'reply-to'), ...referredEmails]).map(email => ({ email, role: 'referral' as const })),
  ];
}

type IngestOptions = { saoId?: string | null; imap?: FollowupImapSource };
type Transaction = Prisma.TransactionClient;
type PostCommit = Array<() => Promise<void>>;

function duplicate(externalId: string, receipt?: { id: string; replyId: string | null } | null): OutreachIngestOutcome {
  return { outcome: 'DUPLICATE', externalId,
    ...(receipt ? { messageId: receipt.id, ...(receipt.replyId ? { replyId: receipt.replyId } : {}) } : {}) };
}

/** A durable inbound receipt and any legacy reply/stop records commit together before IMAP acknowledgement. */
@Injectable()
export class OutreachIngestService {
  private readonly logger = new Logger(OutreachIngestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly replies: OutreachReplyService,
    private readonly audit: AuditService,
    private readonly writeback: OutreachBounceWritebackService,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly followup?: FollowupMailLinksService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  async ingest(
    tenant: OutreachTenant, raw: string | Buffer, opts: Pick<IngestOptions, 'saoId'> = {},
  ): Promise<OutreachIngestOutcome> {
    return this.ingestForActor(requireOutreachUser(tenant), raw, { saoId: opts.saoId });
  }

  async ingestMailbox(
    actor: FollowupServiceActor<'imap_ingest'>, raw: string | Buffer, imap: FollowupImapSource,
  ): Promise<OutreachIngestOutcome> {
    if (actor?.kind !== 'service') rejectServiceActor();
    return this.ingestForActor(actor, raw, { imap });
  }

  private async ingestForActor(
    actor: OutreachActor<'imap_ingest'>, raw: string | Buffer, opts: IngestOptions,
  ): Promise<OutreachIngestOutcome> {
    const { workspaceId } = actor;
    // IMAP 传原始 Buffer（保留 charset 字节）；HTTP 粘贴登记入口传 UTF-8 字符串。统一收敛为字节。
    let bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    if (bytes.length === 0 || bytes.toString('latin1').trim() === '') invalid('邮件原文不能为空');
    if (bytes.length > MAX_RAW_EMAIL_BYTES) {
      if (!opts.imap) invalid('邮件原文超过 256KB 上限');
      bytes = bytes.subarray(0, MAX_RAW_EMAIL_BYTES);
    }
    const email = parseEmail(bytes);
    const externalId = (email.messageId ?? createHash('sha256').update(bytes).digest('hex')).slice(0, 256);
    const dsn = parseDsn(email);
    const arf = parseArf(email);
    const candidates = [...new Set([dsn?.messageId, arf?.messageId, email.inReplyTo, ...email.references.slice(-40).reverse()]
      .filter((value): value is string => Boolean(value)))];
    const effects: PostCommit = [];
    const followup = this.config?.FOLLOWUP_MESSAGE_LINKS_ENABLED === false || (!opts.imap && this.crypto?.enabled === false)
      ? undefined : this.followup;
    if (opts.imap && !followup) throw new Error('FOLLOWUP_IMAP_RECEIPT_DISABLED');

    const result = await this.prisma.withWorkspace(workspaceId, async (tx): Promise<OutreachIngestOutcome> => {
      await lockFollowupProjection(tx, workspaceId);
      if (actor.kind === 'service') {
        await lockFollowupClass(tx, workspaceId, 'shared');
        await requireServiceActor(tx, actor, 'imap_ingest');
      }
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { status: true } });
      if (workspace?.status !== 'ACTIVE') throw new Error('FOLLOWUP_WORKSPACE_INACTIVE');
      const mailbox = opts.imap?.mailboxId ? await tx.outreachMailbox.findFirst({
        where: { id: opts.imap.mailboxId, workspaceId, state: 'ACTIVE',
          address: { equals: opts.imap.accountAddress, mode: 'insensitive' } },
        select: { id: true },
      }) : null;
      let keys = followup?.keys(workspaceId, email.messageId, bytes, candidates, email.inReplyTo, opts.imap);
      if (keys && followup) {
        const seen = await followup.findInbound(tx, workspaceId, keys);
        if (seen) return duplicate(externalId, seen);
        const erased = await followup.findErasedInbound(tx, workspaceId, keys);
        if (erased || await followup.hasErasedReference(tx, workspaceId, candidates)) {
          const receipt = mailbox ? await followup.recordErasedInbound(tx, workspaceId, keys) : erased;
          return duplicate(externalId, receipt);
        }
      }
      if (opts.imap?.mailboxId && !mailbox) throw new Error('FOLLOWUP_IMAP_MAILBOX_CHANGED');

      const send = await this.matchSend(tx, workspaceId, candidates, opts.imap);
      const draft = send && await tx.outreachDraft.findFirst({
        where: { id: send.draftId, workspaceId },
        select: { contactRef: true, contactPointId: true, companyName: true, subject: true, body: true },
      });
      const outbound = keys && send && await tx.followupMessage.findUnique({
        where: { workspaceId_sendId: { workspaceId, sendId: send.id } },
        include: { thread: { include: threadContext } },
      });
      const thread = outbound?.thread ?? null;
      if (keys && thread && (!opts.imap || !opts.imap.mailboxId)) {
        // A human paste or a confirmed shared-box match may reuse the original sender-box namespace.
        keys = { ...keys, mailboxId: thread.mailboxId, mailboxScope: thread.mailboxScope };
        const seen = await followup!.findInbound(tx, workspaceId, keys);
        if (seen) return duplicate(externalId, seen);
      }

      const existingReply = await tx.outreachReply.findFirst({
        where: { workspaceId, externalId },
        select: { id: true },
      });
      if (existingReply && !keys) return duplicate(externalId);

      if (!send || !draft || (thread && keys && keys.mailboxScope !== thread.mailboxScope) || existingReply) {
        if (existingReply) {
          this.logger.warn(`LEGACY_EXTERNAL_ID_COLLISION workspace=${workspaceId} mailbox=${opts.imap?.mailboxId ?? 'unbound'}`);
        }
        return this.unmatched(tx, actor, email, opts, keys, followup,
          existingReply ? 'LEGACY_EXTERNAL_ID_COLLISION' : !candidates.length ? 'NO_MESSAGE_ID' : 'SEND_NOT_FOUND');
      }

      const sendRecipientEmail = this.crypto
        ? this.crypto.decryptField(workspaceId, send.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
        : send.recipientEmail;
      const senders = addresses(headerValues(email.headers, 'from'));
      const sender = senders[0] ?? null;
      const verifiedSender = senders.length === 1 && sender === sendRecipientEmail.toLowerCase();
      const recipientEmail = dsn?.recipient ?? arf?.recipient ?? sender ?? sendRecipientEmail;
      const excluded = [recipientEmail, sendRecipientEmail, sender];
      const baseKind = arf ? 'COMPLAINT' : dsn ? 'BOUNCE' : replyComplianceKind(email);
      const baseIntent = baseKind === 'REPLY' ? classifyReplyIntent(email, excluded) : null;
      const baseClassification = baseKind === 'REPLY' && isAutoReplyOrOoo(email)
        ? 'OUT_OF_OFFICE' : baseIntent?.classification ?? 'UNKNOWN';
      // 试点空间：疑似拒联改为待核，目标只取原发送地址；明确退订、投诉与退信照旧。
      const pilot = isRecipientReviewPilot(this.config?.OUTREACH_RECIPIENT_REVIEW_WORKSPACE_IDS, workspaceId);
      const reviewTarget = pilot ? normalizeReviewAddress(sendRecipientEmail) : null;
      // 试点空间：来信发件人未核实时，同企业停发只按原发送地址的域名匹配，
      // 不按未证实的来信 From 域名连带停掉其他公司的在途跟进。
      const companyStopEmail = pilot && !dsn && !arf && !verifiedSender ? sendRecipientEmail : undefined;
      const assessment = reviewTarget && !dsn && !arf ? assessRecipientReview(email, {
        outbound: { subject: draft.subject, body: draft.body }, automatic: isAutoReplyOrOoo(email),
      }) : null;
      const route = reviewTarget ? routeRecipientReview({
        pilot: true, arf: Boolean(arf), dsn: Boolean(dsn), kind: baseKind,
        bodyKind: !arf && !dsn && baseKind !== 'REPLY' ? replyComplianceKind({ ...email, subject: null }) : baseKind,
        classification: baseClassification, senderVerified: verifiedSender, assessment,
      }) : null;
      const review = route?.review ? route.review : null;
      const kind = review ? route!.kind : baseKind;
      const intent = kind === 'REPLY' ? baseIntent ?? classifyReplyIntent(email, excluded) : null;
      const automatic = kind === 'REPLY' && isAutoReplyOrOoo(email);
      const classification = automatic ? 'OUT_OF_OFFICE' : intent?.classification ?? 'UNKNOWN';
      const leadId = thread?.touch?.delivery.leadId;
      // A new project may share its lead with an older, accepted opportunity.
      // After cutover do not infer any legacy outcome from that lead.
      const legacy = kind === 'REPLY' && !automatic && !await tx.purchaseMode.findUnique({ where: { workspaceId } });
      const accepted = legacy && verifiedSender && leadId ? await tx.sao.findMany({
        where: { workspaceId, state: 'ACCEPTED', qgo: { leadRef: leadId }, ...(opts.saoId ? { id: opts.saoId } : {}) },
        select: { id: true }, take: 2,
      }) : [];
      if (legacy && opts.saoId && accepted.length !== 1) invalid('saoId 不属于已确认发件人的原交付');
      const saoId = accepted.length === 1 ? accepted[0].id : null;
      const referredEmails = intent?.referredEmails ?? [];
      const replyIntent = intent && intent.intent !== 'NONE' ? intent.intent : null;
      const input: OutreachReplyInput = {
        contactRef: draft.contactRef, recipientEmail, kind, classification,
        subject: email.subject, snippet: email.textBody.slice(0, 500) || null,
        externalId, saoId, referredEmails, companyName: draft.companyName,
        ...(companyStopEmail ? { companyStopEmail } : {}),
        ...(kind === 'BOUNCE' ? { hardBounce: Boolean(dsn?.hard) } : {}),
        ...(replyIntent ? { replyIntent } : {}),
        suppress: review ? false : kind === 'UNSUBSCRIBE' || kind === 'COMPLAINT' ||
          (kind === 'BOUNCE' && Boolean(dsn?.hard)) || (kind === 'REPLY' && classification === 'NEGATIVE'),
      };
      // 待核与发送交接共用回信停发锁，先于联系人锁取得，保持与发送侧一致的锁序。
      if (review) await lockOutreachReplyStop(tx, workspaceId);
      const { reply, consentChange, suppressionQueueId, manualUserSuppression } =
        await this.replies.recordInboundReply(actor, input, send.id, Boolean(opts.imap?.mailboxId));
      if (suppressionQueueId) {
        effects.push(() => this.replies.syncQueuedSuppression(suppressionQueueId));
      }
      if (manualUserSuppression) {
        effects.push(() =>
          this.replies.syncManualUserSuppression(
            manualUserSuppression.tenant,
            manualUserSuppression.email,
          ),
        );
      }
      let messageId: string | undefined;
      if (keys) {
        messageId = await followup!.recordInbound(tx, workspaceId, keys,
          participants(email, referredEmails), thread, reply.id, null, thread?.touch ? [] : [
            { subjectKind: 'contact', subjectId: draft.contactRef, role: 'context' },
            ...(draft.contactPointId ? [{ subjectKind: 'contact_point', subjectId: draft.contactPointId, role: 'context' }] : []),
          ]);
      }
      let recipientReviewId: string | undefined;
      if (review && reviewTarget) {
        const created = await createRecipientReviewTx(tx, this.crypto, {
          workspaceId, recipientEmail: reviewTarget, contactRef: draft.contactRef, contactPointId: draft.contactPointId,
          batchId: send.batchId, draftId: send.draftId, sendId: send.id, replyId: reply.id,
          inboundMessageId: messageId ?? null, mailboxId: opts.imap?.mailboxId ?? null, messageIdentity: externalId,
          source: opts.imap?.mailboxId ? 'imap' : 'manual', senderVerified: verifiedSender,
          review, assessment, receivedAt: reply.receivedAt,
        });
        recipientReviewId = created?.id;
        if (created?.created) {
          const detail = { kind: review.kind, legacyAction: review.legacyAction, signals: review.signals.map(s => s.id).join(',') };
          if (actor.kind === 'service') {
            await recordServiceAudit(tx, actor, 'outreach.recipient_review.created', created.id, 'mailbox_ingest', detail);
          } else {
            await tx.auditLog.create({ data: {
              realm: 'tenant', actorId: actor.userId, workspaceId, action: 'outreach.recipient_review.created',
              target: created.id, detail,
            } });
          }
        }
      }
      if (consentChange) {
        const link = verifiedSender ? linkOutcomeTouch(thread?.touch, thread?.id) : { context: null };
        await appendFollowupOutcome(tx, {
          workspaceId, origin: { kind: 'consent', id: consentChange.id }, stamp: { kind: 'reply', id: reply.id },
          eventType: kind === 'COMPLAINT' ? 'complaint' : 'unsubscribed', producerCode: 'outreach_compliance',
          actorKind: actor.kind, actorRef: actor.kind === 'service' ? actor.principalId : actor.userId,
          observed: actor.kind === 'service' ? 'system_observed' : 'seller_confirmed', occurredAt: consentChange.createdAt,
          link, evidence: { kind: 'consent_record', id: consentChange.id },
          ...(messageId ? { supportingEvidence: { kind: 'inbound_message', id: messageId } } : {}),
          ...(!verifiedSender ? { held: 'FOLLOWUP_SENDER_UNVERIFIED' }
            : !messageId ? { held: 'FOLLOWUP_EVIDENCE_MISSING' } : {}),
        });
      } else if (kind === 'REPLY' || kind === 'BOUNCE') {
        const bounceClass = dsn?.status?.startsWith('5.7.') ? 'policy'
          : dsn?.status?.startsWith('5.1.') ? 'invalid_address'
          : dsn?.status?.startsWith('4.') ? 'temporary' : null;
        const eventType = kind === 'REPLY' ? automatic ? 'out_of_office' : 'human_reply'
          : bounceClass === 'policy' ? 'bounce_policy'
          : bounceClass === 'invalid_address' ? 'bounce_invalid_address' : 'bounce_temporary';
        const link = linkOutcomeTouch(thread?.touch, thread?.id);
        await appendFollowupOutcome(tx, {
          workspaceId, origin: messageId ? { kind: 'inbound_message', id: messageId } : { kind: 'reply', id: reply.id },
          stamp: { kind: 'reply', id: reply.id }, eventType,
          producerCode: actor.kind === 'service' ? 'imap_ingest' : 'seller_record',
          actorKind: actor.kind, actorRef: actor.kind === 'service' ? actor.principalId : actor.userId,
          observed: actor.kind === 'service' ? 'system_observed' : 'seller_confirmed', occurredAt: reply.receivedAt,
          link: { ...link, subjectRef: link.subjectRef ?? draft.contactRef },
          ...(messageId ? { evidence: { kind: 'inbound_message', id: messageId } } : {}),
          ...(kind === 'REPLY' && !verifiedSender ? { held: 'FOLLOWUP_SENDER_UNVERIFIED' } : {}),
          ...(kind === 'BOUNCE' ? bounceClass ? { details: { bounceClass } } : { held: 'FOLLOWUP_BOUNCE_CLASS_UNKNOWN' } : {}),
        });
      }
      if (messageId && kind === 'REPLY' && !automatic) {
        await receivePurchaseMail(tx, workspaceId, messageId, verifiedSender && (!opts.imap || !!opts.imap.mailboxId), !opts.imap);
      }
      if (kind === 'BOUNCE' && draft.contactPointId) {
        const contactPointId = draft.contactPointId;
        const smtpCode = dsn?.status?.trim() || undefined;
        effects.push(async () => {
          await this.writeback.enqueue({ workspaceId }, {
            contactPointId, origin: { kind: 'reply', id: reply.id },
            event: dsn?.hard ? 'hard_bounce' : 'soft_bounce', messageId: externalId,
            ...(smtpCode ? { smtpCode } : {}), receivedAt: new Date(),
          }).catch(() => undefined);
        });
      }
      if (actor.kind === 'user') effects.push(() => this.audit.record({
        realm: 'tenant', actorId: actor.userId, workspaceId,
        action: 'outreach.reply.ingested', target: reply.id, detail: { kind, saoId },
      }));
      return {
        outcome: kind, replyId: reply.id, contactRef: draft.contactRef,
        ...(kind === 'BOUNCE' ? { hardBounce: Boolean(dsn?.hard) } : {}),
        ...(saoId ? { saoId } : {}), ...(replyIntent ? { replyIntent } : {}),
        ...(referredEmails.length ? { referredEmails } : {}),
        ...(recipientReviewId ? { recipientReviewId } : {}),
      };
    });

    for (const publish of effects) await publish();
    return result;
  }

  private async matchSend(tx: Transaction, workspaceId: string, candidates: string[], source?: FollowupImapSource) {
    if (!candidates.length) return null;
    const rows = await tx.outreachSend.findMany({
      where: {
        workspaceId, messageId: { in: candidates },
        OR: [{ deliveryState: { in: ['ACCEPTED', 'UNCONFIRMED'] } }, { status: 'SENT', deliveryState: null }],
        ...(source ? { mailboxAddress: { equals: source.accountAddress, mode: 'insensitive' } } : {}),
      },
      select: { id: true, batchId: true, draftId: true, messageId: true, recipientEmail: true },
    });
    for (const candidate of candidates) {
      const matches = rows.filter(row => row.messageId === candidate);
      if (matches.length) return matches.length === 1 ? matches[0] : null;
    }
    return null;
  }

  private async unmatched(
    tx: Transaction, actor: OutreachActor<'imap_ingest'>, email: ParsedEmail, opts: IngestOptions,
    keys: InboundKeys | undefined, followup: FollowupMailLinksService | undefined, reason: string,
  ): Promise<OutreachIngestOutcome> {
    // A shared legacy mailbox cannot assign an ambiguous message to a tenant.
    if (opts.imap && !opts.imap.mailboxId) return { outcome: 'UNMATCHED', reason };
    const people = participants(email, []);
    const messageId = keys && followup ? await followup.recordInbound(tx, actor.workspaceId, keys, people, null, null,
      JSON.stringify({ from: people.filter(p => p.role === 'sender').map(p => p.email),
        subject: email.subject?.slice(0, 300) ?? null, excerpt: email.textBody.slice(0, 4000) })) : undefined;
    if (messageId && !isAutoReplyOrOoo(email) && replyComplianceKind(email) === 'REPLY' && !parseDsn(email) && !parseArf(email)) {
      await receivePurchaseMail(tx, actor.workspaceId, messageId, false);
    }
    if (messageId && actor.kind === 'service') {
      await recordServiceAudit(tx, actor, 'outreach.imap.unmatched', messageId, reason);
    }
    return { outcome: 'UNMATCHED', reason, ...(messageId ? { messageId } : {}) };
  }
}
