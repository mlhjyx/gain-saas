import { externalParent } from './sent-history.js';
import { ReplyAdviceStore } from './reply-advice.store.js';
import { reconcileReplyConflict } from './reply-conflict.js';
import { receivePurchaseMail } from '../purchases/purchase-mail.js';
import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { rejectServiceActor, recordServiceAudit, requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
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
  classifyReplyIntent, requestsDataDeletion, isPlainDeliveryNotice, headerValues, htmlReplyToText, isAutoReplyOrOoo, replyComplianceKind, parseArf, parseDsn, parseEmail,
  MAX_FULL_REVIEW_EMAIL_BYTES, MAX_FULL_REVIEW_MIME_DEPTH, MAX_RAW_EMAIL_BYTES, type OutreachReplyIntent, type ParsedEmail,
} from './outreach-email-ingest.js';
import { OutreachReplyService, type OutreachReplyInput } from './outreach-reply.service.js';
import {
  assessRecipientReview, normalizeReviewAddress, routeRecipientReview,
} from './outreach-recipient-review.js';
import { canonicalizeSuppressionChannel } from '@gain-saas/shared';
import { corporateEmailDomain, recipientDomain } from './outreach-company-scope.js';
import { OutreachGlobalSuppressionService } from './outreach-global-suppression.service.js';
import { createRecipientReviewTx } from './outreach-recipient-review.store.js';
import { noLocalSuppressionKeys } from './outreach-dnc.checker.js';
import { prepareLocalSuppressionWrite } from './local-suppression-protection.js';
import { lockOutreachBatch, lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { OutreachBounceWritebackService } from './outreach-bounce-writeback.service.js';
import { manualReplyHeadersDetailed, singleAddress } from './manual-reply-headers.js';
import type { Receipt as ManualReplyReceipt, State as ManualReplyState } from './manual-reply.types.js';
import { OutreachMailboxService } from './outreach-mailbox.service.js';

const EMAIL = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,63}/gi;
const REPLY_SUBJECT_PREFIX_RE =
  /^(?:(?:re|aw|sv|vs|antw|ref|fwd?|回复|答复|转发)\s*[:：]\s*)+/i;
const SUBJECT_FALLBACK_WINDOW_MS = 30 * 24 * 60 * 60_000;
const SUBJECT_FALLBACK_CLOCK_SKEW_MS = 5 * 60_000;
const FALLBACK_INDEX_SCAN_LIMIT = 100;
const INHERITED_ATTRIBUTION_SCAN_LIMIT = 25;
const FALLBACK_UNLINKED_PAGE_SIZE = 200;
const FALLBACK_UNLINKED_MAX_PAGES = 5;
const OUTBOUND_HISTORY_SCAN_LIMIT = 250;
const MESSAGE_ID_TOKEN_RE = /<([a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,63})>/gi;

const ROLE_OR_SHARED_LOCAL_PARTS = new Set([
  'noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply', 'do_not_reply',
  'notification', 'notifications', 'notify', 'alert', 'alerts',
  'mailer-daemon', 'postmaster', 'bounce', 'bounces', 'daemon', 'auto', 'automated', 'autoresponder',
  'wordpress', 'form', 'forms', 'webform', 'website', 'webmaster', 'system', 'robot', 'bot',
  'relay', 'forward', 'forwarding', 'portal', 'platform', 'marketplace',
  'info', 'contact', 'sales', 'support', 'service', 'hello', 'hi',
  'inquiry', 'inquiries', 'enquiry', 'enquiries', 'admin', 'office', 'team', 'help', 'helpdesk',
  'billing', 'finance', 'accounts', 'hr', 'jobs', 'careers', 'marketing', 'pr', 'press', 'media',
  'legal', 'privacy', 'compliance', 'security', 'abuse', 'feedback',
  'orders', 'order', 'purchase', 'purchasing', 'procurement', 'rfq', 'quote', 'quotes',
  'export', 'import', 'trade', 'business', 'general', 'mail', 'inbox', 'reception',
  'customercare', 'customer-service', 'customerservice', 'leads', 'lead', 'crm',
  'messaging', 'messages', 'message',
]);

const ROLE_OR_SHARED_PREFIX_RE =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|auto[-_.]?reply|form[-_.]?relay|web[-_.]?form|notify|alert|bounce)/i;

export function isRoleOrSharedAddress(email: string | null | undefined): boolean {
  if (!email) return false;
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return false;
  const local = trimmed.slice(0, at).replace(/\+.*$/, '');
  if (!local) return true;
  if (ROLE_OR_SHARED_LOCAL_PARTS.has(local)) return true;
  return ROLE_OR_SHARED_PREFIX_RE.test(local);
}

function emailDomainOf(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at <= 0) return null;
  return email.slice(at + 1).trim().toLowerCase().replace(/\.+$/u, '') || null;
}

export function hasBulkOrAutomatedRelayHeaders(email: ParsedEmail): boolean {
  const autoSubmitted = headerValues(email.headers, 'auto-submitted')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (autoSubmitted.some((v) => v !== 'no')) return true;
  const precedence = headerValues(email.headers, 'precedence')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (precedence.some((v) => v === 'bulk' || v === 'list' || v === 'junk' || v === 'auto_reply')) {
    return true;
  }
  const listId = headerValues(email.headers, 'list-id')
    .map((v) => v.trim())
    .filter(Boolean);
  return listId.length > 0;
}

function extractBodyMessageIds(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const match of text.matchAll(MESSAGE_ID_TOKEN_RE)) {
    const token = match[1]?.trim().toLowerCase();
    if (token && token.length <= 256) found.add(token);
    if (found.size >= 40) break;
  }
  return [...found];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function bodyQuotesWorkspaceMailbox(text: string, ownMailboxes: readonly string[]): boolean {
  if (!text || !ownMailboxes.length) return false;
  const lowered = text.toLowerCase();
  for (const mailbox of ownMailboxes) {
    if (!mailbox || !lowered.includes(mailbox)) continue;
    const escaped = escapeRegExp(mailbox);
    if (
      new RegExp(`(?:from|发件人|寄件人|sender)\\s*[:：][^\\n]{0,120}${escaped}`, 'i').test(text) ||
      new RegExp(`${escaped}[^\\n]{0,80}(?:wrote|writes|写道|回复|发送)`, 'i').test(text) ||
      new RegExp(`on\\s+[^\\n]{4,120}${escaped}`, 'i').test(text) ||
      new RegExp(`>\\s*[^\\n]{0,120}${escaped}`, 'i').test(text)
    ) {
      return true;
    }
  }
  return false;
}

export type UnmatchedOriginKind =
  | 'offsite_first_inquiry'
  | 'possible_outbound_reply'
  | 'unmatched_bounce'
  | 'unmatched_complaint';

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
    @Optional() private readonly globalSuppression?: OutreachGlobalSuppressionService,
    @Optional() private readonly replyAdvice?: ReplyAdviceStore,
    @Optional() private readonly mailboxes?: OutreachMailboxService,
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
    const maxBytes = opts.imap || extendedReview ? MAX_FULL_REVIEW_EMAIL_BYTES : MAX_RAW_EMAIL_BYTES;
    const maxMimeDepth =
      extendedReview || (opts.imap && bytes.length > MAX_RAW_EMAIL_BYTES)
        ? MAX_FULL_REVIEW_MIME_DEPTH
        : undefined;
    const rawOverflow = bytes.length > maxBytes;
    const byteTruncated = rawOverflow || opts.imap?.truncated === true;
    if (rawOverflow) {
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
    if (truncated) {
      email.truncated = true;
      email.truncationReasons = truncationReasons;
    }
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
      const protection = await prepareLocalSuppressionWrite(tx, workspaceId, this.crypto ?? noLocalSuppressionKeys);
      if (actor.kind === 'service') {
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

      const localMatch = await this.matchSend(tx, workspaceId, candidates, opts.imap);
      const external = localMatch.status === 'not_found' && !dsn && !arf && opts.imap?.mailboxId && this.crypto?.enabled && email.inReplyTo
        ? await externalParent(tx, workspaceId, opts.imap, email, this.crypto) : undefined;
      const primaryMatch = external?.send ? { status: 'matched' as const, send: external.send } : localMatch;
      const inboundRefMatches = external?.inbound ? [external.inbound] : primaryMatch.status === 'not_found' && !dsn && !arf && keys && followup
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
          purpose: true, contactRef: true, contactPointId: true, companyName: true, subject: true, body: true,
          batch: { select: { campaignId: true, purpose: true, manualReplyId: true, manualRequestId: true, manualSendId: true } },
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
          this.logger.warn('LEGACY_EXTERNAL_ID_COLLISION');
        }
        const unmatchedReason = existingReply
          ? 'LEGACY_EXTERNAL_ID_COLLISION'
          : sendMatch.status === 'ambiguous'
            ? sendMatch.reason
            : !candidates.length
              ? 'NO_MESSAGE_ID'
              : 'SEND_NOT_FOUND';
        return this.unmatched(
          tx, actor, protection, externalId, email, opts, keys, followup, unmatchedReason,
          inboundRefMatches, candidates, effects, Boolean(dsn), Boolean(arf),
        );
      }

      const sendRecipientEmail = this.crypto
        ? this.crypto.decryptField(workspaceId, send.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
        : send.recipientEmail;
      const sendAddress = sendRecipientEmail.trim().toLowerCase();
      const recipientReports = dsn?.recipients.filter(entry => entry.recipient === sendAddress) ?? [];
      const bounce = recipientReports[0];
      // Missing/conflicting evidence belongs in the unmatched inbox before any reply side effects.
      if (dsn && (truncated || !bounce ||
        dsn.recipients.some(({ recipient, originalRecipient }) =>
          !recipient || (originalRecipient === sendAddress && recipient !== sendAddress)) ||
        recipientReports.some(({ action, status }) => {
          if (status !== bounce.status || status?.startsWith('2')) return true;
          return action === null ? status === null : action !== 'failed';
        }))) {
        return this.unmatched(
          tx, actor, protection, externalId, email, opts, keys, followup, 'DSN_RECIPIENT_UNVERIFIED',
          [], candidates, effects, true, Boolean(arf),
        );
      }
      if (arf?.recipient && arf.recipient !== sendAddress) {
        return this.unmatched(
          tx, actor, protection, externalId, email, opts, keys, followup, 'SEND_NOT_FOUND',
          [], candidates, effects, Boolean(dsn), Boolean(arf),
        );
      }
      const senders = addresses(headerValues(email.headers, 'from'));
      const sender = senders[0] ?? null;
      const verifiedSender = senders.length === 1 && sender === sendRecipientEmail.toLowerCase();
      const recipientEmail = bounce?.recipient ?? arf?.recipient ?? sender ?? sendRecipientEmail;
      const excluded = [recipientEmail, sendRecipientEmail, sender];
      let outboundDraft = { subject: draft.subject, body: draft.body };
      if (draft.purpose === 'MANUAL_REPLY') {
        outboundDraft = { subject: '', body: '' };
        if (draft.batch?.manualReplyId && this.crypto) {
          const manualRow = await tx.outreachManualReply.findUnique({
            where: { workspaceId_replyId: { workspaceId, replyId: draft.batch.manualReplyId } },
            select: { snapshot: true },
          });
          if (manualRow) {
            try {
              const parsedSnap = JSON.parse(
                this.crypto.decryptSecret(workspaceId, manualRow.snapshot, 'manual/v1/' + draft.batch.manualReplyId),
              ) as ManualReplyState;
              outboundDraft = { subject: parsedSnap.draft?.subject ?? '', body: parsedSnap.draft?.body ?? '' };
            } catch {
              outboundDraft = { subject: '', body: '' };
            }
          }
        }
      }
      const baseAutomatic = isAutoReplyOrOoo(email);
      const baseKind = arf ? 'COMPLAINT' : dsn ? 'BOUNCE' : replyComplianceKind(email);
      const baseIntent = baseKind === 'REPLY' ? classifyReplyIntent(email, excluded, { outbound: outboundDraft, mailboxAddress: opts.imap?.accountAddress }) : null;
      const baseClassification = baseKind === 'REPLY' && baseAutomatic
        ? 'OUT_OF_OFFICE' : baseIntent?.classification ?? 'UNKNOWN';
      // 始终保护原收件人，来信正文中的地址和未核实的 From 不决定限制范围。
      const reviewTarget = normalizeReviewAddress(sendRecipientEmail);
      const directTouch = await tx.followupTouch.findFirst({
        where: { workspaceId, draftId: send.draftId },
        select: {
          engagementId: true,
          draft: { select: { batch: { select: { campaignId: true } } } },
          delivery: { select: {
            engagement: { select: { buyerCompanyId: true } },
            qualifiedLead: { select: { snapshot: true, leadId: true } },
          } },
        },
      });
      const touch = directTouch ?? (thread?.touchId ? await tx.followupTouch.findFirst({
        where: { workspaceId, id: thread.touchId },
        select: {
          engagementId: true,
          draft: { select: { batch: { select: { campaignId: true } } } },
          delivery: { select: {
            engagement: { select: { buyerCompanyId: true } },
            qualifiedLead: { select: { snapshot: true, leadId: true } },
          } },
        },
      }) : null);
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
      const primary = reviewTarget ? routeRecipientReview({
        arf: Boolean(arf), dsn: Boolean(dsn), kind: baseKind,
        bodyKind: !arf && !dsn && baseKind !== 'REPLY' ? replyComplianceKind({ ...email, subject: null }) : baseKind,
        classification: baseClassification, senderVerified: verifiedSender, assessment,
      }) : null;
      const route = primary && reconcileReplyConflict(primary, email, assessment, {
        verifiedSender, linkedDelivery: Boolean(touch?.delivery),
        classification: baseClassification, truncated,
      });
      // B-R07：若来信仍处于截断状态（如超出 2MiB 上限、MIME 深度超限或邮局拒绝有界全文拉取）且可见前缀未触发明确停联，
      // 不得放行后续交接；转为可恢复的地址级待核（不写永久 OPT_OUT），待管理员核对原文后确认停联或解除恢复。
      const truncatedReview =
        truncated &&
        reviewTarget &&
        !dsn &&
        !arf &&
        !baseAutomatic &&
        !isPlainDeliveryNotice(email) &&
        !route?.review &&
        (route?.kind ?? baseKind) === 'REPLY' &&
        route?.suppress !== true
          ? {
              kind: 'REFUSAL' as const,
              company: false,
              legacyAction: 'NONE' as const,
              signals: [{ id: 'refusal.truncated_review', source: 'rule' as const, at: null }],
            }
          : null;
      const review = route?.review ?? truncatedReview;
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
        addressOnly: Boolean((review && !review.company) || assessment?.routing ||
          (kind === 'UNSUBSCRIBE' && !review?.company)),
        // S-108：明确全公司拒联（review.company === true）时整公司停发；普通回信仅停同一采购事项的同事草稿。
        companyWideStop: Boolean(review?.company),
        matterScope: {
          engagementId: touch?.engagementId ?? null,
          campaignId: draft.batch?.campaignId ?? touch?.draft?.batch?.campaignId ?? null,
          batchId: send.batchId,
        },
        ...(kind === 'BOUNCE' ? { hardBounce: Boolean(bounce?.hard) } : {}),
        ...(replyIntent ? { replyIntent } : {}),
        suppress: review ? route?.suppress === true : kind === 'UNSUBSCRIBE' || kind === 'COMPLAINT' ||
          (kind === 'BOUNCE' && Boolean(bounce?.hard)),
      };
      // 待核与发送交接共用回信停发锁，先于联系人锁取得，保持与发送侧一致的锁序。
      const advice = this.replyAdvice;
      const pendingMailbox = advice && opts.imap?.mailboxId && verifiedSender && reviewTarget &&
        touch?.delivery && !review && kind === 'REPLY' && !automatic && !truncated &&
        assessment?.excerpt && !assessment.excerptTruncated && !assessment.subjectOnly &&
        !isPlainDeliveryNotice(email) && (classification === 'UNKNOWN' || classification === 'NEGATIVE' ||
          classification === 'NEUTRAL') ? opts.imap.mailboxId : null;
      if (review || pendingMailbox) await lockOutreachReplyStop(tx, workspaceId);
      const { reply, consentChange, suppressionQueueId, manualUserSuppression, localProtectionPending } =
        await this.replies.recordInboundReply(actor, input, send.id, Boolean(opts.imap?.mailboxId),
          kind === 'REPLY' && classification === 'UNKNOWN' && !review && isPlainDeliveryNotice(email), protection, sendRecipientEmail);
      if (localProtectionPending) effects.push(async () => this.replies.warnLocalProtectionPending());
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
      if (advice && pendingMailbox && reviewTarget && assessment?.excerpt && messageId) {
        const start = await advice.enqueue(tx, workspaceId, reply.id, send.id, pendingMailbox,
          reviewTarget, assessment.excerpt, this.prisma);
        if (start) effects.push(start);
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
        const status = bounce?.status;
        const bounceClass = status?.startsWith('5.7.') || status === '554' ? 'policy'
          : bounce?.hard ? 'invalid_address'
          : status?.startsWith('4') ? 'temporary' : null;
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
      // Preserve a privacy request alongside a separate opt-out without
      // authorizing deletion or turning a privacy-only message into a sales lead.
      const privacyRequest = !baseAutomatic && !dsn && !arf && verifiedSender &&
        (classification === 'DELETION_REQUEST' || requestsDataDeletion(email));
      if (privacyRequest) {
        // Preserve the request even if the primary action was an opt-out and
        // the administrator later clears the notification.
        const action = 'outreach.reply.data_deletion_requested';
        const detail = { kind, classification };
        if (actor.kind === 'service') {
          await recordServiceAudit(tx, actor, action, reply.id, 'mailbox_ingest', detail);
        } else {
          await tx.auditLog.create({ data: {
            realm: 'tenant', actorId: actor.userId, workspaceId, action, target: reply.id, detail,
          } });
        }
        await tx.notification.create({ data: {
          workspaceId, type: 'outreach.reply.data_deletion', refId: reply.id,
          title: '收到资料删除请求，请核对原信并人工处理。系统未自动删除资料。',
          titleEn: 'Data deletion requested. Review the original reply and handle it manually. No data was automatically deleted.',
        } });
      }
      if (messageId && kind === 'REPLY' && !automatic && !privacyRequest) {
        await receivePurchaseMail(tx, workspaceId, messageId, verifiedSender && (!opts.imap || !!opts.imap.mailboxId), !opts.imap);
      }

      // B6：仅系统绑定邮箱收到、直接 In-Reply-To 引用该次出站、唯一地址一致且原件完整可核验的真人回信，
      // 可作为未知交接（UNCONFIRMED）人工回复的佐证；保留证据来源，不伪造 SMTP 250。
      // 远端引用、主题匹配、人工粘贴及自动通知绝不改变未知状态。
      if (
        actor.kind === 'service' &&
        opts.imap?.mailboxId &&
        mailbox &&
        keys &&
        thread &&
        thread.mailboxId === opts.imap.mailboxId &&
        thread.mailboxScope === keys.mailboxScope &&
        messageId &&
        primaryMatch.status === 'matched' &&
        primaryMatch.send.id === send.id &&
        draft.batch?.purpose === 'MANUAL_REPLY' &&
        email.inReplyTo !== null &&
        send.messageId !== null &&
        email.inReplyTo === send.messageId &&
        email.messageId !== null &&
        email.messageId !== send.messageId &&
        !truncated &&
        bytes.length <= MAX_RAW_EMAIL_BYTES &&
        !review &&
        !dsn &&
        !arf &&
        !baseAutomatic &&
        !isPlainDeliveryNotice(email) &&
        kind === 'REPLY' &&
        verifiedSender
      ) {
        await this.corroborateManualReplyIfVerified(
          tx, actor, workspaceId, send, draft.batch, email, reply.id, reply.receivedAt, messageId,
          sendRecipientEmail, opts.imap.accountAddress,
        );
      }
      // 仅服务态自动 IMAP 观测到的已绑定联系点退信才回写引擎联系点状态；
      // 手工粘贴入口与无联系点退信只在当前工作空间本地按精确地址停发，绝不触发跨租户全局抑制。
      if (kind === 'BOUNCE' && actor.kind === 'service' && draft.contactPointId) {
        await this.writeback.enqueueTx(tx, workspaceId, {
          contactPointId: draft.contactPointId, origin: { kind: 'reply', id: reply.id },
          event: bounce?.hard ? 'hard_bounce' : 'soft_bounce', messageId: externalId,
          smtpCode: bounce?.status, receivedAt: reply.receivedAt,
        });
      }
      if (actor.kind === 'user') effects.push(() => this.audit.record({
        realm: 'tenant', actorId: actor.userId, workspaceId,
        action: 'outreach.reply.ingested', target: reply.id, detail: { kind, saoId },
      }));
      return {
        outcome: kind, replyId: reply.id, contactRef: draft.contactRef,
        ...(kind === 'BOUNCE' ? { hardBounce: Boolean(bounce?.hard) } : {}),
        ...(saoId ? { saoId } : {}), ...(replyIntent ? { replyIntent } : {}),
        ...(referredEmails.length ? { referredEmails } : {}),
        ...(recipientReviewId ? { recipientReviewId } : {}),
        ...(truncated ? { truncated: true, truncationReasons } : {}),
      };
    });

    for (const publish of effects) await publish();
    return result;
  }

  private async corroborateManualReplyIfVerified(
    tx: Transaction,
    actor: FollowupServiceActor<'imap_ingest'>,
    workspaceId: string,
    send: { id: string; batchId: string; draftId: string; messageId: string | null; mailboxAddress: string },
    batchMeta: { purpose: string; manualReplyId: string | null; manualRequestId: string | null; manualSendId: string | null },
    email: ParsedEmail,
    replyId: string,
    receivedAt: Date,
    inboundMessageId: string,
    sendRecipientEmail: string,
    accountAddress: string,
  ): Promise<void> {
    if (batchMeta.purpose !== 'MANUAL_REPLY' || batchMeta.manualSendId !== send.id) return;
    // 严格校验唯一邮件头与地址：单 Message-ID / From / In-Reply-To / To，Reply-To 与 Sender 若存在须一致。
    const strict = manualReplyHeadersDetailed(email);
    if ('reason' in strict) return;
    if (strict.direct !== send.messageId) return;
    if (strict.to !== sendRecipientEmail.trim().toLowerCase()) return;
    const toValues = headerValues(email.headers, 'to');
    const toAddrs = addresses(toValues);
    const expectedFrom = singleAddress(send.mailboxAddress);
    if (!expectedFrom || singleAddress(accountAddress) !== expectedFrom) return;
    if (toValues.length !== 1 || toAddrs.length !== 1 || toAddrs[0] !== expectedFrom) return;

    await lockOutreachBatch(tx, workspaceId, send.batchId);
    const currentSend = await tx.outreachSend.findFirst({
      where: { workspaceId, id: send.id, batchId: send.batchId, draftId: send.draftId },
      select: { id: true, deliveryState: true, status: true, mailboxAddress: true, createdAt: true },
    });
    if (!currentSend || currentSend.deliveryState !== 'UNCONFIRMED') return;

    // 保留证据来源：不设置 smtpStatusCode = 250！
    const updated = await tx.outreachSend.updateMany({
      where: { workspaceId, id: send.id, deliveryState: 'UNCONFIRMED' },
      data: {
        deliveryState: 'ACCEPTED',
        status: 'SENT',
        sentAt: receivedAt,
        error: null,
        bounceType: null,
        smtpResponse: null,
      },
    });
    if (updated.count !== 1) return;

    await tx.outreachDraft.updateMany({
      where: { workspaceId, id: send.draftId, batchId: send.batchId, purpose: 'MANUAL_REPLY' },
      data: { status: 'SENT' },
    });
    await tx.outreachBatch.updateMany({
      where: { workspaceId, id: send.batchId, purpose: 'MANUAL_REPLY' },
      data: { status: 'SENT' },
    });
    await tx.outreachSendJob.updateMany({
      where: { workspaceId, batchId: send.batchId, draftId: send.draftId, purpose: 'MANUAL_REPLY', state: { not: 'CANCELLED' } },
      data: { state: 'DONE', claimToken: null, lastError: null },
    });

    if (this.mailboxes) {
      const box = await tx.outreachMailbox.findUnique({
        where: { workspaceId_address: { workspaceId, address: currentSend.mailboxAddress } },
        select: { id: true, workspaceId: true, domainId: true, lastSendAt: true },
      });
      if (box) {
        await this.mailboxes.recordSend(box, sendRecipientEmail.trim().toLowerCase(), currentSend.createdAt);
        if (box.lastSendAt && box.lastSendAt > currentSend.createdAt) {
          await tx.outreachMailbox.update({
            where: { id: box.id, workspaceId },
            data: { lastSendAt: box.lastSendAt },
          });
        }
      }
    }

    const detail = {
      sendId: send.id,
      draftId: send.draftId,
      replyId,
      inboundMessageId,
      evidenceSource: 'verified_direct_inbound_reply',
    };
    await tx.outreachBatchEvent.create({
      data: {
        workspaceId,
        batchId: send.batchId,
        type: 'MANUAL_REPLY_CORROBORATED_BY_INBOUND',
        actor: actor.principalId,
        detail: detail as Prisma.InputJsonValue,
      },
    });
    await recordServiceAudit(tx, actor, 'outreach.manual_reply.corroborated', send.id, 'mailbox_ingest', detail);

    // 同步收敛加密 OutreachManualReply 及动作回执（即使正式功能开关已关闭仍允许在途对账）。
    if (batchMeta.manualReplyId && this.crypto) {
      const [row] = await tx.$queryRaw<{ snapshot: string }[]>`
        SELECT snapshot FROM public.outreach_manual_reply
        WHERE workspace_id = ${workspaceId}::uuid AND reply_id = ${batchMeta.manualReplyId}::uuid
        FOR UPDATE
      `;
      if (row) {
        const snap = JSON.parse(
          this.crypto.decryptSecret(workspaceId, row.snapshot, 'manual/v1/' + batchMeta.manualReplyId),
        ) as ManualReplyState;
        if (snap.attempt && snap.attempt.envelope.sendId === send.id && snap.status === 'UNCONFIRMED') {
          snap.status = 'ACCEPTED';
          snap.attempt.phase = 'settled';
          snap.attempt.inboundId = '<' + strict.parentMessageId + '>';
          snap.reasonCode = null;
          const nextCipher = this.crypto.encryptSecret(
            workspaceId,
            JSON.stringify(snap),
            'manual/v1/' + batchMeta.manualReplyId,
          ).ciphertext;
          await tx.outreachManualReply.update({
            where: { workspaceId_replyId: { workspaceId, replyId: batchMeta.manualReplyId } },
            data: { snapshot: nextCipher },
          });
          if (batchMeta.manualRequestId) {
            const actRow = await tx.outreachManualReplyAction.findUnique({
              where: {
                workspaceId_replyId_requestId: {
                  workspaceId,
                  replyId: batchMeta.manualReplyId,
                  requestId: batchMeta.manualRequestId,
                },
              },
            });
            if (actRow) {
              const receipt = JSON.parse(
                this.crypto.decryptSecret(
                  workspaceId,
                  actRow.receipt,
                  'manual/action/' + batchMeta.manualReplyId + '/' + batchMeta.manualRequestId,
                ),
              ) as ManualReplyReceipt;
              receipt.view = { ...receipt.view, status: 'ACCEPTED', reasonCode: null };
              const nextReceipt = this.crypto.encryptSecret(
                workspaceId,
                JSON.stringify(receipt),
                'manual/action/' + batchMeta.manualReplyId + '/' + batchMeta.manualRequestId,
              ).ciphertext;
              await tx.outreachManualReplyAction.update({
                where: {
                  workspaceId_replyId_requestId: {
                    workspaceId,
                    replyId: batchMeta.manualReplyId,
                    requestId: batchMeta.manualRequestId,
                  },
                },
                data: { receipt: nextReceipt },
              });
            }
          }
        }
      }
    }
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

  private async detectOutboundHistory(
    tx: Transaction,
    workspaceId: string,
    email: ParsedEmail,
    effectiveSender: string | null,
    effectiveSenderKeys: readonly string[],
    candidates: readonly string[],
    unmatchedReason: string,
    inboundRefMatches: readonly InboundReferenceMatch[],
    ownMailboxes: readonly string[],
    followup: FollowupMailLinksService | undefined,
  ): Promise<{ hasOutboundEvidence: boolean; candidateSendIds: string[] }> {
    const candidateSendIds: string[] = [];
    const seenSendIds = new Set<string>();
    const addSendId = (id: string | null | undefined) => {
      if (!id || seenSendIds.has(id)) return;
      seenSendIds.add(id);
      candidateSendIds.push(id);
    };

    let hasOutboundEvidence =
      unmatchedReason !== 'NO_MESSAGE_ID' && unmatchedReason !== 'SEND_NOT_FOUND';

    // 1. 回复头命中已关联外发会话（linked / legacy_matched）时，直接提取该会话上的外发候选。
    const nonPendingRefThreadIds = [
      ...new Set(
        inboundRefMatches
          .filter((m) => m.thread && m.thread.claimState !== 'pending')
          .map((m) => m.thread!.id),
      ),
    ];
    if (nonPendingRefThreadIds.length > 0) {
      hasOutboundEvidence = true;
      const linkedOutbounds = await tx.followupMessage.findMany({
        where: {
          workspaceId,
          threadId: { in: nonPendingRefThreadIds },
          direction: 'outbound',
          erasedAt: null,
          sendId: { not: null },
        },
        orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }],
        take: 10,
        select: { sendId: true },
      });
      for (const row of linkedOutbounds) addSendId(row.sendId);
    }

    // 2. 不限信箱：检查回复头及正文引文中的 Message-ID 是否命中本空间任一外发记录。
    const bodyText = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
    const allRefIds = [...new Set([...candidates, ...extractBodyMessageIds(bodyText)])].slice(0, 60);
    if (allRefIds.length > 0) {
      const msgIdSends = await tx.outreachSend.findMany({
        where: {
          workspaceId,
          messageId: { in: allRefIds },
          OR: [{ deliveryState: { in: ['ACCEPTED', 'UNCONFIRMED'] } }, { status: 'SENT', deliveryState: null }],
        },
        orderBy: [{ sentAt: 'desc' }, { createdAt: 'desc' }],
        take: 10,
        select: { id: true },
      });
      if (msgIdSends.length > 0) {
        hasOutboundEvidence = true;
        for (const row of msgIdSends) addSendId(row.id);
      }
    }

    // 3. 不限信箱：通过出站地址盲索引检查是否给该精确地址发过信。
    if (followup && effectiveSenderKeys.length > 0) {
      const indexedOutbounds = await tx.followupMessage.findMany({
        where: {
          workspaceId,
          direction: 'outbound',
          erasedAt: null,
          sendId: { not: null },
          subjects: {
            some: {
              workspaceId,
              subjectKind: 'address',
              role: 'recipient',
              subjectId: { in: [...effectiveSenderKeys] },
            },
          },
        },
        orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }],
        take: 10,
        select: { sendId: true },
      });
      if (indexedOutbounds.length > 0) {
        hasOutboundEvidence = true;
        for (const row of indexedOutbounds) addSendId(row.sendId);
      }
    }

    // 4. 引文里提及我方外发信箱，或检查最近外发台账（覆盖无 followup_message 的历史外发与同公司企业域外发）。
    const quotedOurMailbox = bodyQuotesWorkspaceMailbox(bodyText, ownMailboxes);
    if (quotedOurMailbox) hasOutboundEvidence = true;

    const senderCorporateDomain = effectiveSender ? recipientDomain(effectiveSender) : null;
    if (effectiveSender || quotedOurMailbox) {
      const recentSends = await tx.outreachSend.findMany({
        where: {
          workspaceId,
          OR: [{ deliveryState: { in: ['ACCEPTED', 'UNCONFIRMED'] } }, { status: 'SENT', deliveryState: null }],
        },
        orderBy: [{ sentAt: 'desc' }, { createdAt: 'desc' }],
        take: OUTBOUND_HISTORY_SCAN_LIMIT,
        select: { id: true, draftId: true, recipientEmail: true },
      });

      const exactIds: string[] = [];
      const domainIds: string[] = [];
      for (const row of recentSends) {
        if (!effectiveSender) continue;
        let recipient: string;
        try {
          recipient = (
            this.crypto
              ? this.crypto.decryptField(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL)
              : row.recipientEmail
          )
            .trim()
            .toLowerCase();
        } catch {
          continue;
        }
        if (recipient === effectiveSender) {
          exactIds.push(row.id);
        } else if (senderCorporateDomain && recipientDomain(recipient) === senderCorporateDomain) {
          domainIds.push(row.id);
        }
      }
      if (exactIds.length > 0 || domainIds.length > 0) {
        hasOutboundEvidence = true;
        for (const id of exactIds) addSendId(id);
        for (const id of domainIds) addSendId(id);
      }

      // 若正文引用了我方发信信箱但尚未找到收件人候选，按主题兜底找候选外发。
      const normSubject = normalizeReplySubject(email.subject);
      if (quotedOurMailbox && candidateSendIds.length === 0 && normSubject.length >= 3 && recentSends.length > 0) {
        const draftIds = [...new Set(recentSends.map((s) => s.draftId))];
        const drafts = await tx.outreachDraft.findMany({
          where: { workspaceId, id: { in: draftIds } },
          select: { id: true, subject: true },
        });
        const matchingDraftIds = new Set(
          drafts.filter((d) => normalizeReplySubject(d.subject) === normSubject).map((d) => d.id),
        );
        for (const row of recentSends) {
          if (matchingDraftIds.has(row.draftId)) addSendId(row.id);
        }
      }
    }

    return { hasOutboundEvidence, candidateSendIds: candidateSendIds.slice(0, 5) };
  }

  private async resolvePureInboundThread(
    tx: Transaction,
    workspaceId: string,
    keys: InboundKeys,
    followup: FollowupMailLinksService,
    email: ParsedEmail,
    singleSenderCandidate: string | null,
    senderKeys: readonly string[],
    inboundRefMatches: readonly InboundReferenceMatch[],
    allowSenderSubjectFallback: boolean,
  ): Promise<{
    matchedThreadId: string | null;
    matchedBy: 'initial' | 'header_chain' | 'sender_subject' | 'sender_mismatch_isolated';
    headerRefMismatch: boolean;
    headerRefThreadId: string | null;
  }> {
    const senderKeySet = new Set(senderKeys);

    // 1. 优先按邮件头（In-Reply-To / References）归入既有待认领/纯入站会话，但严格核验实际发件地址一致，
    //    不同发件地址绝不静默串并；若引用的是已关联外发会话且为同一发件人，不误标为跨发件人隔离。
    if (inboundRefMatches.length > 0) {
      const sameSenderPendingThreadIds = new Set<string>();
      const otherSenderThreadIds = new Set<string>();

      for (const match of inboundRefMatches) {
        const thread = match.thread;
        if (!thread) continue;
        const attrOrigin = thread.attribution?.originKind ?? null;
        if (attrOrigin === 'unmatched_bounce' || attrOrigin === 'unmatched_complaint') {
          continue;
        }
        const attrKey = thread.attribution?.senderAddressKey ?? null;
        const msgSenderMatches = match.subjects.some((s) => senderKeySet.has(s.subjectId));
        const sameSender = Boolean(
          singleSenderCandidate &&
            senderKeySet.size > 0 &&
            (attrKey ? senderKeySet.has(attrKey) : msgSenderMatches),
        );
        if (thread.claimState !== 'pending') {
          // 引用的是已关联外发会话：仅在确实不是同一发件人时记为跨发件人隔离；同发件人按未关联外发回信处理。
          if (!sameSender) otherSenderThreadIds.add(thread.id);
          continue;
        }
        if (sameSender) sameSenderPendingThreadIds.add(thread.id);
        else otherSenderThreadIds.add(thread.id);
      }

      if (sameSenderPendingThreadIds.size === 1 && otherSenderThreadIds.size === 0) {
        return {
          matchedThreadId: [...sameSenderPendingThreadIds][0]!,
          matchedBy: 'header_chain',
          headerRefMismatch: false,
          headerRefThreadId: null,
        };
      }
      if (sameSenderPendingThreadIds.size === 1 && keys.inboundInReplyToKey) {
        const soleSameThreadId = [...sameSenderPendingThreadIds][0]!;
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

    // 2. 回复链断掉（无命中回复头）：仅在非共用/转发个人地址 + 精确发件地址 + 归一化主题一致且 30 天内唯一会话时续接。
    //    共用地址（网站表单、B2B 平台、通用收件箱、多 Reply-To 转发、批量头）关闭此层，绝不串单。
    const normInbound = normalizeReplySubject(email.subject);
    if (!allowSenderSubjectFallback || !singleSenderCandidate || !senderKeys.length || normInbound.length < 3) {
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
        thread: {
          claimState: 'pending',
          OR: [
            { attribution: { is: null } },
            {
              attribution: {
                isSharedSender: false,
                originKind: { notIn: ['unmatched_bounce', 'unmatched_complaint'] },
              },
            },
          ],
        },
        OR: [
          {
            thread: {
              attribution: {
                senderAddressKey: { in: [...senderKeys] },
                isSharedSender: false,
              },
            },
          },
          {
            thread: { attribution: { is: null } },
            subjects: {
              some: {
                workspaceId,
                subjectKind: 'address',
                role: 'sender',
                subjectId: { in: [...senderKeys] },
              },
            },
          },
        ],
      },
      orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }],
      take: FALLBACK_INDEX_SCAN_LIMIT + 1,
      select: {
        threadId: true,
        encryptedPendingContent: true,
        thread: { select: { attribution: { select: { senderAddressKey: true, isSharedSender: true } } } },
      },
    });

    // 截断的候选集不能证明主题在同一发件人的历史来信中唯一。
    if (recentSameSender.length > FALLBACK_INDEX_SCAN_LIMIT) {
      return { matchedThreadId: null, matchedBy: 'initial', headerRefMismatch: false, headerRefThreadId: null };
    }
    const matchingThreadIds = new Set<string>();
    for (const row of recentSameSender) {
      if (!row.threadId) continue;
      if (row.thread?.attribution?.isSharedSender) continue;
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
   * 仅当实际发件人是唯一的个人地址（非共用/转发/职能地址）且本空间已有明确人工归属（sales_manual）
   * 指向唯一客户/线索时，后续新开会话才沿用归属并写审计；存在冲突、共用地址或无人工归属时保守保持待归属。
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
    assignedByUserId: string | null;
    inheritedFromThreadId: string;
  } | null> {
    if (!senderKeys.length) return null;
    const rows = await tx.followupThreadAttribution.findMany({
      where: {
        workspaceId,
        senderAddressKey: { in: [...senderKeys] },
        isSharedSender: false,
        assignedVia: 'sales_manual',
        targetKind: { not: 'unassigned' },
      },
      orderBy: [{ updatedAt: 'desc' }, { threadId: 'desc' }],
      take: INHERITED_ATTRIBUTION_SCAN_LIMIT + 1,
      select: {
        threadId: true,
        targetKind: true,
        qualifiedLeadId: true,
        leadId: true,
        buyerCompanyId: true,
        purchaseBuyerId: true,
        customerLabel: true,
        assignedByUserId: true,
      },
    });
    // 存在未核对的历史绑定时，不把最近一页的相同归属自动沿用到新来信。
    if (!rows.length || rows.length > INHERITED_ATTRIBUTION_SCAN_LIMIT) return null;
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
      assignedByUserId: chosen.assignedByUserId,
      inheritedFromThreadId: chosen.threadId,
    };
  }

  /** 纯入站明确退订：按 12-15 口径对精确地址在本空间永久停发（服务身份走持久同步队列，用户手工走可撤回偏好停发）。 */
  private async enqueueInboundWorkspaceUnsubscribeTx(
    tx: Transaction,
    actor: OutreachActor<'imap_ingest'>,
    recipientEmail: string,
    effects: PostCommit,
  ): Promise<string | null> {
    const canonical = canonicalizeSuppressionChannel('email', recipientEmail);
    if (!canonical) return null;
    if (actor.kind === 'service') {
      let queueId: string | null = null;
      if (this.globalSuppression) {
        queueId = await this.globalSuppression.enqueueWorkspaceSuppressionTx(
          tx,
          actor.workspaceId,
          canonical,
          'unsubscribe',
          'gain-saas:unsubscribe',
        );
      } else if (this.crypto?.enabled) {
        const recipientSecret = this.crypto.encryptField(
          actor.workspaceId,
          canonical,
          OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
        );
        const [queued] = await tx.$queryRaw<Array<{ id: string | null }>>`
          SELECT public.app_enqueue_workspace_suppression(
            ${recipientSecret}::text,
            'unsubscribe'::text,
            'gain-saas:unsubscribe'::text
          ) AS id
        `;
        queueId = queued?.id ?? null;
      }
      if (queueId) {
        effects.push(() => this.replies.syncQueuedSuppression(queueId!));
      }
      return queueId;
    }
    effects.push(() =>
      this.replies.syncManualUserSuppression(
        { workspaceId: actor.workspaceId, userId: actor.userId, role: actor.role },
        canonical,
      ),
    );
    return null;
  }

  private async unmatched(
    tx: Transaction,
    actor: OutreachActor<'imap_ingest'>,
    protection: Awaited<ReturnType<typeof prepareLocalSuppressionWrite>>,
    externalId: string,
    email: ParsedEmail,
    opts: IngestOptions,
    keys: InboundKeys | undefined,
    followup: FollowupMailLinksService | undefined,
    reason: string,
    inboundRefMatches: readonly InboundReferenceMatch[] = [],
    candidates: readonly string[] = [],
    effects: PostCommit = [],
    hasDsn = false,
    hasArf = false,
  ): Promise<OutreachIngestOutcome> {
    // A shared legacy mailbox cannot assign an ambiguous message to a tenant.
    if (opts.imap && !opts.imap.mailboxId) return { outcome: 'UNMATCHED', reason };
    const people = participants(email, []);
    const fromAddresses = people.filter((p) => p.role === 'sender').map((p) => p.email);
    const replyToAddresses = addresses(headerValues(email.headers, 'reply-to'));
    const rawFrom = fromAddresses.length === 1 ? fromAddresses[0]! : null;
    const rawReplyTo = replyToAddresses.length === 1 ? replyToAddresses[0]! : null;

    const [workspaceMailboxes, workspaceDomains] = await Promise.all([
      tx.outreachMailbox.findMany({
        where: { workspaceId: actor.workspaceId },
        select: { address: true },
        take: 50,
      }),
      tx.outreachDomain.findMany({
        where: { workspaceId: actor.workspaceId },
        select: { domain: true },
        take: 50,
      }),
    ]);
    const ownMailboxSet = new Set<string>(
      [
        ...workspaceMailboxes.map((m) => m.address.trim().toLowerCase()),
        ...(opts.imap?.accountAddress ? [opts.imap.accountAddress.trim().toLowerCase()] : []),
      ].filter(Boolean),
    );
    const ownDomainSet = new Set<string>(
      [
        ...workspaceDomains.map((d) => d.domain.trim().toLowerCase()),
        ...[...ownMailboxSet].map((addr) => emailDomainOf(addr)).filter((d): d is string => Boolean(d)),
      ].filter(Boolean),
    );

    const hasDistinctReplyTo = Boolean(rawReplyTo && rawReplyTo !== rawFrom && !ownMailboxSet.has(rawReplyTo));
    const singleSenderCandidate = hasDistinctReplyTo
      ? rawReplyTo!
      : rawFrom && !ownMailboxSet.has(rawFrom)
        ? rawFrom
        : null;
    const relayFromEmail = hasDistinctReplyTo ? rawFrom : null;
    const senderName = hasDistinctReplyTo
      ? extractSenderDisplayName(headerValues(email.headers, 'reply-to')[0], singleSenderCandidate)
      : extractSenderDisplayName(email.from, singleSenderCandidate);

    const excerptSource = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
    const automatic = isAutoReplyOrOoo(email);
    const isBounce = hasDsn || isPlainDeliveryNotice(email);
    const complianceKind = hasArf ? 'COMPLAINT' : isBounce ? 'BOUNCE' : replyComplianceKind(email);
    const intentAnalysis = complianceKind === 'REPLY'
      ? classifyReplyIntent(
          email,
          [singleSenderCandidate, rawFrom].filter((v): v is string => Boolean(v)),
          { mailboxAddress: opts.imap?.accountAddress },
        )
      : null;
    const displayClassification = complianceKind === 'REPLY' && automatic
      ? 'OUT_OF_OFFICE'
      : intentAnalysis?.classification ?? 'UNKNOWN';
    const displayIntent = intentAnalysis && intentAnalysis.intent !== 'NONE' ? intentAnalysis.intent : null;

    let messageId: string | undefined;
    let threadId: string | undefined;
    let resolvedOriginKind: UnmatchedOriginKind = hasArf
      ? 'unmatched_complaint'
      : isBounce
        ? 'unmatched_bounce'
        : 'offsite_first_inquiry';

    const fromAddressKey = rawFrom && followup ? followup.primaryAddressKey(actor.workspaceId, rawFrom) : null;
    const senderAddressKey =
      !isBounce && !hasArf && singleSenderCandidate && followup
        ? followup.primaryAddressKey(actor.workspaceId, singleSenderCandidate)
        : null;
    const effectiveSenderKeys =
      !isBounce && !hasArf && singleSenderCandidate && followup
        ? followup.addressKeys(actor.workspaceId, singleSenderCandidate)
        : [];

    // 检测同一 From 地址是否曾对应多个不同的实际发件人（Reply-To），若曾见过则判定为共用转发地址。
    let fromSeenMultipleReplyTos = false;
    if (fromAddressKey && !isBounce && !hasArf) {
      const priorForFrom = await tx.followupThreadAttribution.findMany({
        where: {
          workspaceId: actor.workspaceId,
          fromAddressKey,
          senderAddressKey: { not: null },
        },
        select: { senderAddressKey: true },
        take: 25,
      });
      const distinctEffective = new Set<string>(
        priorForFrom.map((row) => row.senderAddressKey).filter((k): k is string => Boolean(k)),
      );
      if (senderAddressKey) distinctEffective.add(senderAddressKey);
      if (distinctEffective.size > 1) {
        fromSeenMultipleReplyTos = true;
        // 若此前该 From 曾无 Reply-To 入库过普通会话，一并补标为共用地址，阻断后续继承扩散。
        await tx.followupThreadAttribution.updateMany({
          where: {
            workspaceId: actor.workspaceId,
            senderAddressKey: fromAddressKey,
            isSharedSender: false,
          },
          data: { isSharedSender: true },
        });
      }
    }

    const bulkHeader = hasBulkOrAutomatedRelayHeaders(email);
    const fromOwnDomain = Boolean(rawFrom && ownDomainSet.has(emailDomainOf(rawFrom) ?? ''));
    const effectiveOwnDomain = Boolean(
      singleSenderCandidate && ownDomainSet.has(emailDomainOf(singleSenderCandidate) ?? ''),
    );
    const fromIsShared = Boolean(
      !rawFrom ||
        isRoleOrSharedAddress(rawFrom) ||
        fromOwnDomain ||
        bulkHeader ||
        fromSeenMultipleReplyTos ||
        hasDistinctReplyTo,
    );
    const effectiveSenderIsShared = Boolean(
      !singleSenderCandidate ||
        isRoleOrSharedAddress(singleSenderCandidate) ||
        effectiveOwnDomain ||
        bulkHeader ||
        (!hasDistinctReplyTo && fromIsShared),
    );
    const sharedSenderReason = bulkHeader
      ? 'bulk_or_auto_header'
      : fromSeenMultipleReplyTos
        ? 'multiple_reply_to_on_from'
        : effectiveOwnDomain || fromOwnDomain
          ? 'workspace_own_domain'
          : isRoleOrSharedAddress(singleSenderCandidate)
            ? 'role_or_generic_address'
            : hasDistinctReplyTo
              ? 'relay_with_reply_to'
              : fromIsShared
                ? 'shared_relay_from'
                : null;

    // 明确退订（非退信、非投诉、非共用/职能地址）：对精确发件地址在本空间永久停发。
    const suppressionAddress = !isBounce && !hasArf && complianceKind === 'UNSUBSCRIBE' && !effectiveSenderIsShared
      ? normalizeReviewAddress(singleSenderCandidate) : null;
    if (suppressionAddress) await lockOutreachReplyStop(tx, actor.workspaceId);

    let outboundCandidates: string[] = [];
    if (!isBounce && !hasArf) {
      const outboundCheck = await this.detectOutboundHistory(
        tx,
        actor.workspaceId,
        email,
        singleSenderCandidate,
        effectiveSenderKeys,
        candidates,
        reason,
        inboundRefMatches,
        [...ownMailboxSet],
        followup,
      );
      if (outboundCheck.hasOutboundEvidence) {
        resolvedOriginKind = 'possible_outbound_reply';
        outboundCandidates = outboundCheck.candidateSendIds;
      }
    }

    if (keys && followup) {
      const allowSenderSubject = !isBounce && !hasArf && !effectiveSenderIsShared && !fromIsShared;
      const resolved = isBounce || hasArf
        ? {
            matchedThreadId: null,
            matchedBy: 'initial' as const,
            headerRefMismatch: false,
            headerRefThreadId: null,
          }
        : await this.resolvePureInboundThread(
            tx,
            actor.workspaceId,
            keys,
            followup,
            email,
            singleSenderCandidate,
            effectiveSenderKeys,
            inboundRefMatches,
            allowSenderSubject,
          );

      const pendingPayload = JSON.stringify({
        from: singleSenderCandidate ? [singleSenderCandidate] : fromAddresses,
        ...(relayFromEmail ? { relayFrom: relayFromEmail } : {}),
        ...(senderName ? { fromName: senderName } : {}),
        subject: email.subject?.slice(0, 300) ?? null,
        excerpt: excerptSource.slice(0, 4000),
        kind: complianceKind,
        classification: displayClassification,
        ...(displayIntent ? { replyIntent: displayIntent } : {}),
        ...(suppressionAddress ? { workspaceSuppressed: true } : {}),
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

      const metaCiphertext = followup.encryptThreadMeta(actor.workspaceId, {
        senderEmail: singleSenderCandidate ?? rawFrom ?? null,
        senderName,
        relayFromEmail,
        initialSubject: email.subject?.slice(0, 300) ?? null,
        headerRefMismatch: resolved.headerRefMismatch,
        headerRefThreadId: resolved.headerRefThreadId,
        candidateSendIds: outboundCandidates,
        unmatchedReason: reason,
        sharedSenderReason,
      });
      const now = new Date();
      if (resolved.matchedThreadId) {
        const existingAttr = await tx.followupThreadAttribution.findUnique({
          where: { workspaceId_threadId: { workspaceId: actor.workspaceId, threadId } },
          select: {
            threadId: true,
            originKind: true,
            senderAddressKey: true,
            fromAddressKey: true,
            encryptedMeta: true,
          },
        });
        if (existingAttr) {
          const prevMeta = followup.decryptThreadMeta(actor.workspaceId, existingAttr.encryptedMeta) ?? {};
          const prevCandidates = Array.isArray(prevMeta.candidateSendIds)
            ? prevMeta.candidateSendIds.filter((v): v is string => typeof v === 'string')
            : [];
          const mergedCandidates = [...new Set([...outboundCandidates, ...prevCandidates])].slice(0, 5);
          const nextOriginKind =
            existingAttr.originKind === 'offsite_first_inquiry' && resolvedOriginKind === 'possible_outbound_reply'
              ? 'possible_outbound_reply'
              : existingAttr.originKind;
          const nextMetaCiphertext =
            !existingAttr.encryptedMeta || mergedCandidates.length !== prevCandidates.length
              ? followup.encryptThreadMeta(actor.workspaceId, {
                  ...prevMeta,
                  senderEmail: prevMeta.senderEmail ?? singleSenderCandidate ?? rawFrom ?? null,
                  senderName: prevMeta.senderName ?? senderName,
                  relayFromEmail: prevMeta.relayFromEmail ?? relayFromEmail,
                  initialSubject: prevMeta.initialSubject ?? (email.subject?.slice(0, 300) ?? null),
                  candidateSendIds: mergedCandidates,
                })
              : undefined;
          await tx.followupThreadAttribution.update({
            where: { workspaceId_threadId: { workspaceId: actor.workspaceId, threadId } },
            data: {
              originKind: nextOriginKind,
              lastMessageAt: now,
              updatedAt: now,
              ...(!existingAttr.senderAddressKey && senderAddressKey ? { senderAddressKey } : {}),
              ...(!existingAttr.fromAddressKey && fromAddressKey ? { fromAddressKey } : {}),
              ...(nextMetaCiphertext ? { encryptedMeta: nextMetaCiphertext } : {}),
            },
          });
        } else {
          await tx.followupThreadAttribution.create({
            data: {
              workspaceId: actor.workspaceId,
              threadId,
              originKind: 'legacy_pending',
              targetKind: 'unassigned',
              senderAddressKey,
              fromAddressKey,
              isSharedSender: effectiveSenderIsShared,
              encryptedMeta: metaCiphertext,
              assignedVia: 'auto_inbound',
              lastMessageAt: now,
            },
          });
        }
      } else {
        const allowInherit =
          !isBounce &&
          !hasArf &&
          !effectiveSenderIsShared &&
          !fromIsShared &&
          (resolvedOriginKind === 'offsite_first_inquiry' || resolvedOriginKind === 'possible_outbound_reply');
        const inherited = allowInherit
          ? await this.resolveInheritedSenderAttribution(tx, actor.workspaceId, effectiveSenderKeys)
          : null;
        await tx.followupThreadAttribution.create({
          data: {
            workspaceId: actor.workspaceId,
            threadId,
            originKind: resolvedOriginKind,
            targetKind: inherited?.targetKind ?? 'unassigned',
            qualifiedLeadId: inherited?.qualifiedLeadId ?? null,
            leadId: inherited?.leadId ?? null,
            buyerCompanyId: inherited?.buyerCompanyId ?? null,
            purchaseBuyerId: inherited?.purchaseBuyerId ?? null,
            customerLabel: inherited?.customerLabel ?? null,
            senderAddressKey,
            fromAddressKey,
            isSharedSender: effectiveSenderIsShared || isBounce || hasArf,
            encryptedMeta: metaCiphertext,
            assignedVia: inherited ? 'inherited_sender' : 'auto_inbound',
            assignedByUserId: inherited?.assignedByUserId ?? null,
            assignedAt: inherited ? now : null,
            inheritedFromThreadId: inherited?.inheritedFromThreadId ?? null,
            lastMessageAt: now,
          },
        });
        if (inherited) {
          const flatAuditDetail = {
            originKind: resolvedOriginKind,
            previousTargetKind: 'unassigned',
            previousCustomerLabel: null,
            nextTargetKind: inherited.targetKind,
            nextCustomerLabel: inherited.customerLabel,
            qualifiedLeadId: inherited.qualifiedLeadId,
            leadId: inherited.leadId,
            buyerCompanyId: inherited.buyerCompanyId,
            purchaseBuyerId: inherited.purchaseBuyerId,
            inheritedFromThreadId: inherited.inheritedFromThreadId,
            version: 1,
          };
          if (actor.kind === 'service') {
            await recordServiceAudit(
              tx,
              actor,
              'outreach.inbound_thread.inherited',
              threadId,
              '精确个人发件地址自动沿用既有唯一人工归属',
              flatAuditDetail,
            );
          } else {
            await tx.auditLog.create({
              data: {
                realm: 'tenant',
                actorId: actor.userId,
                workspaceId: actor.workspaceId,
                action: 'outreach.inbound_thread.inherited',
                target: threadId,
                detail: {
                  ...flatAuditDetail,
                  reason: '精确个人发件地址自动沿用既有唯一人工归属',
                } as Prisma.InputJsonValue,
              },
            });
          }
        }
      }
    }

    let suppressionQueueId: string | null = null;
    if (suppressionAddress) {
      // Legacy ingest without an archive still needs the same source key on redelivery.
      const sourceType = 'pure_inbound_unsubscribe';
      const digest = createHash('sha256').update(JSON.stringify([actor.workspaceId, externalId])).digest('hex');
      const sourceEventId = messageId ??
        `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
      const purpose = 'OUTREACH';
      const key = { workspaceId: actor.workspaceId, sourceType, sourceEventId, purpose, targetOrdinal: 0, channel: 'email' };
      const prior = messageId ? null : await tx.outreachLocalSuppressionFact.findFirst({
        where: key, select: { effectiveFrom: true },
      }) ?? await tx.outreachLocalSuppressionHold.findFirst({
        where: key, orderBy: { createdAt: 'asc' }, select: { effectiveFrom: true },
      });
      suppressionQueueId = await this.enqueueInboundWorkspaceUnsubscribeTx(tx, actor, suppressionAddress, effects);
      const recorded = await protection.record({
        purpose, sourceType, sourceEventId, targetOrdinal: 0, effectiveFrom: prior?.effectiveFrom ?? new Date(),
        signal: actor.kind === 'service' ? 'unsubscribe' : 'recipient_request', address: suppressionAddress,
        syncState: suppressionQueueId ? 'PENDING' : 'LOCAL_ONLY',
      });
      if (recorded.status === 'HELD_PENDING_REVIEW') {
        effects.push(async () => this.logger.warn('OUTREACH_INGEST_LOCAL_PROTECTION_PENDING_REVIEW'));
      }
    }

    if (suppressionAddress && threadId) {
      const supDetail = {
        originKind: resolvedOriginKind,
        messageId: messageId ?? null,
        suppressionQueueId,
        reason: 'pure_inbound_explicit_unsubscribe',
      };
      if (actor.kind === 'service') {
        await recordServiceAudit(
          tx,
          actor,
          'outreach.inbound_thread.suppressed',
          threadId,
          'explicit_unsubscribe',
          supDetail,
        );
      } else {
        await tx.auditLog.create({
          data: {
            realm: 'tenant',
            actorId: actor.userId,
            workspaceId: actor.workspaceId,
            action: 'outreach.inbound_thread.suppressed',
            target: threadId,
            detail: supDetail as Prisma.InputJsonValue,
          },
        });
      }
    }

    if (messageId && !automatic && complianceKind === 'REPLY' && !isBounce && !hasArf) {
      const purchaseMode =
        resolvedOriginKind === 'possible_outbound_reply'
          ? 'possible_outbound_reply'
          : 'offsite_first_inquiry';
      await receivePurchaseMail(
        tx,
        actor.workspaceId,
        messageId,
        Boolean(singleSenderCandidate && opts.imap?.mailboxId),
        !opts.imap,
        purchaseMode,
      );
    }
    if (messageId && actor.kind === 'service') {
      await recordServiceAudit(tx, actor, 'outreach.imap.unmatched', messageId, reason, {
        ...(threadId ? { threadId } : {}),
        originKind: resolvedOriginKind,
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
