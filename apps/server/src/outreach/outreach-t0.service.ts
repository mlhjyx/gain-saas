import { ChannelDatabase } from '../channels/persistence/channel-database.js';
import { isWaStopped } from '../channels/chat/lead-wa-progress-stop.js';
import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  companyContactKey,
  canonicalInvariantPhoneLookupKeys,
  canonicalizeSuppressionChannel,
  evaluateT0Channels,
  maskEmailLocalPart,
  normalizeCountryCode,
  phoneSuppressionLookupCandidates,
  PUBLISHED_NUMBER_CHANNELS,
  publishedNumberActionValue,
  WARM_MANUAL_WHATSAPP_COUNTRIES,
  type PublishedNumberActionInput,
  type PublishedNumberActionVerdict,
  type ChannelSuppressionStatus,
  type T0ChannelKey,
  type T0ConsentState,
  type T0EvaluationResult,
  type T0TouchChannel,
} from '@gain-saas/shared';
import { z } from 'zod';
import { filterCompliantCompanyChannels, scopeSupplierPortals } from '../followup/member-lead-access.js';
import { followupRecord } from '../followup/delivery-projection.js';
import { EngineHttp, type EngineCallResult } from '../bff/engine-http.js';
import {
  ChatReadRepository,
  extractWhatsappInboundPhoneDigits,
} from '../channels/chat/chat-read.repository.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { heldReviewDrafts } from './outreach-recipient-review.store.js';
import { OutreachCallsService } from './outreach-calls.service.js';
import { OUTREACH_DNC_CHECKER, type OutreachTenant } from './outreach-consent.service.js';
import {
  dncChannelKey,
  localEmailSuppression,
  type DncChannelCheckInput,
  type DncChannelCheckResult,
  type OutreachDncChecker,
} from './outreach-dnc.checker.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const T0_TOUCH_ACTION = 'outreach.t0.touch';
const ALLOWED_CHANNELS = new Set<T0ChannelKey>(['mailto', 'linkedin', 'whatsapp', 'form']);
const TOUCH_CHANNELS = new Set<T0TouchChannel>([...ALLOWED_CHANNELS, ...PUBLISHED_NUMBER_CHANNELS]);
const publishedLeadResponse = z.object({
  data: z.object({
    lead_id: z.string().uuid(),
    status: z.string(),
    company: z.object({ canonical_company_id: z.string().uuid(), country: z.string().nullish() }),
    sanctions: z.object({ status: z.string() }).nullish(),
  }),
});

const publishedNumberRow = z.object({
  id: z.string().uuid(),
  companyId: z.string().uuid(),
  scope: z.literal('PUBLISHED_NUMBER'),
  channel: z.enum(PUBLISHED_NUMBER_CHANNELS),
  publishedCategory: z.enum(['COMPANY_HOTLINE', 'UNVERIFIED']),
  outreachPhoneE164: z.string().regex(/^\+[1-9]\d{6,14}$/u).nullish(),
  phoneExt: z.string().nullish(),
  sourceUrl: z.string().nullable(),
  outreachMode: z.enum(['MANUAL_DIRECT', 'BLOCKED']),
  suppression: z.object({ suppressed: z.boolean() }),
  actionHref: z.string().nullable(),
  copyValue: z.string().nullable(),
});

const publishedCompanyResponse = z.object({
  data: z.object({ publishedNumbers: z.array(publishedNumberRow) }),
});

// GET /outreach/dnc/workspace/suppressions has a limit and no cursor.
// A full page cannot prove that an older extension alias is absent.
const PHONE_HISTORY_LIMIT = 500;
const phoneHistory = z.object({
  data: z.object({ suppressions: z.array(z.object({
    type: z.enum(['phone', 'whatsapp']),
    value: z.string().regex(/^\+[1-9]\d{6,14}$/u),
    active: z.literal(true),
    revokedAt: z.null(),
  })).max(PHONE_HISTORY_LIMIT - 1) }),
});

const ALLOWED_OUTCOMES = new Set(['OPENED', 'COPIED', 'SENT', 'REPLIED'] as const);
export { extractWhatsappInboundPhoneDigits };

export type T0TouchOutcome = 'OPENED' | 'COPIED' | 'SENT' | 'REPLIED';

export interface T0CheckInput {
  leadId: string;
  contactRef?: string | null;
  countryCode?: string | null;
  companyName?: string | null;
  contactName?: string | null;
  nameDerivedPendingReview?: boolean;
  email?: string | null;
  phone?: string | null;
  whatsappUrl?: string | null;
  linkedinUrl?: string | null;
  formUrl?: string | null;
  leadStatus?: string | null;
  sanctionsHold?: boolean;
  publishedNumber?: PublishedNumberActionInput;
}

export interface T0CheckResponse extends T0EvaluationResult {
  consentStatus: T0ConsentState;
  suppressionReasons: string[];
  publishedNumberAction?: PublishedNumberActionVerdict;
  channelSuppressions: {
    email: ChannelSuppressionStatus | null;
    phone: ChannelSuppressionStatus | null;
    whatsapp: ChannelSuppressionStatus | null;
  };
}

export interface T0TouchInput {
  actionId?: string;
  leadId: string;
  channel: T0TouchChannel;
  target?: string | null;
  publishedNumber?: PublishedNumberActionInput;
  note?: string | null;
  outcome?: T0TouchOutcome;
}

export interface T0TouchView {
  id: string;
  leadId: string;
  channel: T0TouchChannel;
  targetMasked: string | null;
  note: string | null;
  outcome: T0TouchOutcome;
  actorId: string;
  createdAt: string;
}

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

function isSanctionsHold(status: string | undefined): boolean {
  return status === 'potential_match' || status === 'confirmed_true_hit';
}

function publishedNumberNotFound(): never {
  throw new NotFoundException({ error: { code: 'NOT_FOUND' } });
}

function publishedNumberUnavailable(): never {
  throw new ServiceUnavailableException({ error: { code: 'DNC_UNAVAILABLE' } });
}

function toSuppressionStatus(result: DncChannelCheckResult | undefined): ChannelSuppressionStatus | null {
  if (!result) return null;
  return {
    suppressed: result.suppressed,
    reason: result.reason,
    actorId: result.actorId,
    suppressedAt: result.suppressedAt,
    revocable: result.revocable,
    scope: result.scope,
  };
}

function pickSuppressed(
  ...candidates: Array<DncChannelCheckResult | undefined>
): DncChannelCheckResult | undefined {
  return candidates.find((item) => item?.suppressed) ?? candidates.find(Boolean);
}

function maskT0Target(target: string | null | undefined): string | null {
  const trimmed = (target ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.includes('@') && !/^https?:\/\//i.test(trimmed)) {
    return maskEmailLocalPart(trimmed);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = decodeURIComponent(parsed.pathname);
      if (/[^@\s/]+@[^@\s/.]+\.[^@\s/]+/u.test(path)) {
        return `${parsed.origin}/***`.slice(0, 200);
      }
      const fields = [parsed.searchParams.get('phone') ?? '', path, ...parsed.searchParams.values()];
      for (const field of fields) {
        const number = field.match(/\d(?:[\s().-]*\d){5,}/u)?.[0];
        if (number) return `${parsed.origin}/***${number.replace(/\D/g, '').slice(-4)}`.slice(0, 200);
      }
      const isMessagingLink = /(?:^|\.)(?:wa\.me|whatsapp\.com|zalo\.me|t\.me|telegram\.me|line\.me|lin\.ee|viber\.com|kakao\.com)$/i.test(parsed.hostname);
      const isProfile = /(?:^|\.)linkedin\.com$/i.test(parsed.hostname) && /^\/in\//i.test(path);
      if (isMessagingLink || isProfile || /\/@[^/]/u.test(path)) {
        const handle = parsed.searchParams.get('username') ?? parsed.searchParams.get('id') ??
          parsed.searchParams.get('domain') ?? path.split('/').filter(Boolean).at(-1) ?? '';
        const suffix = /^[\p{L}\p{N}_.-]{5,}$/u.test(handle.replace(/^@/u, '')) ? handle.slice(-4) : '';
        return `${parsed.origin}/***${suffix}`.slice(0, 200);
      }
      return `${parsed.origin}${parsed.pathname}`.slice(0, 200);
    } catch {
      return '***';
    }
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 6) {
    return `***${digits.slice(-4)}`;
  }
  return trimmed.slice(0, 120);
}

/**
 * T0 四通道轻外联服务：
 * - `check`：在服务端实时结合租户/平台多通道（email / phone / whatsapp）DNC 禁联名单、
 *   同意台账（OPT_OUT/OPT_IN）与 D3 法域规则，输出确定性 4 通道合规门禁（DNC 查询异常 fail-closed）；
 * - `recordTouch` / `listTouches`：记录并查询轻量人工触达留痕（个人邮箱本地部分脱敏，按 workspace 隔离）。
 */
@Injectable()
export class OutreachT0Service {
  private readonly logger = new Logger(OutreachT0Service.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(OUTREACH_DNC_CHECKER) private readonly dnc: OutreachDncChecker,
    private readonly engine: EngineHttp,
    private readonly calls: OutreachCallsService,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly chatRead?: ChatReadRepository,
    @Optional() private readonly channels?: ChannelDatabase,
  ) {}

  /**
   * S-114：复用 `ChatReadRepository.findVerifiedInboundWhatsapp` 的唯一共用核实逻辑：
   * 本空间活跃未解绑 WhatsApp 账号下，目标号码本身有客户 `incoming` 来信会话即可回复（不要求会话已手工关联线索；
   * 号码比较前统一去掉设备后缀并拒绝 `@lid`）。查询不可用时 fail-closed 返回 null。
   */
  private async findVerifiedInboundWhatsappForTarget(
    workspaceId: string,
    targetPhoneDigits: string | null,
  ): Promise<{ conversationId: string; lastInboundAt: Date } | null> {
    if (!this.chatRead || !targetPhoneDigits) {
      return null;
    }
    try {
      const match = await this.chatRead.findVerifiedInboundWhatsapp(workspaceId, {
        phoneDigits: targetPhoneDigits,
      });
      if (!match || !match.matchedByPhone || match.inboundPhoneDigits !== targetPhoneDigits) {
        return null;
      }
      return {
        conversationId: match.conversationId,
        lastInboundAt: match.lastInboundAt,
      };
    } catch (error) {
      this.logger.warn(
        `S-114 WhatsApp 来信会话核实不可用，按原法域规则 fail-closed 处理: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return null;
    }
  }

  private async activePhoneKeys(tenant: OutreachTenant): Promise<string[]> {
    // An exact hash check cannot recover an unknown extension. Only use
    // keys visible under this caller's existing workspace permissions.
    const lists = await Promise.all((['phone', 'whatsapp'] as const).map(async type => {
      const response = await this.engine.call(tenant, 'GET', '/outreach/dnc/workspace/suppressions', {
        query: { type, includeRevoked: 'false', limit: String(PHONE_HISTORY_LIMIT) },
        timeoutMs: 10_000, redirect: 'error',
      });
      if (response.status !== 200) throw new Error('DNC_UNAVAILABLE');
      const rows = phoneHistory.parse(response.body).data.suppressions;
      if (rows.some(row => row.type !== type)) throw new Error('DNC_UNAVAILABLE');
      return rows.map(row => row.value);
    }));
    return lists.flat();
  }

  async check(tenant: OutreachTenant, input: T0CheckInput): Promise<T0CheckResponse> {
    if (!UUID_RE.test(input.leadId)) invalid('leadId must be a UUID');
    if (input.publishedNumber) return (await this.checkPublishedNumber(tenant, input.leadId.toLowerCase(), input.publishedNumber)).result;
    const consentTarget = input.contactRef && UUID_RE.test(input.contactRef)
      ? input.contactRef
      : input.leadId;

    const latestConsent = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachConsent.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          contactRef: consentTarget,
          channel: 'email',
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
    const consentStatus: T0ConsentState =
      (latestConsent?.status as T0ConsentState | undefined) ?? 'MISSING';

    const suppressionReasons: string[] = [];
    const leadOrConsentSuppressed =
      (input.leadStatus ?? '').trim().toUpperCase() === 'SUPPRESSED' ||
      consentStatus === 'OPT_OUT';
    if ((input.leadStatus ?? '').trim().toUpperCase() === 'SUPPRESSED') {
      suppressionReasons.push('lead:suppressed');
    }
    if (consentStatus === 'OPT_OUT') {
      suppressionReasons.push('consent:opt_out');
    }

    const rawEmail = (input.email ?? '').trim();
    const canonicalEmail = canonicalizeSuppressionChannel('email', rawEmail);
    const hasUncheckableEmail = Boolean(rawEmail && rawEmail.includes('@') && !canonicalEmail);
    let phoneCheckFailed = false;
    let phoneKeys = canonicalInvariantPhoneLookupKeys(input.phone);
    let waKeys = canonicalInvariantPhoneLookupKeys(input.whatsappUrl);
    const phoneDigits = phoneKeys[0]?.slice(1) ?? null;
    const waDigits = waKeys[0]?.slice(1) ?? null;
    const phoneChannels = (): DncChannelCheckInput[] => [...new Set([...phoneKeys, ...waKeys])]
      .flatMap(value => [{ type: 'phone' as const, value }, { type: 'whatsapp' as const, value }]);
    const channelsToCheck = phoneChannels();
    if (canonicalEmail) channelsToCheck.push({ type: 'email', value: canonicalEmail });

    let dncCheckFailed = hasUncheckableEmail;
    let sanctionsHold = Boolean(input.sanctionsHold);
    let emailHit: DncChannelCheckResult | undefined;
    let phoneHit: DncChannelCheckResult | undefined;
    let whatsappHit: DncChannelCheckResult | undefined;

    if (channelsToCheck.length > 0) {
      try {
        const hits = await this.dnc.checkChannels(tenant, channelsToCheck);
        // An upgraded engine checks stored extension aliases for every caller.
        // Only older engines need the permission-limited list as additional evidence.
        if (channelsToCheck.some(({ type, value }) => type !== 'email' &&
            !hits.get(dncChannelKey(type, value))?.legacyPhoneKeysChecked)) {
          let stored: string[] = [];
          try {
            stored = await this.activePhoneKeys(tenant);
          } catch {
            phoneCheckFailed = true;
          }
          if (stored.length) {
            const listed = new Set(stored);
            const withLegacyKeys = (initial: string[], raw: unknown) => [...new Set([
              ...initial, ...phoneSuppressionLookupCandidates(raw, stored).filter(key => listed.has(key)),
            ])];
            phoneKeys = withLegacyKeys(phoneKeys, input.phone);
            waKeys = withLegacyKeys(waKeys, input.whatsappUrl);
            const extra = phoneChannels().filter(({ type, value }) => !hits.has(dncChannelKey(type, value)));
            if (extra.length) {
              for (const [key, hit] of await this.dnc.checkChannels(tenant, extra)) hits.set(key, hit);
            }
            // An active history row and an inconsistent check cannot grant permission.
            if ([...phoneKeys, ...waKeys].some(key => listed.has(key) &&
                !hits.get(dncChannelKey('phone', key))?.suppressed &&
                !hits.get(dncChannelKey('whatsapp', key))?.suppressed)) phoneCheckFailed = true;
          }
        }
        if (canonicalEmail) {
          emailHit = hits.get(dncChannelKey('email', canonicalEmail));
        }
        const phoneDecision = (keys: string[], type: 'phone' | 'whatsapp') => {
          const peer = type === 'phone' ? 'whatsapp' : 'phone';
          const match = pickSuppressed(...keys.flatMap(key => [
            hits.get(dncChannelKey(type, key)), hits.get(dncChannelKey(peer, key)),
          ]));
          // An inherited restriction cannot authorize revocation on the main line.
          return match?.suppressed && (match.type !== type || match.value !== keys[0])
            ? { ...match, revocable: false } : match;
        };
        phoneHit = phoneDecision(phoneKeys, 'phone');
        whatsappHit = phoneDecision(waKeys.length ? waKeys : phoneKeys, 'whatsapp');
        for (const hit of [emailHit, phoneHit, whatsappHit]) {
          if (!hit?.suppressed) continue;
          if (hit.reasons.includes('tenant:sanctions_hold')) {
            sanctionsHold = true;
          }
          for (const reason of hit.reasons) {
            if (!suppressionReasons.includes(reason)) {
              suppressionReasons.push(reason);
            }
          }
        }
      } catch {
        dncCheckFailed = true;
      }
    }

    // 疑似拒联待核或已确认拒联的地址：人工邮件通道同样受限（开关关闭后仍生效）。
    let reviewHeld = false;
    if (rawEmail.includes('@')) {
      try {
        reviewHeld = await this.prisma.withWorkspace(tenant.workspaceId, async tx => {
          const local = await localEmailSuppression(tx, tenant.workspaceId, this.crypto, rawEmail,
            { contactRef: consentTarget, consentId: latestConsent?.id ?? null });
          return local !== 'NO_LOCAL_MATCH' || (await heldReviewDrafts(tx, tenant.workspaceId,
            [rawEmail, canonicalEmail ?? rawEmail].map(recipientEmail =>
              ({ id: rawEmail, recipientEmail, companyName: input.companyName })), this.crypto)).size > 0;
        });
      } catch {
        dncCheckFailed = true;
      }
    }
    if (reviewHeld) suppressionReasons.push('tenant:recipient_review');

    // S-114：非 13 个温热国家时，仅当本空间活跃账号下目标号码本身有客户来信会话才允许回复（不要求关联线索）；
    // 其他未核实号码一律按原法域规则处理。
    const targetPhoneDigits = waDigits ?? phoneDigits;
    let localStop = false;
    if (targetPhoneDigits && this.channels?.configured) {
      try { localStop = await isWaStopped(this.channels, tenant.workspaceId, targetPhoneDigits); }
      catch { localStop = true; }
    }
    const normalizedCountry = normalizeCountryCode(input.countryCode);
    const verifiedInboundWhatsapp =
      targetPhoneDigits && !WARM_MANUAL_WHATSAPP_COUNTRIES.has(normalizedCountry)
        ? await this.findVerifiedInboundWhatsappForTarget(
            tenant.workspaceId,
            targetPhoneDigits,
          )
        : null;

    const evaluation = evaluateT0Channels({
      countryCode: input.countryCode,
      companyName: input.companyName,
      contactName: input.contactName,
      nameDerivedPendingReview: Boolean(input.nameDerivedPendingReview),
      email: input.email,
      phone: input.phone,
      whatsappUrl: input.whatsappUrl,
      linkedinUrl: input.linkedinUrl,
      formUrl: input.formUrl,
      consentStatus,
      suppressed: leadOrConsentSuppressed,
      emailSuppressed: Boolean(emailHit?.suppressed) || reviewHeld,
      phoneSuppressed: Boolean(phoneHit?.suppressed),
      whatsappSuppressed: localStop || Boolean(whatsappHit?.suppressed),
      sanctionsHold,
      dncCheckFailed,
      phoneCheckFailed,
      verifiedInboundConversation: Boolean(verifiedInboundWhatsapp),
    });

    if (verifiedInboundWhatsapp && evaluation.channels.whatsapp.allowed && evaluation.channels.whatsapp.replyOnly) {
      evaluation.channels.whatsapp.verifiedConversationId = verifiedInboundWhatsapp.conversationId;
      evaluation.channels.whatsapp.verifiedLastInboundAt = verifiedInboundWhatsapp.lastInboundAt.toISOString();
    }

    return {
      ...evaluation,
      consentStatus,
      suppressionReasons,
      channelSuppressions: {
        email: reviewHeld && !emailHit?.suppressed ? {
          suppressed: true, reason: 'recipient_review', actorId: null, suppressedAt: null, revocable: false, scope: 'workspace',
        } : toSuppressionStatus(emailHit),
        phone: toSuppressionStatus(phoneHit),
        whatsapp: localStop && !whatsappHit?.suppressed ? {
          suppressed: true, reason: 'whatsapp_stop', actorId: null, suppressedAt: null, revocable: false, scope: 'workspace',
        } : toSuppressionStatus(whatsappHit),
      },
    };
  }

  private async checkPublishedNumber(
    tenant: OutreachTenant,
    leadId: string,
    input: PublishedNumberActionInput,
  ): Promise<{ result: T0CheckResponse; row: z.infer<typeof publishedNumberRow> }> {
    const { lead, row } = await this.loadPublishedNumber(tenant, leadId, input.id);
    const sanctionsHold = isSanctionsHold(lead.sanctions?.status);
    const suppressed = row.suppression.suppressed || row.outreachMode !== 'MANUAL_DIRECT';
    const result = await this.check(tenant, {
      leadId,
      countryCode: lead.company.country,
      leadStatus: suppressed ? 'SUPPRESSED' : lead.status,
      sanctionsHold,
      phone: row.outreachPhoneE164,
    });
    let reasonCode: Extract<PublishedNumberActionVerdict, { allowed: false }>['reasonCode'] | null =
      result.blockCode;
    if (!reasonCode && result.channels.whatsapp.reasonCode === 'DNC_UNAVAILABLE') reasonCode = 'DNC_UNAVAILABLE';
    if (!reasonCode && (result.channels.whatsapp.reasonCode === 'WHATSAPP_SUPPRESSED' || result.channelSuppressions.phone?.suppressed || result.channelSuppressions.whatsapp?.suppressed)) {
      reasonCode = 'SUPPRESSED';
    }
    if (!reasonCode) {
      this.requirePublishedTarget(row, input);
      const phone = row.outreachPhoneE164;
      if (phone) {
        const requiresBasis = row.channel === 'phone' && lead.company.country?.trim().toUpperCase() === 'DE';
        reasonCode = await this.calls.checkPublishedNumber(
          tenant, leadId, phone, requiresBasis, row.publishedCategory === 'UNVERIFIED',
        );
      }
      if (!reasonCode && row.publishedCategory === 'UNVERIFIED' &&
        (!row.sourceUrl || input.confirmedSourceUrl !== row.sourceUrl)) {
        reasonCode = 'SOURCE_CONFIRMATION_REQUIRED';
      }
    }

    return {
      row,
      result: {
        ...result,
        publishedNumberAction: reasonCode ? { allowed: false, reasonCode } : { allowed: true },
      },
    };
  }

  private async loadPublishedNumber(tenant: OutreachTenant, leadId: string, numberId: string) {
    if (tenant.role !== 'admin') {
      throw new ForbiddenException({ error: { code: 'SCOPE_REQUIRED' } });
    }
    if (!UUID_RE.test(numberId)) invalid('published number ID must be a UUID');
    const read = async (path: string): Promise<EngineCallResult> => {
      const result = await this.engine.call(tenant, 'GET', path, { timeoutMs: 10_000 });
      if (result.status !== 200) throw this.engine.clientException(result.status, result.body, result.headers);
      return result;
    };

    const leadResult = publishedLeadResponse.safeParse((await read(`/leads/${leadId}/package`)).body);
    if (!leadResult.success) publishedNumberUnavailable();
    const { data: lead } = leadResult.data;
    if (lead.lead_id.toLowerCase() !== leadId) publishedNumberNotFound();
    const companyResult = publishedCompanyResponse.safeParse(
      (await read(`/canonical-companies/${lead.company.canonical_company_id}`)).body,
    );
    if (!companyResult.success) publishedNumberUnavailable();
    const row = companyResult.data.data.publishedNumbers.find((item) =>
      item.id.toLowerCase() === numberId.toLowerCase() &&
      item.companyId.toLowerCase() === lead.company.canonical_company_id.toLowerCase(),
    );
    if (!row) publishedNumberNotFound();
    return { lead, row };
  }

  private requirePublishedTarget(row: z.infer<typeof publishedNumberRow>, input: PublishedNumberActionInput) {
    if (publishedNumberActionValue(row, input.action) !== input.target) {
      invalid('公布号码已变动或当前动作不可用');
    }
  }

  async recordTouch(tenant: OutreachTenant, input: T0TouchInput): Promise<T0TouchView> {
    if (!UUID_RE.test(input.leadId)) invalid('leadId must be a UUID');
    if (!TOUCH_CHANNELS.has(input.channel)) invalid('channel 不合法');
    if (!input.publishedNumber && !ALLOWED_CHANNELS.has(input.channel as T0ChannelKey)) {
      invalid('该通道需要公布号码记录');
    }
    const outcome: T0TouchOutcome = input.outcome ?? 'OPENED';
    if (!ALLOWED_OUTCOMES.has(outcome)) {
      invalid('outcome 不合法');
    }
    if (input.actionId && !input.publishedNumber) invalid('动作标识仅用于公布号码');
    let receipt: { id: string; digest: string } | undefined;
    let note = input.note?.trim().slice(0, 500) || null;
    let targetMasked = maskT0Target(input.target);
    if (input.publishedNumber) {
      if (tenant.role !== 'admin') throw new ForbiddenException({ error: { code: 'SCOPE_REQUIRED' } });
      tenant = { ...tenant, workspaceId: tenant.workspaceId.toLowerCase(), userId: tenant.userId.toLowerCase() };
      const number = { ...input.publishedNumber, id: input.publishedNumber.id.toLowerCase() };
      input = { ...input, leadId: input.leadId.toLowerCase(), publishedNumber: number };
      // Legacy clients lack an attempt ID. Validate and mask their records too,
      // but never merge two potentially distinct actions based on the target.
      if (input.actionId !== undefined) {
        if (!UUID_RE.test(input.actionId)) invalid('公布号码动作标识无效');
        // Scope a deterministic UUIDv8 to the actor and workspace. The audit PK also
        // prevents duplicate writes if a client loses the first response.
        const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
        const key = hash([T0_TOUCH_ACTION, tenant.workspaceId, tenant.userId, input.actionId.toLowerCase()]);
        receipt = {
          id: [key.slice(0, 8), key.slice(8, 12), '8' + key.slice(13, 16), 'a' + key.slice(17, 20), key.slice(20, 32)].join('-'),
          digest: hash([key, input.leadId, input.channel, outcome, number.id, number.action,
            number.target, number.confirmedSourceUrl, input.target, input.note]),
        };
        const existing = await this.findNumberReceipt(this.prisma, tenant, input, outcome, receipt);
        if (existing) return existing;
      }
      const { row, result } = await this.checkPublishedNumber(tenant, input.leadId, number);
      const verdict = result.publishedNumberAction;
      if (verdict?.allowed !== true || result.blockedAll) {
        if (!verdict || verdict.allowed || verdict.reasonCode === 'DNC_UNAVAILABLE') publishedNumberUnavailable();
        throw new ForbiddenException({ error: { code: verdict.reasonCode } });
      }
      const expectedOutcome = number.action === 'open' ? 'OPENED' : 'COPIED';
      if (row.channel !== input.channel || outcome !== expectedOutcome) {
        invalid('通道或结果与公布号码动作不一致');
      }
      const suffix = row.outreachPhoneE164?.slice(-4) ?? '';
      const target = number.target;
      targetMasked = number.action === 'open' && target.startsWith('https://')
        ? `${new URL(target).origin}/***${suffix}`
        : `***${suffix}`;
      note = null;
    } else if (input.channel === 'form') {
      // A legacy client may label a procurement portal as a form. Require a
      // distinct, current contact form before writing any touch outcome.
      const lead = await this.engine.call(tenant, 'GET', `/leads/${input.leadId}/package`, {
        timeoutMs: 10_000, redirect: 'error', cache: 'no-store',
      });
      if (lead.status >= 400) throw this.engine.clientException(lead.status, lead.body, lead.headers);
      const pkg = followupRecord(followupRecord(lead.body)?.data);
      const key = companyContactKey('form', input.target);
      if (!pkg || pkg.lead_id !== input.leadId || !key ||
          !filterCompliantCompanyChannels(scopeSupplierPortals(pkg, false)).companyChannels.some(row =>
            row.channel === 'form_url' && !row.review && row.outreach_mode !== 'BLOCKED' &&
            row.outreach_mode !== 'PROFILE_VIEW_ONLY' && companyContactKey('form', row.value) === key)) {
        throw new ForbiddenException({ error: { code: 'CHANNEL_BLOCKED' } });
      }
    } else if (input.channel === 'whatsapp') {
      // S-114：服务端对 WhatsApp 轻触达留痕执行同一合规核实（温热国家或本空间活跃账号下目标号码本身有已核实来信会话）。
      const leadRes = await this.engine.call(tenant, 'GET', `/leads/${input.leadId}/package`, { timeoutMs: 10_000 });
      if (leadRes.status !== 200) {
        throw this.engine.clientException(leadRes.status, leadRes.body, leadRes.headers);
      }
      const parsedLead = publishedLeadResponse.safeParse(leadRes.body);
      if (!parsedLead.success) publishedNumberUnavailable();
      const { data: lead } = parsedLead.data;
      if (lead.lead_id.toLowerCase() !== input.leadId.toLowerCase()) publishedNumberNotFound();
      const checkResult = await this.check(tenant, {
        leadId: input.leadId,
        countryCode: lead.company.country,
        leadStatus: lead.status,
        sanctionsHold: isSanctionsHold(lead.sanctions?.status),
        whatsappUrl: input.target ?? undefined,
        phone: input.target ?? undefined,
      });
      if (checkResult.blockedAll || !checkResult.channels.whatsapp.allowed) {
        if (checkResult.blockCode === 'DNC_UNAVAILABLE' ||
            checkResult.channels.whatsapp.reasonCode === 'DNC_UNAVAILABLE') publishedNumberUnavailable();
        const code =
          checkResult.blockCode ??
          checkResult.channels.whatsapp.reasonCode ??
          'JURISDICTION_WHATSAPP_OUTBOUND_BLOCKED';
        throw new ForbiddenException({
          error: {
            code,
            message: '当前号码未通过 WhatsApp 联系核实（非温热国家仅允许回复本空间活跃账号下已有客户来信的号码）',
          },
        });
      }
    }

    const write = async (tx: Pick<Prisma.TransactionClient, 'auditLog'>): Promise<T0TouchView> => {
      const row = await tx.auditLog.create({
        data: {
          ...(receipt ? { id: receipt.id } : {}),
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: T0_TOUCH_ACTION,
          target: input.leadId,
          detail: {
            workspaceId: tenant.workspaceId,
            channel: input.channel,
            targetMasked,
            note,
            outcome,
            ...(input.publishedNumber ? { publishedNumber: true } : {}),
            ...(receipt ? { actionDigest: receipt.digest } : {}),
          } as Prisma.InputJsonValue,
        },
      });

      return {
        id: row.id,
        leadId: input.leadId,
        channel: input.channel,
        targetMasked,
        note,
        outcome,
        actorId: row.actorId,
        createdAt: row.at instanceof Date ? row.at.toISOString() : String(row.at),
      };
    };
    if (!receipt) return write(this.prisma);
    const frozen = receipt;
    // Keep engine reads outside the transaction. Recheck after acquiring the lock.
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${frozen.id}, 0))`);
      return (await this.findNumberReceipt(tx, tenant, input, outcome, frozen)) ?? write(tx);
    });
  }

  private async findNumberReceipt(
    tx: Pick<Prisma.TransactionClient, 'auditLog'>,
    tenant: OutreachTenant,
    input: T0TouchInput,
    outcome: T0TouchOutcome,
    receipt: { id: string; digest: string },
  ): Promise<T0TouchView | null> {
    const row = await tx.auditLog.findFirst({
      where: { id: receipt.id, realm: 'tenant', workspaceId: tenant.workspaceId, actorId: tenant.userId, action: T0_TOUCH_ACTION },
    });
    if (!row) return null;
    const detail = row.detail as Record<string, unknown> | null;
    if (detail?.actionDigest !== receipt.digest || row.target !== input.leadId) {
      throw new ConflictException({ error: { code: 'NUMBER_ACTION_CONFLICT', message: '动作标识已用于其他内容' } });
    }
    return {
      id: row.id, leadId: input.leadId, channel: input.channel, outcome, actorId: row.actorId,
      targetMasked: typeof detail.targetMasked === 'string' ? detail.targetMasked : null,
      note: null, createdAt: row.at.toISOString(),
    };
  }

  async listTouches(tenant: OutreachTenant, leadId: string): Promise<T0TouchView[]> {
    if (!UUID_RE.test(leadId)) invalid('leadId must be a UUID');
    const rows = await this.prisma.auditLog.findMany({
      where: {
        realm: 'tenant',
        workspaceId: tenant.workspaceId,
        action: T0_TOUCH_ACTION,
        target: leadId,
      },
      orderBy: { at: 'desc' },
      take: 50,
    });

    const views: T0TouchView[] = [];
    for (const row of rows) {
      const detail = (row.detail ?? null) as Record<string, unknown> | null;
      if (!detail || detail.workspaceId !== tenant.workspaceId) continue;
      if (detail.publishedNumber === true && tenant.role !== 'admin') continue;
      const channel = detail.channel as T0TouchChannel;
      if (!TOUCH_CHANNELS.has(channel)) continue;
      const outcome = (detail.outcome as T0TouchOutcome | undefined) ?? 'OPENED';
      views.push({
        id: row.id,
        leadId,
        channel,
        targetMasked: typeof detail.targetMasked === 'string' ? detail.targetMasked : null,
        note: typeof detail.note === 'string' ? detail.note : null,
        outcome: ALLOWED_OUTCOMES.has(outcome) ? outcome : 'OPENED',
        actorId: row.actorId,
        createdAt: row.at instanceof Date ? row.at.toISOString() : String(row.at),
      });
    }
    return views;
  }
}
