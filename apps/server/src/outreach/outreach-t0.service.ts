import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  canonicalizeSuppressionChannel,
  evaluateT0Channels,
  maskEmailLocalPart,
  normalizeCountryCode,
  normalizePhoneDigits,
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
import { EngineHttp, type EngineCallResult } from '../bff/engine-http.js';
import { ChannelDatabase } from '../channels/persistence/channel-database.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { heldReviewDrafts } from './outreach-recipient-review.store.js';
import { OutreachCallsService } from './outreach-calls.service.js';
import { OUTREACH_DNC_CHECKER, type OutreachTenant } from './outreach-consent.service.js';
import {
  dncChannelKey,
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

const ALLOWED_OUTCOMES = new Set(['OPENED', 'COPIED', 'SENT', 'REPLIED'] as const);
const WHATSAPP_PN_JID_RE = /^([1-9]\d{6,14})(?::[0-9]+)?@(?:s\.whatsapp\.net|c\.us)$/iu;
const WHATSAPP_LID_JID_RE = /@lid$/iu;

/**
 * S-114：从 WhatsApp 个人会话的 `sender_identifier` 提取可核对的纯数字手机号。
 * - 支持 `<digits>[:device]@s.whatsapp.net` / `@c.us` 与 E.164 / 纯数字号码；
 * - 严格拒绝 `@lid`（不透明 LID 不是手机号，禁止当作手机号匹配）。
 */
export function extractWhatsappInboundPhoneDigits(senderIdentifier: string | null | undefined): string | null {
  if (typeof senderIdentifier !== 'string') return null;
  const trimmed = senderIdentifier.trim();
  if (!trimmed || WHATSAPP_LID_JID_RE.test(trimmed)) return null;
  const jid = WHATSAPP_PN_JID_RE.exec(trimmed);
  if (jid) return jid[1]!;
  if (trimmed.includes('@')) return null;
  return normalizePhoneDigits(trimmed);
}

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
    @Optional() private readonly channelDb?: ChannelDatabase,
  ) {}

  /**
   * S-114：在服务端核实目标号码本身是否在该线索下存在已绑定有效 WhatsApp 账号的客户主动来信会话。
   * 必须同时满足：
   * 1. 当前工作空间内未解绑的 WhatsApp 渠道账号；
   * 2. 会话已关联到该 `leadId`（`channels.chat_context_links.kind = 'lead'`）；
   * 3. 会话至少有一条 `direction = 'incoming'` 来信；
   * 4. 该会话对应的来信号码（`personal_conversations.sender_identifier`）与目标号码完全一致。
   * 渠道库未配置或查询异常时 fail-closed 返回 null（按原法域规则处理，绝不误放冷启动）。
   */
  private async findVerifiedInboundWhatsappForTarget(
    workspaceId: string,
    leadId: string,
    targetPhoneDigits: string | null,
  ): Promise<{ conversationId: string; lastInboundAt: Date } | null> {
    if (!this.channelDb?.configured || !targetPhoneDigits || !UUID_RE.test(leadId)) {
      return null;
    }
    try {
      const { rows } = await this.channelDb.query<{
        conversation_id: string;
        sender_identifier: string;
        last_inbound_at: Date | string;
      }>(
        `
        SELECT conversation.id AS conversation_id,
               personal.sender_identifier AS sender_identifier,
               MAX(COALESCE(msg.sent_at, msg.created_at)) AS last_inbound_at
          FROM channels.chat_conversations AS conversation
          JOIN channels.channel_accounts AS account
            ON account.workspace_id = conversation.workspace_id
           AND account.id = conversation.channel_account_id
           AND account.provider = 'whatsapp'
           AND account.unbound_at IS NULL
          JOIN channels.chat_context_links AS link
            ON link.workspace_id = conversation.workspace_id
           AND link.conversation_id = conversation.id
           AND link.kind = 'lead'
           AND LOWER(link.reference_id) = LOWER($2)
          JOIN channels.chat_messages AS msg
            ON msg.workspace_id = conversation.workspace_id
           AND msg.conversation_id = conversation.id
           AND msg.direction = 'incoming'
          JOIN channels.personal_conversations AS personal
            ON personal.workspace_id = conversation.workspace_id
           AND personal.channel_id = conversation.channel_account_id
           AND personal.chatwoot_conversation_id = conversation.chatwoot_conversation_id
         WHERE conversation.workspace_id = $1
         GROUP BY conversation.id, personal.sender_identifier
         ORDER BY last_inbound_at DESC
         LIMIT 50
        `,
        [workspaceId, leadId],
      );
      for (const row of rows) {
        const inboundDigits = extractWhatsappInboundPhoneDigits(row.sender_identifier);
        if (inboundDigits && inboundDigits === targetPhoneDigits) {
          const at =
            row.last_inbound_at instanceof Date
              ? row.last_inbound_at
              : new Date(row.last_inbound_at);
          return {
            conversationId: row.conversation_id,
            lastInboundAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
          };
        }
      }
      return null;
    } catch (error) {
      this.logger.warn(
        `S-114 WhatsApp 来信会话核实不可用，按原法域规则 fail-closed 处理: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return null;
    }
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
    const phoneDigits = normalizePhoneDigits(input.phone);
    const canonicalPhone =
      canonicalizeSuppressionChannel('phone', input.phone) ??
      (phoneDigits ? canonicalizeSuppressionChannel('phone', `+${phoneDigits}`) : null);
    const waDigits = normalizePhoneDigits(input.whatsappUrl);
    const canonicalWa =
      canonicalizeSuppressionChannel('whatsapp', input.whatsappUrl) ??
      (waDigits ? canonicalizeSuppressionChannel('whatsapp', `+${waDigits}`) : null);

    const channelsToCheck: DncChannelCheckInput[] = [];
    if (canonicalEmail) channelsToCheck.push({ type: 'email', value: canonicalEmail });
    if (canonicalPhone) {
      channelsToCheck.push({ type: 'phone', value: canonicalPhone });
      channelsToCheck.push({ type: 'whatsapp', value: canonicalPhone });
    }
    if (canonicalWa) {
      channelsToCheck.push({ type: 'whatsapp', value: canonicalWa });
      channelsToCheck.push({ type: 'phone', value: canonicalWa });
    }

    let dncCheckFailed = hasUncheckableEmail;
    let sanctionsHold = Boolean(input.sanctionsHold);
    let emailHit: DncChannelCheckResult | undefined;
    let phoneHit: DncChannelCheckResult | undefined;
    let whatsappHit: DncChannelCheckResult | undefined;

    if (channelsToCheck.length > 0) {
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
        } else if (canonicalPhone) {
          whatsappHit = pickSuppressed(
            hits.get(dncChannelKey('whatsapp', canonicalPhone)),
            hits.get(dncChannelKey('phone', canonicalPhone)),
          );
        }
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
        reviewHeld = (await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
          heldReviewDrafts(tx, tenant.workspaceId, [rawEmail, canonicalEmail ?? rawEmail].map(recipientEmail => ({ id: rawEmail, recipientEmail, companyName: input.companyName })), this.crypto))).size > 0;
      } catch {
        dncCheckFailed = true;
      }
    }
    if (reviewHeld) suppressionReasons.push('tenant:recipient_review');

    // S-114：非 13 个温热国家时，仅当目标号码本身在该线索下存在已核实客户来信会话才允许回复；
    // 同线索其他号码或未核实号码一律按原法域规则处理。
    const targetPhoneDigits = waDigits ?? phoneDigits;
    const normalizedCountry = normalizeCountryCode(input.countryCode);
    const verifiedInboundWhatsapp =
      targetPhoneDigits && !WARM_MANUAL_WHATSAPP_COUNTRIES.has(normalizedCountry)
        ? await this.findVerifiedInboundWhatsappForTarget(
            tenant.workspaceId,
            input.leadId,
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
      whatsappSuppressed: Boolean(whatsappHit?.suppressed),
      sanctionsHold,
      dncCheckFailed,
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
        whatsapp: toSuppressionStatus(whatsappHit),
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
    if (!reasonCode && (result.channelSuppressions.phone?.suppressed || result.channelSuppressions.whatsapp?.suppressed)) {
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
    } else if (input.channel === 'whatsapp') {
      // S-114：服务端对 WhatsApp 轻触达留痕执行同一合规核实（温热国家或目标号码本身在该线索下有已核实来信会话）。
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
        if (checkResult.blockCode === 'DNC_UNAVAILABLE') publishedNumberUnavailable();
        const code =
          checkResult.blockCode ??
          checkResult.channels.whatsapp.reasonCode ??
          'JURISDICTION_WHATSAPP_OUTBOUND_BLOCKED';
        throw new ForbiddenException({
          error: {
            code,
            message: '当前号码未通过 WhatsApp 联系核实（非温热国家仅允许回复该线索下已来信的原号码）',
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
