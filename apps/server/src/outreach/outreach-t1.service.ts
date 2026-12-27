import {
  BadRequestException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveMx, resolveTxt } from 'node:dns/promises';
import {
  canonicalizeSuppressionChannel,
  evaluateDomainDnsAdvice,
  maskEmailLocalPart,
  normalizePhoneDigits,
  planT1FollowUpSequence,
  type ChannelSuppressionStatus,
  type DomainDnsAdviceResult,
  type T0ConsentState,
  type T1FollowUpSequencePlan,
} from '@gain-saas/shared';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { heldBounceAddressKeys, heldReviewDrafts, reviewAddressKey, ADDRESS_BLOCKING } from './outreach-recipient-review.store.js';
import {
  OUTREACH_DNC_CHECKER,
  type OutreachTenant,
} from './outreach-consent.service.js';
import {
  dncChannelKey,
  localEmailSuppression,
  type DncChannelCheckInput,
  type DncChannelCheckResult,
  type OutreachDncChecker,
} from './outreach-dnc.checker.js';
import {
  dnsRecordTemplate,
  inspectSenderDomain,
  type DnsResolver,
  type DomainDnsReport,
} from './outreach-domain-dns.js';
import { normalizeCountry } from './outreach-jurisdiction.js';
import { answeredSequenceIds } from './sent-followup.js';
import { OutreachSendGate } from './outreach-send.gate.js';
import { OutreachSendService } from './outreach-send.service.js';

export const OUTREACH_DNS_RESOLVER = Symbol('OUTREACH_DNS_RESOLVER');

export const NODE_DNS_RESOLVER: DnsResolver = {
  resolveTxt: (name) => resolveTxt(name),
  resolveMx: (name) => resolveMx(name),
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DKIM_SELECTOR_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const RESERVED_TLDS = new Set(['local', 'internal', 'localhost', 'arpa', 'lan', 'home']);
const SEQUENCE_ACTION = 'outreach.t1.sequence';

function isValidEmailAddress(email: string): boolean {
  if (!email || email.length > 320 || /\s/.test(email)) return false;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return false;
  const domain = email.slice(at + 1);
  if (!domain || domain.startsWith('.') || domain.endsWith('.')) return false;
  const labels = domain.split('.');
  return labels.length >= 2 && labels.every((label) => label.length > 0 && label.length <= 63);
}

function isValidPublicDomain(domain: string): boolean {
  if (!domain || domain.length > 253 || IPV4_RE.test(domain)) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? '';
  if (RESERVED_TLDS.has(tld)) return false;
  return labels.every((label) => DOMAIN_LABEL_RE.test(label));
}

function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}

/** 待核或已确认拒联的地址在本空间受限；与 T0 检查的 `tenant:recipient_review` 同源。 */
const RECIPIENT_REVIEW_EMAIL_STATUS: ChannelSuppressionStatus = {
  suppressed: true,
  reason: 'recipient_review',
  actorId: null,
  suppressedAt: null,
  revocable: false,
  scope: 'workspace',
};

/**
 * 地址受限时停止全部轮次。已有停止原因（禁联、退订、回信、法域等）照原样显示，
 * 只有原本会排期的序列才以禁联类原因停止，避免待核覆盖既有停联提示。
 */
function planWithRecipientReview(
  input: Parameters<typeof planT1FollowUpSequence>[0],
  held: boolean,
  answeredExternally = false,
): T1FollowUpSequencePlan {
  const plan = planT1FollowUpSequence(input);
  if (plan.stopped) return plan;
  if (held) return planT1FollowUpSequence({ ...input, suppressed: true });
  // A verified outbound reply proves the underlying inbound was handled even
  // when that inbound is no longer in the 20 most recent events.
  if (answeredExternally) return planT1FollowUpSequence({ ...input, events: [{ kind: 'REPLY' }] });
  return plan;
}

export interface OutreachT1Readiness {
  sendEnabled: boolean;
  shadowMode: boolean;
  smtpConfigured: boolean;
  fromDomain: string | null;
}

export interface OutreachDomainDnsCheckResult {
  report: DomainDnsReport;
  advice: DomainDnsAdviceResult;
  template: string;
}

export interface PlanT1SequenceInput {
  contactRef: string;
  recipientEmail: string;
  phone?: string | null;
  whatsappUrl?: string | null;
  companyName?: string | null;
  contactName?: string | null;
  nameDerivedPendingReview?: boolean;
  countryCode: string;
  subject: string;
  body: string;
  rounds?: number;
  startAt?: string;
}

export interface SavedT1SequenceView {
  id: string;
  contactRef: string;
  recipientMasked: string;
  recipientReviewStopped?: boolean;
  companyName: string | null;
  countryCode: string;
  subject: string;
  createdAt: string;
  plan: T1FollowUpSequencePlan;
  blockedOtherChannels?: Array<'phone' | 'whatsapp'>;
  channelSuppressions?: {
    email: ChannelSuppressionStatus | null;
    phone: ChannelSuppressionStatus | null;
    whatsapp: ChannelSuppressionStatus | null;
  };
}

/**
 * Phase 3 Track 3C — T1 完整外联服务层（零 schema 迁移，全部读写经 withWorkspace 守卫）：
 * 1. 发信通道就绪态只读检查（绝不回传 SMTP 凭据）；
 * 2. 发信域 SPF / DKIM / DMARC / MX 实时 DNS 体检（注入 Node dns/promises，单测 mock）；
 * 3. 2–4 轮自动跟进序列规划与实时硬终止重算（需接手的回信 / OPT_OUT / BOUNCE / SUPPRESSED / D3 立即停）；
 */
@Injectable()
export class OutreachT1Service {
  private readonly dns: DnsResolver;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gate: OutreachSendGate,
    private readonly sends: OutreachSendService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(OUTREACH_DNC_CHECKER) private readonly dnc: OutreachDncChecker,
    @Optional() @Inject(OUTREACH_DNS_RESOLVER) dnsResolver?: DnsResolver,
    @Optional() private readonly crypto?: PiiCryptoService,
  ) {
    this.dns = dnsResolver ?? NODE_DNS_RESOLVER;
  }

  getReadiness(): OutreachT1Readiness {
    const fromAddr = (this.config.OUTREACH_SMTP_FROM_ADDRESS ?? '').trim();
    const fromDomain = fromAddr.includes('@') ? fromAddr.split('@')[1]!.toLowerCase() : null;
    return {
      sendEnabled: this.gate.enabled(),
      shadowMode: this.sends.isShadowMode(),
      smtpConfigured: Boolean(
        (this.config.OUTREACH_SMTP_HOST ?? '').trim() && fromAddr,
      ),
      fromDomain,
    };
  }

  async checkDomainDns(
    rawDomain: string,
    rawSelector?: string,
  ): Promise<OutreachDomainDnsCheckResult> {
    let domain = rawDomain.trim().toLowerCase();
    while (domain.endsWith('.')) domain = domain.slice(0, -1);
    if (!isValidPublicDomain(domain)) {
      invalid('VALIDATION_ERROR', '请输入合法的公网发信域名（例如 mail.example.com）');
    }
    const selector = rawSelector?.trim() ?? '';
    if (selector && !DKIM_SELECTOR_RE.test(selector)) {
      invalid('VALIDATION_ERROR', 'DKIM selector 格式不合法');
    }
    const report = await inspectSenderDomain(domain, this.dns, { dkimSelector: selector });
    const advice = evaluateDomainDnsAdvice(report);
    const template = dnsRecordTemplate(domain, { dkimSelector: selector });
    return { report, advice, template };
  }

  /**
   * S-95：为 BOUNCE 回复识别已确认的软退信（bounce_temporary / soft_bounce），
   * 硬退或未确认类型的退信保持 HARD（永久停发）。
   */
  private async resolveSoftBounceReplyIds(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    replies: ReadonlyArray<{ id: string; kind: string; followupMessage?: { id: string } | null }>,
  ): Promise<Set<string>> {
    const bounceReplies = replies.filter((r) => r.kind === 'BOUNCE');
    if (bounceReplies.length === 0) return new Set();
    const bounceIds = bounceReplies.map((r) => r.id);
    const msgIdToReplyId = new Map<string, string>();
    for (const r of bounceReplies) {
      if (r.followupMessage?.id) msgIdToReplyId.set(r.followupMessage.id, r.id);
    }
    const [writebacks, outcomes] = await Promise.all([
      tx.outreachBounceWriteback.findMany({
        where: { workspaceId, originKind: 'reply', originId: { in: bounceIds } },
        select: { originId: true, event: true },
      }),
      tx.followupOutcomeEvent.findMany({
        where: {
          workspaceId,
          OR: [
            { originKind: 'reply', originId: { in: bounceIds } },
            ...(msgIdToReplyId.size > 0
              ? [{ originKind: 'inbound_message', originId: { in: [...msgIdToReplyId.keys()] } }]
              : []),
          ],
        },
        select: { originKind: true, originId: true, eventType: true, details: true },
      }),
    ]);
    const confirmedSoft = new Set<string>();
    const confirmedHard = new Set<string>();
    for (const wb of writebacks) {
      if (!wb.originId) continue;
      if (wb.event === 'soft_bounce') confirmedSoft.add(wb.originId);
      else if (wb.event === 'hard_bounce') confirmedHard.add(wb.originId);
    }
    for (const ev of outcomes) {
      const replyId =
        ev.originKind === 'reply'
          ? ev.originId
          : ev.originKind === 'inbound_message' && ev.originId
            ? msgIdToReplyId.get(ev.originId) ?? null
            : null;
      if (!replyId) continue;
      const bounceClass =
        ev.details && typeof ev.details === 'object' && !Array.isArray(ev.details)
          ? (ev.details as { bounceClass?: unknown }).bounceClass
          : null;
      if (ev.eventType === 'bounce_temporary' && bounceClass === 'temporary') {
        confirmedSoft.add(replyId);
      } else if (ev.eventType === 'bounce_invalid_address' || ev.eventType === 'bounce_policy') {
        confirmedHard.add(replyId);
      }
    }
    for (const id of confirmedHard) confirmedSoft.delete(id);
    return confirmedSoft;
  }

  async planSequence(
    tenant: OutreachTenant,
    input: PlanT1SequenceInput,
  ): Promise<SavedT1SequenceView> {
    if (!UUID_RE.test(input.contactRef)) invalid('VALIDATION_ERROR', 'contactRef must be a UUID');
    const recipientEmail = input.recipientEmail.trim().toLowerCase();
    if (!isValidEmailAddress(recipientEmail)) {
      invalid('VALIDATION_ERROR', '收件邮箱不合法');
    }
    const countryCode = normalizeCountry(input.countryCode);
    if (!countryCode) {
      invalid('VALIDATION_ERROR', 'countryCode 必须是 ISO 3166-1 两位国家代码');
    }
    const subject = input.subject.trim();
    const body = input.body.trim();
    if (!subject || subject.length > 300 || !body || body.length > 20_000) {
      invalid('VALIDATION_ERROR', '主题与正文必填且须在长度限制内');
    }
    const rounds = Math.min(4, Math.max(2, Math.trunc(Number(input.rounds ?? 3))));
    const startAt = input.startAt ?? new Date().toISOString();
    const companyName = input.companyName?.trim().slice(0, 200) || null;
    const contactName = input.contactName?.trim().slice(0, 200) || null;
    const nameDerivedPendingReview = Boolean(input.nameDerivedPendingReview);

    const canonicalEmail = canonicalizeSuppressionChannel('email', recipientEmail);
    const channelsToCheck: DncChannelCheckInput[] = [{ type: 'email', value: recipientEmail }];
    const phoneDigits = normalizePhoneDigits(input.phone);
    const canonicalPhone =
      canonicalizeSuppressionChannel('phone', input.phone) ??
      (phoneDigits ? canonicalizeSuppressionChannel('phone', `+${phoneDigits}`) : null);
    if (canonicalPhone) {
      channelsToCheck.push({ type: 'phone', value: canonicalPhone });
      channelsToCheck.push({ type: 'whatsapp', value: canonicalPhone });
    }
    const waDigits = normalizePhoneDigits(input.whatsappUrl);
    const canonicalWa =
      canonicalizeSuppressionChannel('whatsapp', input.whatsappUrl) ??
      (waDigits ? canonicalizeSuppressionChannel('whatsapp', `+${waDigits}`) : null);
    if (canonicalWa) {
      channelsToCheck.push({ type: 'whatsapp', value: canonicalWa });
      channelsToCheck.push({ type: 'phone', value: canonicalWa });
    }

    const toStatus = (hit: DncChannelCheckResult | undefined): ChannelSuppressionStatus | null =>
      hit
        ? {
            suppressed: hit.suppressed,
            reason: hit.reason,
            actorId: hit.actorId,
            suppressedAt: hit.suppressedAt,
            revocable: hit.revocable,
            scope: hit.scope,
          }
        : null;
    const pickSuppressed = (...items: Array<DncChannelCheckResult | undefined>) =>
      items.find((item) => item?.suppressed) ?? items.find(Boolean);

    let emailSuppressed = false;
    let dncCheckFailed = false;
    let emailHit: DncChannelCheckResult | undefined;
    let phoneHit: DncChannelCheckResult | undefined;
    let whatsappHit: DncChannelCheckResult | undefined;
    const blockedOtherChannels: Array<'phone' | 'whatsapp'> = [];
    try {
      const hits = await this.dnc.checkChannels(tenant, channelsToCheck);
      if (canonicalEmail) {
        emailHit = hits.get(dncChannelKey('email', canonicalEmail));
      }
      if (canonicalPhone) {
        phoneHit = pickSuppressed(
          hits.get(dncChannelKey('phone', canonicalPhone)),
          hits.get(dncChannelKey('whatsapp', canonicalPhone)),
        );
      }
      if (canonicalWa) {
        whatsappHit = pickSuppressed(
          hits.get(dncChannelKey('whatsapp', canonicalWa)),
          hits.get(dncChannelKey('phone', canonicalWa)),
        );
      }
      // S1: T1 跟进序列仅发邮件，只有邮箱禁联才停止本邮件序列；电话/WhatsApp 禁联作为其他渠道提示返回。
      emailSuppressed = Boolean(emailHit?.suppressed);
      if (phoneHit?.suppressed) blockedOtherChannels.push('phone');
      if (whatsappHit?.suppressed) blockedOtherChannels.push('whatsapp');
    } catch {
      dncCheckFailed = true;
    }

    const { latestConsent, replies, softBounceIds, recipientReviewHeld } = await this.prisma.withWorkspace(
      tenant.workspaceId,
      async (tx) => {
        const [consentRow, replyRows] = await Promise.all([
          tx.outreachConsent.findFirst({
            where: {
              workspaceId: tenant.workspaceId,
              contactRef: input.contactRef,
              channel: 'email',
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          }),
          tx.outreachReply.findMany({
            where: {
              workspaceId: tenant.workspaceId,
              contactRef: input.contactRef,
            },
            orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
            take: 20,
            include: { followupMessage: { select: { id: true } } },
          }),
        ]);
        const softIds = await this.resolveSoftBounceReplyIds(tx, tenant.workspaceId, replyRows);
        // 新建跟进计划与发送预检使用相同的地址和公司范围。
        const local = await localEmailSuppression(tx, tenant.workspaceId, this.crypto, recipientEmail,
          { contactRef: input.contactRef, consentId: consentRow?.id ?? null }).catch(() => 'PENDING_REVIEW');
        const held = await heldReviewDrafts(tx, tenant.workspaceId, [{ id: input.contactRef, recipientEmail, companyName }], this.crypto);
        return { latestConsent: consentRow, replies: replyRows, softBounceIds: softIds,
          recipientReviewHeld: local !== 'NO_LOCAL_MATCH' || held.size > 0 };
      },
    );

    const consentStatus: T0ConsentState =
      (latestConsent?.status as T0ConsentState | undefined) ?? 'MISSING';

    const plan = planWithRecipientReview({
      companyName,
      contactName,
      nameDerivedPendingReview,
      countryCode,
      subject,
      body,
      rounds,
      startAt,
      consentStatus,
      suppressed: emailSuppressed,
      dncCheckFailed,
      events: replies.map((r) => ({
        kind: r.kind,
        classification: r.classification,
        receivedAt: r.receivedAt instanceof Date ? r.receivedAt.toISOString() : String(r.receivedAt),
        ...(r.kind === 'BOUNCE'
          ? { bounceType: softBounceIds.has(r.id) ? ('SOFT' as const) : ('HARD' as const) }
          : {}),
      })),
    }, recipientReviewHeld);

    const recipientMasked = maskEmailLocalPart(recipientEmail);
    const saved = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.auditLog.create({
        data: {
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: SEQUENCE_ACTION,
          target: input.contactRef,
          detail: {
            workspaceId: tenant.workspaceId,
            recipientMasked,
            companyName,
            contactName,
            nameDerivedPendingReview,
            countryCode,
            subject,
            body: body.slice(0, 4000),
            rounds,
            startAt,
            suppressedAtCreate: emailSuppressed,
            dncFailedAtCreate: dncCheckFailed,
            recipientReviewHeldAtCreate: recipientReviewHeld,
            reviewKey: reviewAddressKey(this.crypto, tenant.workspaceId, recipientEmail),
            blockedOtherChannels,
          } as Prisma.InputJsonValue,
        },
      }),
    );

    return {
      id: saved.id,
      recipientReviewStopped: recipientReviewHeld && !emailSuppressed && plan.stopReason === 'SUPPRESSED',
      contactRef: input.contactRef,
      recipientMasked,
      companyName,
      countryCode,
      subject,
      createdAt: saved.at instanceof Date ? saved.at.toISOString() : String(saved.at),
      plan,
      ...(blockedOtherChannels.length > 0 ? { blockedOtherChannels } : {}),
      channelSuppressions: {
        // 引擎禁联记录优先；只有未命中禁联时才标为待核受限。
        email: !emailHit?.suppressed && recipientReviewHeld ? RECIPIENT_REVIEW_EMAIL_STATUS : toStatus(emailHit),
        phone: toStatus(phoneHit),
        whatsapp: toStatus(whatsappHit),
      },
    };
  }

  async listSequences(tenant: OutreachTenant): Promise<SavedT1SequenceView[]> {
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const rows = await tx.auditLog.findMany({
        where: {
          realm: 'tenant',
          workspaceId: tenant.workspaceId,
          action: SEQUENCE_ACTION,
        },
        orderBy: { at: 'desc' },
        take: 30,
      });
      if (!rows.length) return [];

      // The mask cannot rule out a canonical address whose hold or fact cannot be matched.
      const outreachEmail = {
        workspaceId: tenant.workspaceId, channel: 'email',
        OR: [{ purpose: 'OUTREACH' }, { signalType: 'hard_bounce' }],
      };
      const keyring = this.crypto?.enabled ? this.crypto.requireKeyring() : null;
      const at = new Date();
      const [workspaceHold, unreadableAddressFact] = keyring ? await Promise.all([
        tx.outreachLocalSuppressionHold.findFirst({
          where: {
            ...outreachEmail, resolvedAt: null,
            AND: { OR: [
              { contactRef: null, holdKind: { not: 'KEY_UNAVAILABLE' } },
              { holdKind: 'KEY_UNAVAILABLE', addressMatchKind: 'CANONICAL_EMAIL' },
            ] },
          },
          select: { id: true },
        }),
        tx.outreachLocalSuppressionFact.findFirst({
          where: {
            ...outreachEmail, addressMatchKind: 'CANONICAL_EMAIL',
            matchKeyId: { not: null, notIn: Array.from(keyring.keys.keys()) },
            revokedAt: null, effectiveFrom: { lte: at },
            AND: { OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: at } }] },
          },
          select: { id: true },
        }),
      ]) : [null, null];
      const workspaceReviewHeld = !keyring || Boolean(workspaceHold || unreadableAddressFact);

      // 只按创建时保存的空间内索引核对。旧记录只有掩码，不能靠掩码猜收件人。
      const keys = rows.map(row => (row.detail as Record<string, unknown> | null)?.reviewKey)
        .filter((key): key is string => typeof key === 'string');
      const holds = new Set<string>(keys.length ? (await tx.outreachRecipientReview.findMany({
        where: { workspaceId: tenant.workspaceId, addressKey: { in: keys }, ...ADDRESS_BLOCKING },
        select: { addressKey: true },
      })).map(row => row.addressKey) : []);
      if (keys.length) {
        for (const key of await heldBounceAddressKeys(tx, tenant.workspaceId, keys)) holds.add(key);
      }
      // The masked address retains the domain, never use its masked local part as an identity.
      const companyHolds = await heldReviewDrafts(tx, tenant.workspaceId, rows.map(row => {
        const detail = row.detail as Record<string, unknown> | null;
        return {
          id: row.id, companyName: typeof detail?.companyName === 'string' ? detail.companyName : null,
          recipientEmail: typeof detail?.recipientMasked === 'string' ? detail.recipientMasked : '',
        };
      }), this.crypto, true);
      const answered = keys.length
        ? await answeredSequenceIds(tx, tenant.workspaceId, rows.map(row => row.id))
        : new Set<string>();
      const out: SavedT1SequenceView[] = [];
      for (const row of rows) {
        const detail = (row.detail ?? null) as Record<string, unknown> | null;
        const contactRef = row.target ?? '';
        if (!detail || detail.workspaceId !== tenant.workspaceId || !UUID_RE.test(contactRef)) {
          continue;
        }
        const [latestConsent, replies] = await Promise.all([
          tx.outreachConsent.findFirst({
            where: { workspaceId: tenant.workspaceId, contactRef, channel: 'email' },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          }),
          tx.outreachReply.findMany({
            where: { workspaceId: tenant.workspaceId, contactRef },
            orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
            take: 20,
            include: { followupMessage: { select: { id: true } } },
          }),
        ]);
        const softIds = await this.resolveSoftBounceReplyIds(tx, tenant.workspaceId, replies);
        const consentStatus: T0ConsentState =
          (latestConsent?.status as T0ConsentState | undefined) ?? 'MISSING';
        const countryCode = String(detail.countryCode ?? '');
        const companyName = typeof detail.companyName === 'string' ? detail.companyName : null;
        const subject = String(detail.subject ?? '');
        const body = String(detail.body ?? '');
        const rounds = Number(detail.rounds ?? 3);
        const startAt = typeof detail.startAt === 'string' ? detail.startAt : undefined;
        // Saved plans retain a masked address. Check the known contact and space without treating the mask as an address.
        const local = await localEmailSuppression(tx, tenant.workspaceId, this.crypto, null,
          { contactRef, consentId: latestConsent?.id ?? null });
        const contactHold = latestConsent && await tx.outreachLocalSuppressionHold.findFirst({
          where: { ...outreachEmail, resolvedAt: null, contactRef },
          select: { id: true },
        });
        const held = workspaceReviewHeld || local === 'BLOCKED' || Boolean(contactHold) ||
          companyHolds.has(row.id) || detail.recipientReviewHeldAtCreate === true ||
          (typeof detail.reviewKey === 'string' && holds.has(detail.reviewKey));
        const plan = planWithRecipientReview({
          companyName,
          contactName: typeof detail.contactName === 'string' ? detail.contactName : null,
          nameDerivedPendingReview: Boolean(detail.nameDerivedPendingReview),
          countryCode,
          subject,
          body,
          rounds,
          startAt,
          consentStatus,
          suppressed: Boolean(detail.suppressedAtCreate),
          dncCheckFailed: Boolean(detail.dncFailedAtCreate),
          events: replies.map((r) => ({
            kind: r.kind,
            classification: r.classification,
            receivedAt:
              r.receivedAt instanceof Date ? r.receivedAt.toISOString() : String(r.receivedAt),
            ...(r.kind === 'BOUNCE'
              ? { bounceType: softIds.has(r.id) ? ('SOFT' as const) : ('HARD' as const) }
              : {}),
          })),
        }, held, answered.has(row.id));
        const blockedOtherChannels = Array.isArray(detail.blockedOtherChannels)
          ? detail.blockedOtherChannels.filter(
              (ch): ch is 'phone' | 'whatsapp' => ch === 'phone' || ch === 'whatsapp',
            )
          : [];
        out.push({
          id: row.id,
          contactRef,
          recipientReviewStopped: held && !detail.suppressedAtCreate && plan.stopReason === 'SUPPRESSED',
          recipientMasked: String(detail.recipientMasked ?? '***'),
          companyName,
          countryCode,
          subject,
          createdAt: row.at instanceof Date ? row.at.toISOString() : String(row.at),
          plan,
          ...(blockedOtherChannels.length > 0 ? { blockedOtherChannels } : {}),
        });
      }
      return out;
    });
  }
}
