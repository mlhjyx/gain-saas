import { ConflictException, Inject, Injectable, Optional } from '@nestjs/common';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { normalizeCountry } from './outreach-jurisdiction.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';

/**
 * 收件人国家 → 默认 IANA 时区（第 5 章 §5.3.5.4 + Batch 1.4 全球 60+ 市场覆盖）。
 * 用 IANA 时区（Intl 解析），窗口判定天然覆盖夏令时（DST），不用固定 offset。
 * 未命中时保守兜底 `Europe/Berlin`。
 */
export const COUNTRY_TIMEZONE: Readonly<Record<string, string>> = Object.freeze({
  // Europe (DACH + Western / Southern / Northern / Eastern)
  DE: 'Europe/Berlin',
  AT: 'Europe/Vienna',
  CH: 'Europe/Zurich',
  FR: 'Europe/Paris',
  IT: 'Europe/Rome',
  ES: 'Europe/Madrid',
  PT: 'Europe/Lisbon',
  NL: 'Europe/Amsterdam',
  BE: 'Europe/Brussels',
  LU: 'Europe/Luxembourg',
  GB: 'Europe/London',
  UK: 'Europe/London',
  IE: 'Europe/Dublin',
  PL: 'Europe/Warsaw',
  CZ: 'Europe/Prague',
  SK: 'Europe/Bratislava',
  HU: 'Europe/Budapest',
  RO: 'Europe/Bucharest',
  BG: 'Europe/Sofia',
  HR: 'Europe/Zagreb',
  SI: 'Europe/Ljubljana',
  GR: 'Europe/Athens',
  SE: 'Europe/Stockholm',
  NO: 'Europe/Oslo',
  DK: 'Europe/Copenhagen',
  FI: 'Europe/Helsinki',
  UA: 'Europe/Kyiv',
  TR: 'Europe/Istanbul',
  // Americas
  US: 'America/New_York',
  CA: 'America/Toronto',
  MX: 'America/Mexico_City',
  BR: 'America/Sao_Paulo',
  CL: 'America/Santiago',
  CO: 'America/Bogota',
  AR: 'America/Argentina/Buenos_Aires',
  PE: 'America/Lima',
  // Middle East & Africa
  AE: 'Asia/Dubai',
  SA: 'Asia/Riyadh',
  QA: 'Asia/Qatar',
  OM: 'Asia/Muscat',
  KW: 'Asia/Kuwait',
  BH: 'Asia/Bahrain',
  EG: 'Africa/Cairo',
  MA: 'Africa/Casablanca',
  IL: 'Asia/Jerusalem',
  ZA: 'Africa/Johannesburg',
  NG: 'Africa/Lagos',
  KE: 'Africa/Nairobi',
  // Asia-Pacific
  CN: 'Asia/Shanghai',
  HK: 'Asia/Hong_Kong',
  TW: 'Asia/Taipei',
  JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul',
  SG: 'Asia/Singapore',
  MY: 'Asia/Kuala_Lumpur',
  ID: 'Asia/Jakarta',
  VN: 'Asia/Ho_Chi_Minh',
  TH: 'Asia/Bangkok',
  PH: 'Asia/Manila',
  IN: 'Asia/Kolkata',
  PK: 'Asia/Karachi',
  BD: 'Asia/Dhaka',
  AU: 'Australia/Sydney',
  NZ: 'Pacific/Auckland',
});
const DEFAULT_TIMEZONE = 'Europe/Berlin';

const WEEKDAY_INDEX: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

export interface RecipientLocalTime {
  timezone: string;
  /** 1=周一 … 7=周日 */
  weekday: number;
  /** 当地小时 × 60 + 分钟 */
  minutes: number;
}

// Intl.DateTimeFormat 构造昂贵；时区集合是闭集，按解析后的 IANA 名缓存。
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

export function recipientLocalTime(countryCode: unknown, now: Date): RecipientLocalTime {
  const timezone = COUNTRY_TIMEZONE[normalizeCountry(countryCode)] ?? DEFAULT_TIMEZONE;
  const parts = formatterFor(timezone).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return { timezone, weekday: WEEKDAY_INDEX[get('weekday')] ?? 0, minutes: hour * 60 + minute };
}

export interface DraftControlInput {
  recipientEmail: string;
  countryCode: unknown;
  now: Date;
  /** 经管理员二次确认跳过收件国家非工作日/非发送时段限制（其余日/周上限与同域限速仍严格执行）。 */
  overrideSendWindow?: boolean;
  /** 引擎判定为 CATCH_ALL_RISKY 时置 true，触发全市场统一的送达风险控量。 */
  isCatchAll?: boolean;
  /** 引擎建议的同收件域每日 catch-all 上限（可选，只收紧不放宽 SaaS env）。 */
  catchAllDomainDailyCap?: number;
  /** 引擎建议的单发件信箱每日 catch-all 上限（可选，只收紧不放宽 SaaS env）。 */
  catchAllMailboxDailyCap?: number;
}

export interface SendWindowCheck {
  allowed: boolean;
  reasonKind?: 'non_workday' | 'outside_hours';
  reason?: string;
  countryCode: string;
  localTime?: string;
  windowRange?: string;
  local: RecipientLocalTime;
}

export type DraftControlVerdict =
  | { action: 'SEND' }
  | { action: 'DEFER'; code: string };

/**
 * 准发事务持有工作空间锁时从已提交的台账恢复用量，快照只用于本次判定。
 * 生效上限 = min(env 配置, 授权 scope caps)——授权可以收紧、不能放宽 env。
 */
export interface BatchControlState {
  dailySent: number;
  weeklySent: number;
  dailyCap: number;
  weeklyCap: number;
  domainHourlyCap: number;
  /** 本小时各收件域用量（含交接待核）。 */
  hourlyByDomain: Map<string, number>;
  /** 今日发件信箱的 catch-all 用量（含交接待核）。 */
  catchAllDailySent: number;
  /** 发件信箱每日 catch-all 上限（送达风险控量）。 */
  catchAllMailboxDailyCap: number;
  /** 同一收件域每日 catch-all 首封上限（送达风险控量）。 */
  catchAllDomainDailyCap: number;
  /** 今日各收件域的 catch-all 用量（工作空间级，含交接待核）。 */
  catchAllDailyByDomain: Map<string, number>;
}

export interface BatchCapsOverride {
  perMailboxDaily?: number;
  perMailboxWeekly?: number;
  perDomainHourly?: number;
  catchAllPerDomainDaily?: number;
  catchAllPerMailboxDaily?: number;
}

export interface BeginBatchOptions {
  /** 授权 scope caps（上界收紧）。 */
  capsOverride?: BatchCapsOverride;
  /** 发件信箱资产的上限与地址（P4-02 + M9 BYO；只收紧不放宽）。 */
  mailbox?: { dailyCap?: number; weeklyCap?: number; address?: string };
  /** 资产计数表里的当前用量（P4-02 落库版）；缺省时回退台账计数。 */
  usage?: { dailySent: number; weeklySent: number };
}

function parseWindowMinutes(value: string, fallback: number): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return fallback;
  return Number(match[1]) * 60 + Number(match[2]);
}

function parseWeekdays(value: string): Set<number> {
  const days = value
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7);
  return new Set(days.length > 0 ? days : [1, 2, 3, 4, 5]);
}

/**
 * 发送前控制面校验（第 5 章 P4-02 的服务层 v1，全部来自 env 配置的保守默认值）：
 * 信箱日/周上限、收件人当地发送窗口、同收件域每小时限速、catch-all 送达风险每日控量、退信/投诉熔断。
 * 拒绝/顺延只返回结论，写审计与台账由发送服务统一负责。
 */
@Injectable()
export class OutreachSendControls {
  private readonly dailyCap: number;
  private readonly weeklyCap: number;
  private readonly domainHourlyCap: number;
  private readonly catchAllDomainDailyCap: number;
  private readonly catchAllMailboxDailyCap: number;
  private readonly windowStart: number;
  private readonly windowEnd: number;
  private readonly weekdays: Set<number>;
  private readonly bounceWindowDays: number;
  private readonly bounceMinSample: number;
  private readonly bounceRateHalt: number;
  private readonly complaintMinSample: number;
  private readonly complaintRateHalt: number;

  private readonly mailbox: string;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) config: AppConfig,
    @Optional() private readonly crypto?: PiiCryptoService,
  ) {
    this.mailbox = config.OUTREACH_SMTP_FROM_ADDRESS?.trim().toLowerCase() || 'unconfigured';
    this.dailyCap = config.OUTREACH_MAILBOX_DAILY_CAP;
    this.weeklyCap = config.OUTREACH_MAILBOX_WEEKLY_CAP;
    this.domainHourlyCap = config.OUTREACH_DOMAIN_HOURLY_CAP;
    this.catchAllDomainDailyCap = config.OUTREACH_CATCH_ALL_DOMAIN_DAILY_CAP ?? 1;
    this.catchAllMailboxDailyCap = config.OUTREACH_CATCH_ALL_MAILBOX_DAILY_CAP ?? 5;
    this.windowStart = parseWindowMinutes(config.OUTREACH_SEND_WINDOW_START, 9 * 60);
    this.windowEnd = parseWindowMinutes(config.OUTREACH_SEND_WINDOW_END, 17 * 60);
    this.weekdays = parseWeekdays(config.OUTREACH_SEND_WEEKDAYS);
    this.bounceWindowDays = config.OUTREACH_BOUNCE_WINDOW_DAYS;
    this.bounceMinSample = config.OUTREACH_BOUNCE_MIN_SAMPLE;
    this.bounceRateHalt = config.OUTREACH_BOUNCE_RATE_HALT;
    this.complaintMinSample = config.OUTREACH_COMPLAINT_MIN_SAMPLE;
    this.complaintRateHalt = config.OUTREACH_COMPLAINT_RATE_HALT;
  }

  /**
   * 批次级熔断检查：滚动窗口内退信率/投诉率超阈值即整批停发（fail-closed）。
   * 退信口径（P4-04 回灌）：DSN 退信（outreach_reply BOUNCE）+ SMTP 5xx 硬拒（bounceType=HARD），
   * 分母 = 已发送 + 硬拒。SMTP 遥测在发送时即落台账，不等 DSN 回灌就能触发熔断。
   * 恢复不是自动的：阈值按时间窗口自然滚动消解，人工解除见 P4-08 完整熔断器。
   */
  async assertHealthy(tenant: OutreachTenant, now: Date = new Date()): Promise<void> {
    const since = new Date(now.getTime() - this.bounceWindowDays * 86_400_000);
    const [sends, dsnBounces, hardRejects, complaints] = await this.prisma.withWorkspace(
      tenant.workspaceId,
      (tx) =>
        Promise.all([
          tx.outreachSend.count({
            where: {
              workspaceId: tenant.workspaceId,
              status: 'SENT',
              sentAt: { gte: since },
            },
          }),
          tx.outreachReply.count({
            where: {
              workspaceId: tenant.workspaceId,
              kind: 'BOUNCE', bounceType: 'HARD',
              receivedAt: { gte: since },
            },
          }),
          tx.outreachSend.count({
            where: {
              workspaceId: tenant.workspaceId,
              status: 'FAILED',
              bounceType: 'HARD',
              createdAt: { gte: since },
            },
          }),
          tx.outreachReply.count({
            where: {
              workspaceId: tenant.workspaceId,
              kind: 'COMPLAINT',
              receivedAt: { gte: since },
            },
          }),
        ]),
    );
    const attempts = sends + hardRejects;
    const bounces = dsnBounces + hardRejects;
    if (attempts >= this.bounceMinSample && bounces / attempts >= this.bounceRateHalt) {
      throw new ConflictException({
        error: {
          code: 'OUTREACH_MAILBOX_PAUSED',
          message: `滚动 ${this.bounceWindowDays} 天退信率 ${(bounces / attempts * 100).toFixed(1)}% 超过 ${(this.bounceRateHalt * 100).toFixed(1)}% 熔断线，整批停发`,
        },
      });
    }
    if (sends >= this.complaintMinSample && complaints / sends >= this.complaintRateHalt) {
      throw new ConflictException({
        error: {
          code: 'OUTREACH_DOMAIN_PAUSED',
          message: `滚动 ${this.bounceWindowDays} 天投诉率 ${(complaints / sends * 100).toFixed(2)}% 超过 ${(this.complaintRateHalt * 100).toFixed(2)}% 红线，整批停发`,
        },
      });
    }
  }

  /**
   * 恢复本次准发时的计数器（日/周按发件信箱，小时按收件域）。
   * 上限取 min(env, 信箱资产, 授权 caps)；用量优先读资产计数表（P4-02），
   * 无资产/无计数时回退台账计数（单信箱降级模式）。
   */
  async beginBatch(
    tenant: OutreachTenant,
    now: Date,
    options: BeginBatchOptions = {},
  ): Promise<BatchControlState> {
    const capsOverride = options.capsOverride ?? {};
    const mailboxCaps = options.mailbox ?? {};
    const dailyCap = Math.min(
      this.dailyCap,
      capsOverride.perMailboxDaily ?? this.dailyCap,
      mailboxCaps.dailyCap ?? this.dailyCap,
    );
    const weeklyCap = Math.min(
      this.weeklyCap,
      capsOverride.perMailboxWeekly ?? this.weeklyCap,
      mailboxCaps.weeklyCap ?? this.weeklyCap,
    );
    const domainHourlyCap = Math.min(
      this.domainHourlyCap,
      capsOverride.perDomainHourly ?? this.domainHourlyCap,
    );
    const catchAllDomainDailyCap = Math.min(
      this.catchAllDomainDailyCap,
      capsOverride.catchAllPerDomainDaily ?? this.catchAllDomainDailyCap,
    );
    const catchAllMailboxDailyCap = Math.min(
      this.catchAllMailboxDailyCap,
      capsOverride.catchAllPerMailboxDaily ?? this.catchAllMailboxDailyCap,
    );
    const mailboxAddress = options.mailbox?.address?.trim().toLowerCase() || this.mailboxAddress();
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const weekStart = new Date(now.getTime() - 7 * 86_400_000);
    const hourStart = new Date(now.getTime() - 3_600_000);
    const workspaceId = tenant.workspaceId;
    // 按准发时间归属，迟到的确认不会把昨日动作挪到今日。旧版无交接状态时沿用 sentAt。
    const acceptedSince = (since: Date) => ({
      workspaceId, mailboxAddress: { equals: mailboxAddress, mode: 'insensitive' as const },
      status: 'SENT' as const,
      OR: [
        { deliveryState: 'ACCEPTED' as const, createdAt: { gte: since } },
        { deliveryState: null, sentAt: { gte: since } },
      ],
    });
    const [ledgerDaily, ledgerWeekly, hourlyRows, unconfirmed, catchAllEvents, released] =
      await this.prisma.withWorkspace(workspaceId, (tx) =>
        Promise.all([
          tx.outreachSend.count({ where: acceptedSince(dayStart) }),
          tx.outreachSend.count({ where: acceptedSince(weekStart) }),
          tx.outreachSend.findMany({
            where: acceptedSince(hourStart),
            select: { recipientEmail: true },
          }),
          tx.outreachSend.findMany({
            where: {
              workspaceId,
              mailboxAddress: { equals: mailboxAddress, mode: 'insensitive' },
              status: 'FAILED',
              OR: [{ deliveryState: 'UNCONFIRMED' }, { deliveryState: null }],
              createdAt: { gte: weekStart },
            },
            select: { recipientEmail: true, createdAt: true },
          }),
          tx.outreachBatchEvent.findMany({
            where: { workspaceId, type: 'CATCH_ALL_SEND_RECORDED', createdAt: { gte: dayStart } },
            select: { detail: true },
          }),
          tx.outreachSend.findMany({
            where: { workspaceId, deliveryState: 'NOT_SENT', createdAt: { gte: dayStart } },
            select: { id: true },
          }),
        ]),
      );
    // 不明交接可能已被接受。只在限额计算中占位，发送指标仍以确认回执为准。
    const dailySent = Math.max(options.usage?.dailySent ?? 0, ledgerDaily) +
      unconfirmed.filter((row) => row.createdAt >= dayStart).length;
    const weeklySent = Math.max(options.usage?.weeklySent ?? 0, ledgerWeekly) + unconfirmed.length;
    const hourlyByDomain = new Map<string, number>();
    for (const row of [...hourlyRows, ...unconfirmed.filter((row) => row.createdAt >= hourStart)]) {
      const email = this.crypto
        ? this.crypto.decryptField(
            tenant.workspaceId,
            row.recipientEmail,
            OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL,
          )
        : row.recipientEmail;
      const domain = email.split('@')[1]?.trim().toLowerCase();
      if (!domain) continue;
      hourlyByDomain.set(domain, (hourlyByDomain.get(domain) ?? 0) + 1);
    }
    const catchAllDailyByDomain = new Map<string, number>();
    let catchAllDailySent = 0;
    // 新事件与准发同事务写入，同一次尝试只占一次。未确认一直占位，只有明确未发才释放。
    // 旧事件没有 sendId，保留其原有用量，不能靠猜测释放。
    const excluded = new Set(released.map((row) => row.id));
    for (const event of catchAllEvents) {
      const detail =
        event.detail && typeof event.detail === 'object' && !Array.isArray(event.detail)
          ? (event.detail as Record<string, unknown>)
          : null;
      if (!detail) continue;
      if (typeof detail.sendId === 'string') {
        if (excluded.has(detail.sendId)) continue;
        excluded.add(detail.sendId);
      }
      const eventMailbox =
        typeof detail.mailboxAddress === 'string' ? detail.mailboxAddress.trim().toLowerCase() : '';
      const eventDomain =
        typeof detail.recipientDomain === 'string' ? detail.recipientDomain.trim().toLowerCase() : '';
      if (eventMailbox && eventMailbox === mailboxAddress) {
        catchAllDailySent += 1;
      }
      if (eventDomain) {
        catchAllDailyByDomain.set(eventDomain, (catchAllDailyByDomain.get(eventDomain) ?? 0) + 1);
      }
    }
    return {
      dailySent,
      weeklySent,
      dailyCap,
      weeklyCap,
      domainHourlyCap,
      hourlyByDomain,
      catchAllDailySent,
      catchAllMailboxDailyCap,
      catchAllDomainDailyCap,
      catchAllDailyByDomain,
    };
  }

  private formatMinutes(total: number): string {
    const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(total)));
    const h = String(Math.floor(clamped / 60)).padStart(2, '0');
    const m = String(clamped % 60).padStart(2, '0');
    return `${h}:${m}`;
  }

  /** 只读检查目标国家当前是否处于允许发送的工作日与时段，并返回面向用户的具体说明与结构化字段。 */
  checkSendWindow(countryCode: unknown, now: Date): SendWindowCheck {
    const cc = normalizeCountry(countryCode) || '';
    const displayCc = cc || '目标国家';
    const local = recipientLocalTime(countryCode, now);
    const localTime = this.formatMinutes(local.minutes);
    const windowRange = `${this.formatMinutes(this.windowStart)}–${this.formatMinutes(this.windowEnd)}`;
    if (!this.weekdays.has(local.weekday)) {
      return {
        allowed: false,
        reasonKind: 'non_workday',
        reason: `邮件目标国家（${displayCc}）当前非工作日，已延缓推送`,
        countryCode: cc,
        localTime,
        windowRange,
        local,
      };
    }
    if (this.windowStart >= this.windowEnd || local.minutes < this.windowStart || local.minutes >= this.windowEnd) {
      return {
        allowed: false,
        reasonKind: 'outside_hours',
        reason: `邮件目标国家（${displayCc}）当前非发送时段（当地 ${localTime}，默认窗口 ${windowRange}），已延缓推送`,
        countryCode: cc,
        localTime,
        windowRange,
        local,
      };
    }
    return { allowed: true, countryCode: cc, localTime, windowRange, local };
  }

  /**
   * 逐封校验：信箱上限 → 发送窗口 → 同收件域限速 → catch-all 送达控量（收件域/信箱每日上限）。
   * 全部返回顺延（DEFER）：上限/窗口/限速都是临时的，草稿保持待发，等额度或窗口恢复；
   * 永久性拒绝（OPT_OUT/DNC/法域）在发送服务的预检里已先行判定，不经过这里。
   */
  checkDraft(state: BatchControlState, input: DraftControlInput): DraftControlVerdict {
    if (state.dailySent >= state.dailyCap) {
      return { action: 'DEFER', code: 'OUTREACH_MAILBOX_DAILY_CAP' };
    }
    if (state.weeklySent >= state.weeklyCap) {
      return { action: 'DEFER', code: 'OUTREACH_MAILBOX_WEEKLY_CAP' };
    }
    if (input.overrideSendWindow !== true) {
      const windowCheck = this.checkSendWindow(input.countryCode, input.now);
      if (!windowCheck.allowed) {
        return { action: 'DEFER', code: 'OUTREACH_WINDOW_CLOSED' };
      }
    }
    const domain = input.recipientEmail.split('@')[1]?.trim().toLowerCase() ?? '';
    if (domain && (state.hourlyByDomain.get(domain) ?? 0) >= state.domainHourlyCap) {
      return { action: 'DEFER', code: 'OUTREACH_DOMAIN_RATE_LIMITED' };
    }
    if (input.isCatchAll) {
      const effectiveMailboxCap =
        input.catchAllMailboxDailyCap !== undefined
          ? Math.min(state.catchAllMailboxDailyCap, Math.max(0, input.catchAllMailboxDailyCap))
          : state.catchAllMailboxDailyCap;
      if (state.catchAllDailySent >= effectiveMailboxCap) {
        return { action: 'DEFER', code: 'OUTREACH_CATCH_ALL_MAILBOX_DAILY_CAP' };
      }
      const effectiveDomainCap =
        input.catchAllDomainDailyCap !== undefined
          ? Math.min(state.catchAllDomainDailyCap, Math.max(0, input.catchAllDomainDailyCap))
          : state.catchAllDomainDailyCap;
      if (
        effectiveDomainCap <= 0 ||
        (domain && (state.catchAllDailyByDomain.get(domain) ?? 0) >= effectiveDomainCap)
      ) {
        return { action: 'DEFER', code: 'OUTREACH_CATCH_ALL_DOMAIN_DAILY_CAP' };
      }
    }
    return { action: 'SEND' };
  }

  mailboxAddress(): string {
    return this.mailbox;
  }
}
