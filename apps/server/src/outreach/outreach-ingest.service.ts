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
  FollowupMailLinksService, threadContext, type FollowupImapSource, type InboundKeys,
  type InboundReferenceMatch, type MessageParticipant,
} from '../followup/mail-links.service.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { requireOutreachUser, type OutreachActor } from './outreach-actor.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import {
  classifyReplyIntent, isPlainDeliveryNotice, headerValues, htmlReplyToText, isAutoReplyOrOoo, replyComplianceKind, parseArf, parseDsn, parseEmail,
  MAX_FULL_REVIEW_EMAIL_BYTES, MAX_FULL_REVIEW_MIME_DEPTH, MAX_RAW_EMAIL_BYTES, type OutreachReplyIntent, type ParsedEmail,
} from './outreach-email-ingest.js';
import { OutreachReplyService, type OutreachReplyInput } from './outreach-reply.service.js';
import {
  assessRecipientReview, normalizeReviewAddress, routeRecipientReview,
} from './outreach-recipient-review.js';
import { corporateEmailDomain } from './outreach-company-scope.js';
import { createRecipientReviewTx } from './outreach-recipient-review.store.js';
import { lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { OutreachBounceWritebackService } from './outreach-bounce-writeback.service.js';

const EMAIL = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,63}/gi;
const REPLY_SUBJECT_PREFIX_RE =
  /^(?:(?:re|aw|sv|vs|antw|ref|fwd?|回复|答复|转发)\s*[:：]\s*)+/i;
const SUBJECT_FALLBACK_WINDOW_MS = 30 * 24 * 60 * 60_000;
const SUBJECT_FALLBACK_CLOCK_SKEW_MS = 5 * 60_000;
const FALLBACK_INDEX_SCAN_LIMIT = 100;
const FALLBACK_UNLINKED_PAGE_SIZE = 200;
const FALLBACK_UNLINKED_MAX_PAGES = 5;

type MatchedSendRow = {
  id: string;
  batchId: string;
  draftId: string;
  messageId: string | null;
  recipientEmail: string;
  mailboxAddress: string;
};

type SendMatchResult =
  | { status: 'matched'; send: MatchedSendRow }
  | { status: 'ambiguous'; reason: string }
  | { status: 'not_found' };

export function normalizeReplySubject(subject: string | null | undefined): string {
  if (!subject) return '';
  let text = subject.normalize('NFKC').trim();
  while (REPLY_SUBJECT_PREFIX_RE.test(text)) {
    text = text.replace(REPLY_SUBJECT_PREFIX_RE, '').trim();
  }
  return text
    .replace(/[\u2010-\u2015\u2212-]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export type OutreachIngestOutcome =
  | {
      outcome: 'REPLY' | 'UNSUBSCRIBE' | 'BOUNCE' | 'COMPLAINT';
      replyId: string;
      contactRef: string;
      hardBounce?: boolean;
      saoId?: string;
      replyIntent?: OutreachReplyIntent;
      referredEmails?: readonly string[];
      /** 疑似拒联进入待核时返回。 */
      recipientReviewId?: string;
      /** S-98：解析时因 256KiB 字节或 MIME 深度发生截断时标记。 */
      truncated?: boolean;
      truncationReasons?: Array<'bytes' | 'mime_depth'>;
    }
  | { outcome: 'DUPLICATE'; externalId: string; messageId?: string; replyId?: string }
  | { outcome: 'UNMATCHED'; reason: string; messageId?: string; threadId?: string };

export function extractSenderDisplayName(
  fromHeader: string | null | undefined,
  emailAddress: string | null,
): string | null {
  if (!fromHeader) return null;
  const angleIdx = fromHeader.indexOf('<');
  if (angleIdx <= 0) return null;
  const raw = fromHeader
    .slice(0, angleIdx)
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return null;
  if (emailAddress && raw.toLowerCase() === emailAddress.toLowerCase()) return null;
  return raw.slice(0, 120);
}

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

type IngestOptions = { saoId?: string | null; imap?: FollowupImapSource; allowExtendedReview?: boolean };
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
    tenant: OutreachTenant, raw: string | Buffer, opts: Pick<IngestOptions, 'saoId' | 'allowExtendedReview'> = {},
  ): Promise<OutreachIngestOutcome> {
    return this.ingestForActor(requireOutreachUser(tenant), raw, {
      saoId: opts.saoId,
      allowExtendedReview: opts.allowExtendedReview,
    });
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
    const extendedReview = !opts.imap && opts.allowExtendedReview === true;
    const maxBytes = extendedReview ? MAX_FULL_REVIEW_EMAIL_BYTES : MAX_RAW_EMAIL_BYTES;
    const maxMimeDepth = extendedReview ? MAX_FULL_REVIEW_MIME_DEPTH : undefined;
    const byteTruncated = bytes.length > maxBytes;
    if (byteTruncated) {
      if (!opts.imap) {
        invalid(
          extendedReview
            ? '邮件原文超过完整复核 2MB 上限'
            : '邮件原文超过 256KB 上限；如需完整复核请开启 allowExtendedReview（上限 2MB）',
        );
      }
      bytes = bytes.subarray(0, maxBytes);
    }
    const email = parseEmail(bytes, { maxBytes, ...(maxMimeDepth ? { maxMimeDepth } : {}) });
    const truncationReasons: Array<'bytes' | 'mime_depth'> = [...(email.truncationReasons ?? [])];
    if (byteTruncated && !truncationReasons.includes('bytes')) truncationReasons.unshift('bytes');
    const truncated = truncationReasons.length > 0;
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

      const primaryMatch = await this.matchSend(tx, workspaceId, candidates, opts.imap);
      const inboundRefMatches = primaryMatch.status === 'not_found' && !dsn && !arf && keys && followup
        ? await followup.findInboundReferenceMatches(tx, workspaceId, keys, candidates)
        : [];
      const linkedOutboundMatch = primaryMatch.status === 'not_found' && inboundRefMatches.length > 0
        ? await this.matchSendViaInboundLinkedThread(tx, workspaceId, inboundRefMatches, opts.imap)
        : ({ status: 'not_found' } as const);
      const inboundReference = inboundRefMatches.length > 0 && linkedOutboundMatch.status === 'not_found';
      const sendMatch = linkedOutboundMatch.status !== 'not_found'
        ? linkedOutboundMatch
        : primaryMatch.status === 'not_found' && !dsn && !arf && !inboundReference
          ? await this.matchSendBySenderAndSubject(tx, workspaceId, email, opts.imap, keys, followup)
          : primaryMatch;
      const send = sendMatch.status === 'matched' ? sendMatch.send : null;
      const draft = send && await tx.outreachDraft.findFirst({
        where: { id: send.draftId, workspaceId },
        select: {
          contactRef: true, contactPointId: true, companyName: true, subject: true, body: true,
          batch: { select: { campaignId: true } },
        },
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
        const unmatchedReason = existingReply
          ? 'LEGACY_EXTERNAL_ID_COLLISION'
          : sendMatch.status === 'ambiguous'
            ? sendMatch.reason
            : !candidates.length
              ? 'NO_MESSAGE_ID'
              : 'SEND_NOT_FOUND';
        return this.unmatched(tx, actor, email, opts, keys, followup, unmatchedReason, inboundRefMatches, Boolean(dsn), Boolean(arf));
      }

      const sendRecipientEmail = this.crypto
        ? this.crypto.decryptField(workspaceId, send.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
        : send.recipientEmail;
      if (dsn?.recipient && dsn.recipient !== sendRecipientEmail.trim().toLowerCase()) {
        return this.unmatched(tx, actor, email, opts, keys, followup, 'SEND_NOT_FOUND', [], true, false);
      }
      const senders = addresses(headerValues(email.headers, 'from'));
      const sender = senders[0] ?? null;
      const verifiedSender = senders.length === 1 && sender === sendRecipientEmail.toLowerCase();
      const recipientEmail = dsn?.recipient ?? arf?.recipient ?? sender ?? sendRecipientEmail;
      const excluded = [recipientEmail, sendRecipientEmail, sender];
      const outboundDraft = { subject: draft.subject, body: draft.body };
      const baseAutomatic = isAutoReplyOrOoo(email);
      const baseKind = arf ? 'COMPLAINT' : dsn ? 'BOUNCE' : replyComplianceKind(email);
      const baseIntent = baseKind === 'REPLY' ? classifyReplyIntent(email, excluded, { outbound: outboundDraft, mailboxAddress: opts.imap?.accountAddress }) : null;
      const baseClassification = baseKind === 'REPLY' && baseAutomatic
        ? 'OUT_OF_OFFICE' : baseIntent?.classification ?? 'UNKNOWN';
      // 始终保护原收件人，来信正文中的地址和未核实的 From 不决定限制范围。
      const reviewTarget = normalizeReviewAddress(sendRecipientEmail);
      const touch = await tx.followupTouch.findFirst({
        where: { workspaceId, draftId: send.draftId },
        select: {
          engagementId: true,
          delivery: { select: {
            engagement: { select: { buyerCompanyId: true } },
            qualifiedLead: { select: { snapshot: true, leadId: true } },
          } },
        },
      });
      const snapshot = touch?.delivery.qualifiedLead.snapshot as {
        redacted?: boolean; workspace_id?: string; lead_id?: string;
        company_ref?: { canonical_company_id?: string; domain?: unknown };
      } | null;
      const company = snapshot?.company_ref;
      const officialDomain = touch && snapshot && !snapshot.redacted && snapshot.workspace_id === workspaceId &&
        snapshot.lead_id === touch.delivery.qualifiedLead.leadId && company?.canonical_company_id === touch.delivery.engagement.buyerCompanyId &&
        typeof company.domain === 'string' ? corporateEmailDomain(sendRecipientEmail, company.domain) : null;
      const assessment = !dsn && !arf && !isPlainDeliveryNotice(email)
        ? assessRecipientReview(email, { outbound: outboundDraft, automatic: baseAutomatic })
        : null;
      const route = reviewTarget ? routeRecipientReview({
        arf: Boolean(arf), dsn: Boolean(dsn), kind: baseKind,
        bodyKind: !arf && !dsn && baseKind !== 'REPLY' ? replyComplianceKind({ ...email, subject: null }) : baseKind,
        classification: baseClassification, senderVerified: verifiedSender, assessment,
      }) : null;
      const review = route?.review ? route.review : null;
      const kind = review ? route!.kind : baseKind;
      const intent = kind === 'REPLY' ? baseIntent : null;
      const automatic = kind === 'REPLY' && baseAutomatic;
      const positiveVetoed = Boolean(review) || Boolean(assessment?.signals.some(signal =>
        signal.id !== 'refusal.decline'));
      // Use the existing multilingual refusal signals for plain declines too.
      // A referral or a separate purchase request must survive a partial rejection.
      const plainDecline = verifiedSender && kind === 'REPLY' && !automatic && !review &&
        !assessment?.mixed && intent?.classification !== 'POSITIVE' && intent?.classification !== 'DELETION_REQUEST' &&
        assessment?.signals.some(signal => signal.source === 'body' && signal.id === 'refusal.decline');
      const effectiveIntent = plainDecline
        ? { intent: 'NEGATIVE_DECLINE', classification: 'NEGATIVE', referredEmails: [] } as const
        : (positiveVetoed && intent?.classification === 'POSITIVE') ||
          (!verifiedSender && intent?.classification === 'NEGATIVE') ? null : intent;
      const classification = automatic ? 'OUT_OF_OFFICE' : effectiveIntent?.classification ?? 'UNKNOWN';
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
      const referredEmails = effectiveIntent?.referredEmails ?? [];
      const replyIntent = effectiveIntent && effectiveIntent.intent !== 'NONE' ? effectiveIntent.intent : null;
      const snippetSource = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
      const input: OutreachReplyInput = {
        contactRef: draft.contactRef, recipientEmail, kind, classification, sourceMailbox: send.mailboxAddress,
        subject: email.subject, snippet: snippetSource.slice(0, 500) || null,
        externalId, saoId, referredEmails, companyName: draft.companyName,
        officialDomain,
        addressOnly: Boolean(assessment?.mixed && (review || assessment.routing)),
        // S-108：明确全公司拒联（review.company === true）时整公司停发；普通回信仅停同一采购事项的同事草稿。
        companyWideStop: Boolean(review?.company),
        matterScope: {
          engagementId: touch?.engagementId ?? null,
          campaignId: draft.batch?.campaignId ?? null,
          batchId: send.batchId,
        },
        ...(kind === 'BOUNCE' ? { hardBounce: Boolean(dsn?.hard) } : {}),
        ...(replyIntent ? { replyIntent } : {}),
        suppress: review ? route?.suppress === true : kind === 'UNSUBSCRIBE' || kind === 'COMPLAINT' ||
          (kind === 'BOUNCE' && Boolean(dsn?.hard)),
      };
      // 待核与发送交接共用回信停发锁，先于联系人锁取得，保持与发送侧一致的锁序。
      if (review) await lockOutreachReplyStop(tx, workspaceId);
      const { reply, consentChange, suppressionQueueId, manualUserSuppression } =
        await this.replies.recordInboundReply(actor, input, send.id, Boolean(opts.imap?.mailboxId),
          kind === 'REPLY' && classification === 'UNKNOWN' && !review && isPlainDeliveryNotice(email));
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
        const recorded = await followup!.recordInbound(tx, workspaceId, keys,
          participants(email, referredEmails), thread, reply.id, null, thread?.touch ? [] : [
            { subjectKind: 'contact', subjectId: draft.contactRef, role: 'context' },
            ...(draft.contactPointId ? [{ subjectKind: 'contact_point', subjectId: draft.contactPointId, role: 'context' }] : []),
          ]);
        messageId = recorded.messageId;
      }
      let recipientReviewId: string | undefined;
      if (review && reviewTarget) {
        const created = await createRecipientReviewTx(tx, this.crypto, {
          workspaceId, recipientEmail: reviewTarget, contactRef: draft.contactRef, contactPointId: draft.contactPointId,
          batchId: send.batchId, draftId: send.draftId, sendId: send.id, replyId: reply.id,
          inboundMessageId: messageId ?? null, mailboxId: opts.imap?.mailboxId ?? null, messageIdentity: externalId,
          source: opts.imap?.mailboxId ? 'imap' : 'manual', senderVerified: verifiedSender,
          review, assessment, companyName: draft.companyName, officialDomain, receivedAt: reply.receivedAt,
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
        const bounceClass = dsn?.status?.startsWith('5.7.') || dsn?.status === '554' ? 'policy'
          : dsn?.status?.startsWith('5.1.') || dsn?.status === '550' || dsn?.status === '551' || dsn?.status === '553' ? 'invalid_address'
          : dsn?.status?.startsWith('4.') || /^4\d\d$/u.test(dsn?.status ?? '') ? 'temporary' : null;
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
      // 仅服务态自动 IMAP 观测到的已绑定联系点退信才回写引擎联系点状态；
      // 手工粘贴入口与无联系点退信只在当前工作空间本地按精确地址停发，绝不触发跨租户全局抑制。
      if (kind === 'BOUNCE' && actor.kind === 'service' && draft.contactPointId) {
        await this.writeback.enqueueTx(tx, workspaceId, {
          contactPointId: draft.contactPointId, origin: { kind: 'reply', id: reply.id },
          event: dsn?.hard ? 'hard_bounce' : 'soft_bounce', messageId: externalId,
          smtpCode: dsn?.status, receivedAt: reply.receivedAt,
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
        ...(truncated ? { truncated: true, truncationReasons } : {}),
      };
    });

    for (const publish of effects) await publish();
    return result;
  }

  private async matchSend(
    tx: Transaction,
    workspaceId: string,
    candidates: string[],
    source?: FollowupImapSource,
  ): Promise<SendMatchResult> {
    if (!candidates.length) return { status: 'not_found' };
    const rows = await tx.outreachSend.findMany({
      where: {
        workspaceId, messageId: { in: candidates },
        OR: [{ deliveryState: { in: ['ACCEPTED', 'UNCONFIRMED'] } }, { status: 'SENT', deliveryState: null }],
        ...(source ? { mailboxAddress: { equals: source.accountAddress, mode: 'insensitive' } } : {}),
      },
      select: { id: true, batchId: true, draftId: true, messageId: true, mailboxAddress: true, recipientEmail: true },
    });
    for (const candidate of candidates) {
      const matches = rows.filter(row => row.messageId === candidate);
      if (matches.length === 1) return { status: 'matched', send: matches[0]! };
      if (matches.length > 1) return { status: 'ambiguous', reason: 'SEND_AMBIGUOUS' };
    }
    return { status: 'not_found' };
  }

  /**
   * 受控回信归因兜底：仅当原 Message-ID 完全未命中（非歧义）时，针对已核验的隔离 BYO 信箱生效
   * （禁止人工粘贴与共享信箱使用）。
   * 强约束：
   * - 优先通过 followup_message_subject 租户收件人盲索引定位候选，再有界分页检查缺索引历史发送，超预算保守留待认领；
   * - 必须满足单一发件人等于原收件人、非自发、30 天内、去前缀归一化主题完全一致、未擦除且信箱域一致；
   * - 过滤后仅当唯一归属（surviving.length === 1）时才自动归因，多笔候选一律返回歧义保留待认领。
   */
  private async matchSendBySenderAndSubject(
    tx: Transaction,
    workspaceId: string,
    email: ParsedEmail,
    source?: FollowupImapSource,
    keys?: InboundKeys,
    followup?: FollowupMailLinksService,
  ): Promise<SendMatchResult> {
    if (!source?.mailboxId || !keys || !followup || keys.mailboxScope !== `mailbox:${source.mailboxId}`) {
      return { status: 'not_found' };
    }
    const senders = addresses(headerValues(email.headers, 'from'));
    if (senders.length !== 1) return { status: 'not_found' };
    const sender = senders[0]!;
    if (sender === source.accountAddress.trim().toLowerCase()) return { status: 'not_found' };

    const normInbound = normalizeReplySubject(email.subject);
    if (normInbound.length < 3) return { status: 'not_found' };

    const rawDate = headerValues(email.headers, 'date')[0];
    const parsedDateMs = rawDate ? Date.parse(rawDate) : Number.NaN;
    const maxSentMs = Number.isFinite(parsedDateMs) ? parsedDateMs + SUBJECT_FALLBACK_CLOCK_SKEW_MS : null;
    const since = new Date(Date.now() - SUBJECT_FALLBACK_WINDOW_MS);

    type CandidateSend = MatchedSendRow & { sentAt: Date | null; createdAt: Date };
    const candidateMap = new Map<string, CandidateSend>();

    // 1. 通过已有的租户地址盲索引定位该收件人在本隔离信箱的出站发送（避免先截 200 笔漏单）。
    const addressKeys = followup.addressKeys(workspaceId, sender);
    if (addressKeys.length) {
      const indexedOutbounds = await tx.followupMessage.findMany({
        where: {
          workspaceId,
          direction: 'outbound',
          erasedAt: null,
          mailboxScope: keys.mailboxScope,
          sendId: { not: null },
          arrivedAt: { gte: since },
          subjects: {
            some: {
              workspaceId,
              subjectKind: 'address',
              role: 'recipient',
              subjectId: { in: addressKeys },
            },
          },
        },
        orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }],
        take: FALLBACK_INDEX_SCAN_LIMIT + 1,
        select: { sendId: true },
      });
      if (indexedOutbounds.length > FALLBACK_INDEX_SCAN_LIMIT) {
        return { status: 'ambiguous', reason: 'SUBJECT_FALLBACK_BUDGET_EXCEEDED' };
      }
      const indexedSendIds = [
        ...new Set(
          indexedOutbounds
            .map((item) => item.sendId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      if (indexedSendIds.length) {
        const indexedSends = await tx.outreachSend.findMany({
          where: {
            workspaceId,
            id: { in: indexedSendIds },
            mailboxAddress: { equals: source.accountAddress, mode: 'insensitive' },
            AND: [
              { OR: [{ deliveryState: { in: ['ACCEPTED', 'UNCONFIRMED'] } }, { status: 'SENT', deliveryState: null }] },
              { OR: [{ sentAt: { gte: since } }, { sentAt: null, createdAt: { gte: since } }] },
            ],
          },
          select: { id: true, batchId: true, draftId: true, messageId: true, mailboxAddress: true, recipientEmail: true, sentAt: true, createdAt: true },
        });
        for (const row of indexedSends) candidateMap.set(row.id, row);
      }
    }

    // 2. 兼容无 followup_message 的历史记录：仅对缺索引记录在日期窗口内有界分页，触达预算保守留待认领。
    let cursorId: string | undefined;
    for (let page = 0; page < FALLBACK_UNLINKED_MAX_PAGES; page += 1) {
      const unlinkedPage = await tx.outreachSend.findMany({
        where: {
          workspaceId,
          mailboxAddress: { equals: source.accountAddress, mode: 'insensitive' },
          followupMessage: { is: null },
          AND: [
            { OR: [{ deliveryState: { in: ['ACCEPTED', 'UNCONFIRMED'] } }, { status: 'SENT', deliveryState: null }] },
            { OR: [{ sentAt: { gte: since } }, { sentAt: null, createdAt: { gte: since } }] },
          ],
        },
        orderBy: [{ id: 'asc' }],
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        take: FALLBACK_UNLINKED_PAGE_SIZE + 1,
        select: { id: true, batchId: true, draftId: true, messageId: true, mailboxAddress: true, recipientEmail: true, sentAt: true, createdAt: true },
      });
      const hasMorePage = unlinkedPage.length > FALLBACK_UNLINKED_PAGE_SIZE;
      const slice = hasMorePage ? unlinkedPage.slice(0, FALLBACK_UNLINKED_PAGE_SIZE) : unlinkedPage;
      for (const row of slice) candidateMap.set(row.id, row);
      if (!hasMorePage) break;
      if (page === FALLBACK_UNLINKED_MAX_PAGES - 1) {
        return { status: 'ambiguous', reason: 'SUBJECT_FALLBACK_BUDGET_EXCEEDED' };
      }
      cursorId = slice[slice.length - 1]!.id;
    }

    const rows = [...candidateMap.values()];
    if (!rows.length) return { status: 'not_found' };

    const bySender = rows.filter((row) => {
      const sentTime = (row.sentAt ?? row.createdAt).getTime();
      if (maxSentMs !== null && sentTime > maxSentMs) return false;
      try {
        const recipient = this.crypto
          ? this.crypto.decryptField(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
          : row.recipientEmail;
        return recipient.trim().toLowerCase() === sender;
      } catch {
        return false;
      }
    });
    if (!bySender.length) return { status: 'not_found' };

    const draftIds = [...new Set(bySender.map((row) => row.draftId))];
    const drafts = await tx.outreachDraft.findMany({
      where: { workspaceId, id: { in: draftIds } },
      select: { id: true, subject: true },
    });
    const subjectByDraftId = new Map(drafts.map((d) => [d.id, normalizeReplySubject(d.subject)]));
    const subjectMatches = bySender.filter((row) => subjectByDraftId.get(row.draftId) === normInbound);
    if (!subjectMatches.length) return { status: 'not_found' };

    const outbounds = await tx.followupMessage.findMany({
      where: { workspaceId, direction: 'outbound', sendId: { in: subjectMatches.map((row) => row.id) } },
      select: { sendId: true, erasedAt: true, mailboxScope: true },
    });
    const outboundBySendId = new Map(
      outbounds.filter((item): item is typeof item & { sendId: string } => Boolean(item.sendId))
        .map((item) => [item.sendId, item]),
    );

    const surviving: MatchedSendRow[] = [];
    for (const row of subjectMatches) {
      const outbound = outboundBySendId.get(row.id);
      if (outbound?.erasedAt) continue;
      if (outbound && outbound.mailboxScope !== keys.mailboxScope) continue;
      if (row.messageId && await followup.hasErasedReference(tx, workspaceId, [row.messageId])) {
        continue;
      }
      surviving.push({
        mailboxAddress: row.mailboxAddress,
        id: row.id,
        batchId: row.batchId,
        draftId: row.draftId,
        messageId: row.messageId,
        recipientEmail: row.recipientEmail,
      });
    }

    if (surviving.length === 0) return { status: 'not_found' };
    if (surviving.length > 1) return { status: 'ambiguous', reason: 'SUBJECT_FALLBACK_AMBIGUOUS' };
    return { status: 'matched', send: surviving[0]! };
  }

  /** 若回复头指向已关联外发会话（linked）内的前序来信，且唯一对应一笔外发记录，则沿用该外发会话。 */
  private async matchSendViaInboundLinkedThread(
    tx: Transaction,
    workspaceId: string,
    inboundMatches: readonly InboundReferenceMatch[],
    source?: FollowupImapSource,
  ): Promise<SendMatchResult> {
    if (!inboundMatches.length) return { status: 'not_found' };
    if (inboundMatches.some((item) => item.thread?.claimState !== 'linked' || !item.threadId)) {
      return { status: 'not_found' };
    }
    const threadIds = [...new Set(inboundMatches.map((item) => item.threadId!).filter(Boolean))];
    if (threadIds.length !== 1) return { status: 'not_found' };
    const outbounds = await tx.followupMessage.findMany({
      where: {
        workspaceId,
        threadId: threadIds[0]!,
        direction: 'outbound',
        erasedAt: null,
        sendId: { not: null },
      },
      select: { sendId: true },
      take: 2,
    });
    const sendIds = [...new Set(outbounds.map((row) => row.sendId).filter((id): id is string => Boolean(id)))];
    if (sendIds.length !== 1) return { status: 'not_found' };
    const send = await tx.outreachSend.findFirst({
      where: {
        workspaceId,
        id: sendIds[0]!,
        OR: [{ deliveryState: { in: ['ACCEPTED', 'UNCONFIRMED'] } }, { status: 'SENT', deliveryState: null }],
        ...(source ? { mailboxAddress: { equals: source.accountAddress, mode: 'insensitive' } } : {}),
      },
      select: { id: true, batchId: true, draftId: true, messageId: true, mailboxAddress: true, recipientEmail: true },
    });
    return send ? { status: 'matched', send } : { status: 'not_found' };
  }

  private async resolvePureInboundThread(
    tx: Transaction,
    workspaceId: string,
    keys: InboundKeys,
    followup: FollowupMailLinksService,
    email: ParsedEmail,
    verifiedSingleSender: string | null,
    senderKeys: readonly string[],
    inboundRefMatches: readonly InboundReferenceMatch[],
  ): Promise<{
    matchedThreadId: string | null;
    matchedBy: 'initial' | 'header_chain' | 'sender_subject' | 'sender_mismatch_isolated';
    headerRefMismatch: boolean;
    headerRefThreadId: string | null;
  }> {
    const senderKeySet = new Set(senderKeys);

    // 1. 优先按邮件头（In-Reply-To / References）归入既有纯入站会话，但严格核验发件地址一致，
    //    不同发件地址（如换邮箱或转发他人）绝不静默串并。
    if (inboundRefMatches.length > 0) {
      const sameSenderThreadIds = new Set<string>();
      const otherSenderThreadIds = new Set<string>();

      for (const match of inboundRefMatches) {
        const thread = match.thread;
        if (!thread) continue;
        if (thread.claimState !== 'pending') {
          otherSenderThreadIds.add(thread.id);
          continue;
        }
        const attrKey = thread.attribution?.senderAddressKey ?? null;
        const msgSenderMatches = match.subjects.some((s) => senderKeySet.has(s.subjectId));
        const sameSender = Boolean(
          verifiedSingleSender &&
            senderKeySet.size > 0 &&
            (attrKey ? senderKeySet.has(attrKey) : msgSenderMatches),
        );
        if (sameSender) sameSenderThreadIds.add(thread.id);
        else otherSenderThreadIds.add(thread.id);
      }

      if (sameSenderThreadIds.size === 1 && otherSenderThreadIds.size === 0) {
        return {
          matchedThreadId: [...sameSenderThreadIds][0]!,
          matchedBy: 'header_chain',
          headerRefMismatch: false,
          headerRefThreadId: null,
        };
      }
      if (sameSenderThreadIds.size === 1 && keys.inboundInReplyToKey) {
        const soleSameThreadId = [...sameSenderThreadIds][0]!;
        const directParentIsSameThread = inboundRefMatches.some(
          (m) => m.messageKey === keys.inboundInReplyToKey && m.threadId === soleSameThreadId,
        );
        if (directParentIsSameThread) {
          return {
            matchedThreadId: soleSameThreadId,
            matchedBy: 'header_chain',
            headerRefMismatch: false,
            headerRefThreadId: null,
          };
        }
      }
      if (otherSenderThreadIds.size > 0) {
        return {
          matchedThreadId: null,
          matchedBy: 'sender_mismatch_isolated',
          headerRefMismatch: true,
          headerRefThreadId: [...otherSenderThreadIds][0]!,
        };
      }
      return {
        matchedThreadId: null,
        matchedBy: 'initial',
        headerRefMismatch: false,
        headerRefThreadId: null,
      };
    }

    // 2. 回复链断掉（无命中回复头）：仅在精确发件地址 + 归一化主题一致且 30 天内唯一会话时归入同会话。
    //    绝不按域名、发件人姓名或正文签名猜测合并。
    const normInbound = normalizeReplySubject(email.subject);
    if (!verifiedSingleSender || !senderKeys.length || normInbound.length < 3) {
      return {
        matchedThreadId: null,
        matchedBy: 'initial',
        headerRefMismatch: false,
        headerRefThreadId: null,
      };
    }

    const since = new Date(Date.now() - SUBJECT_FALLBACK_WINDOW_MS);
    const recentSameSender = await tx.followupMessage.findMany({
      where: {
        workspaceId,
        mailboxScope: keys.mailboxScope,
        direction: 'inbound',
        erasedAt: null,
        arrivedAt: { gte: since },
        thread: { claimState: 'pending' },
        subjects: {
          some: {
            workspaceId,
            subjectKind: 'address',
            role: 'sender',
            subjectId: { in: [...senderKeys] },
          },
        },
      },
      orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }],
      take: FALLBACK_INDEX_SCAN_LIMIT,
      select: {
        threadId: true,
        encryptedPendingContent: true,
        thread: { select: { attribution: { select: { senderAddressKey: true } } } },
      },
    });

    const matchingThreadIds = new Set<string>();
    for (const row of recentSameSender) {
      if (!row.threadId) continue;
      const attrKey = row.thread?.attribution?.senderAddressKey ?? null;
      if (attrKey && !senderKeySet.has(attrKey)) continue;
      const pending = followup.decryptPendingContent(workspaceId, row.encryptedPendingContent);
      const prevSubject = typeof pending?.subject === 'string' ? pending.subject : null;
      if (normalizeReplySubject(prevSubject) === normInbound) {
        matchingThreadIds.add(row.threadId);
      }
    }

    if (matchingThreadIds.size === 1) {
      return {
        matchedThreadId: [...matchingThreadIds][0]!,
        matchedBy: 'sender_subject',
        headerRefMismatch: false,
        headerRefThreadId: null,
      };
    }

    return {
      matchedThreadId: null,
      matchedBy: 'initial',
      headerRefMismatch: false,
      headerRefThreadId: null,
    };
  }

  /**
   * 仅当同一精确发件地址在当前工作空间已有明确人工归属（sales_manual）且指向唯一客户/线索时，
   * 后续新开会话自动沿用纠正后的归属；存在冲突或无人工归属时保守保持待归属，绝不按域名扩散。
   */
  private async resolveInheritedSenderAttribution(
    tx: Transaction,
    workspaceId: string,
    senderKeys: readonly string[],
  ): Promise<{
    targetKind: 'qualified_lead' | 'purchase_buyer' | 'offsite_customer';
    qualifiedLeadId: string | null;
    leadId: string | null;
    buyerCompanyId: string | null;
    purchaseBuyerId: string | null;
    customerLabel: string | null;
    inheritedFromThreadId: string;
  } | null> {
    if (!senderKeys.length) return null;
    const rows = await tx.followupThreadAttribution.findMany({
      where: {
        workspaceId,
        senderAddressKey: { in: [...senderKeys] },
        assignedVia: 'sales_manual',
        targetKind: { not: 'unassigned' },
      },
      orderBy: [{ updatedAt: 'desc' }, { threadId: 'desc' }],
      take: 25,
      select: {
        threadId: true,
        targetKind: true,
        qualifiedLeadId: true,
        leadId: true,
        buyerCompanyId: true,
        purchaseBuyerId: true,
        customerLabel: true,
      },
    });
    if (!rows.length) return null;
    const signatures = new Set<string>();
    for (const row of rows) {
      if (row.targetKind === 'qualified_lead' && row.qualifiedLeadId) {
        signatures.add(`qualified_lead:${row.qualifiedLeadId}`);
      } else if (row.targetKind === 'purchase_buyer' && row.purchaseBuyerId) {
        signatures.add(`purchase_buyer:${row.purchaseBuyerId}`);
      } else if (row.targetKind === 'offsite_customer' && row.customerLabel) {
        signatures.add(`offsite_customer:${row.customerLabel.trim().toLowerCase()}`);
      }
    }
    if (signatures.size !== 1) return null;
    const chosen = rows[0]!;
    if (
      chosen.targetKind !== 'qualified_lead' &&
      chosen.targetKind !== 'purchase_buyer' &&
      chosen.targetKind !== 'offsite_customer'
    ) {
      return null;
    }
    return {
      targetKind: chosen.targetKind,
      qualifiedLeadId: chosen.qualifiedLeadId,
      leadId: chosen.leadId,
      buyerCompanyId: chosen.buyerCompanyId,
      purchaseBuyerId: chosen.purchaseBuyerId,
      customerLabel: chosen.customerLabel,
      inheritedFromThreadId: chosen.threadId,
    };
  }

  private async unmatched(
    tx: Transaction, actor: OutreachActor<'imap_ingest'>, email: ParsedEmail, opts: IngestOptions,
    keys: InboundKeys | undefined, followup: FollowupMailLinksService | undefined, reason: string,
    inboundRefMatches: readonly InboundReferenceMatch[] = [], hasDsn = false, hasArf = false,
  ): Promise<OutreachIngestOutcome> {
    // A shared legacy mailbox cannot assign an ambiguous message to a tenant.
    if (opts.imap && !opts.imap.mailboxId) return { outcome: 'UNMATCHED', reason };
    const people = participants(email, []);
    const senders = people.filter((p) => p.role === 'sender').map((p) => p.email);
    const singleSender = senders.length === 1 ? senders[0]! : null;
    const verifiedSingleSender = singleSender && (!opts.imap || singleSender !== opts.imap.accountAddress.trim().toLowerCase())
      ? singleSender
      : null;
    const senderName = extractSenderDisplayName(email.from, singleSender);
    const excerptSource = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
    const automatic = isAutoReplyOrOoo(email);
    const complianceKind = hasArf ? 'COMPLAINT' : hasDsn ? 'BOUNCE' : replyComplianceKind(email);
    const intentAnalysis = complianceKind === 'REPLY'
      ? classifyReplyIntent(email, verifiedSingleSender ? [verifiedSingleSender] : [], { mailboxAddress: opts.imap?.accountAddress })
      : null;
    const displayClassification = complianceKind === 'REPLY' && automatic
      ? 'OUT_OF_OFFICE'
      : intentAnalysis?.classification ?? 'UNKNOWN';
    const displayIntent = intentAnalysis && intentAnalysis.intent !== 'NONE' ? intentAnalysis.intent : null;

    let messageId: string | undefined;
    let threadId: string | undefined;

    if (keys && followup) {
      const senderKeys = verifiedSingleSender ? followup.addressKeys(actor.workspaceId, verifiedSingleSender) : [];
      const resolved = await this.resolvePureInboundThread(
        tx,
        actor.workspaceId,
        keys,
        followup,
        email,
        verifiedSingleSender,
        senderKeys,
        inboundRefMatches,
      );
      const pendingPayload = JSON.stringify({
        from: senders,
        ...(senderName ? { fromName: senderName } : {}),
        subject: email.subject?.slice(0, 300) ?? null,
        excerpt: excerptSource.slice(0, 4000),
        kind: complianceKind,
        classification: displayClassification,
        ...(displayIntent ? { replyIntent: displayIntent } : {}),
        matchedBy: resolved.matchedBy,
      });
      const recorded = await followup.recordInbound(
        tx,
        actor.workspaceId,
        keys,
        people,
        resolved.matchedThreadId ? { id: resolved.matchedThreadId, touch: null } : null,
        null,
        pendingPayload,
      );
      messageId = recorded.messageId;
      threadId = recorded.threadId;

      const senderAddressKey = verifiedSingleSender
        ? followup.primaryAddressKey(actor.workspaceId, verifiedSingleSender)
        : null;
      const metaCiphertext = followup.encryptThreadMeta(actor.workspaceId, {
        senderEmail: verifiedSingleSender ?? senders[0] ?? null,
        senderName,
        initialSubject: email.subject?.slice(0, 300) ?? null,
        headerRefMismatch: resolved.headerRefMismatch,
        headerRefThreadId: resolved.headerRefThreadId,
      });
      const now = new Date();
      if (resolved.matchedThreadId) {
        const existingAttr = await tx.followupThreadAttribution.findUnique({
          where: { workspaceId_threadId: { workspaceId: actor.workspaceId, threadId } },
          select: { threadId: true, senderAddressKey: true, encryptedMeta: true },
        });
        if (existingAttr) {
          await tx.followupThreadAttribution.update({
            where: { workspaceId_threadId: { workspaceId: actor.workspaceId, threadId } },
            data: {
              updatedAt: now,
              ...(!existingAttr.senderAddressKey && senderAddressKey ? { senderAddressKey } : {}),
              ...(!existingAttr.encryptedMeta ? { encryptedMeta: metaCiphertext } : {}),
            },
          });
        } else {
          await tx.followupThreadAttribution.create({
            data: {
              workspaceId: actor.workspaceId,
              threadId,
              originKind: 'offsite_first_inquiry',
              targetKind: 'unassigned',
              senderAddressKey,
              encryptedMeta: metaCiphertext,
              assignedVia: 'auto_inbound',
            },
          });
        }
      } else {
        const inherited = await this.resolveInheritedSenderAttribution(tx, actor.workspaceId, senderKeys);
        await tx.followupThreadAttribution.create({
          data: {
            workspaceId: actor.workspaceId,
            threadId,
            originKind: 'offsite_first_inquiry',
            targetKind: inherited?.targetKind ?? 'unassigned',
            qualifiedLeadId: inherited?.qualifiedLeadId ?? null,
            leadId: inherited?.leadId ?? null,
            buyerCompanyId: inherited?.buyerCompanyId ?? null,
            purchaseBuyerId: inherited?.purchaseBuyerId ?? null,
            customerLabel: inherited?.customerLabel ?? null,
            senderAddressKey,
            encryptedMeta: metaCiphertext,
            assignedVia: inherited ? 'inherited_sender' : 'auto_inbound',
            inheritedFromThreadId: inherited?.inheritedFromThreadId ?? null,
          },
        });
      }
    }

    if (messageId && !automatic && complianceKind === 'REPLY' && !hasDsn && !hasArf) {
      await receivePurchaseMail(
        tx,
        actor.workspaceId,
        messageId,
        Boolean(verifiedSingleSender && opts.imap?.mailboxId),
        !opts.imap,
        'offsite_first_inquiry',
      );
    }
    if (messageId && actor.kind === 'service') {
      await recordServiceAudit(tx, actor, 'outreach.imap.unmatched', messageId, reason, {
        ...(threadId ? { threadId } : {}),
      });
    }
    return {
      outcome: 'UNMATCHED',
      reason,
      ...(messageId ? { messageId } : {}),
      ...(threadId ? { threadId } : {}),
    };
  }
}
