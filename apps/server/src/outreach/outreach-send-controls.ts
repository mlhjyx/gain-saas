import { isKnownIsoCountry } from '@gain-saas/shared';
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
 * 未配置市场仅采用 ICU 唯一时区，不从多时区列表猜选第一项。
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
  CY: 'Asia/Nicosia',
  // Americas
  US: 'America/New_York',
  CA: 'America/Toronto',
  MX: 'America/Mexico_City',
  BR: 'America/Sao_Paulo',
  CL: 'America/Santiago',
  CO: 'America/Bogota',
  AR: 'America/Argentina/Buenos_Aires',
  PE: 'America/Lima',
  CR: 'America/Costa_Rica',
  EC: 'America/Guayaquil',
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
  UZ: 'Asia/Tashkent',
  KZ: 'Asia/Almaty',
});

const supportedZones = new Set(Intl.supportedValuesOf('timeZone'));

function countryTimezone(cc: string): string | undefined {
  if (!isKnownIsoCountry(cc)) return undefined;
  if (COUNTRY_TIMEZONE[cc]) return COUNTRY_TIMEZONE[cc];
  // Node 22 exposes ICU's region mapping as an accessor, absent in ES2023 typings.
  const locale = new Intl.Locale('und', { region: cc }) as Intl.Locale & { timeZones: string[] };
  const zones = locale.timeZones;
  return zones.length === 1 && supportedZones.has(zones[0]) ? zones[0] : undefined;
}

/** S-50：优先按已知城市匹配 IANA 时区（覆盖多时区大市场主要商业城市）。 */
export const CITY_TIMEZONE: Readonly<Record<string, string>> = Object.freeze({
  // United States
  'US:new york': 'America/New_York',
  'US:boston': 'America/New_York',
  'US:miami': 'America/New_York',
  'US:atlanta': 'America/New_York',
  'US:philadelphia': 'America/New_York',
  'US:washington': 'America/New_York',
  'US:detroit': 'America/Detroit',
  'US:charlotte': 'America/New_York',
  'US:chicago': 'America/Chicago',
  'US:houston': 'America/Chicago',
  'US:dallas': 'America/Chicago',
  'US:austin': 'America/Chicago',
  'US:minneapolis': 'America/Chicago',
  'US:denver': 'America/Denver',
  'US:salt lake city': 'America/Denver',
  'US:phoenix': 'America/Phoenix',
  'US:los angeles': 'America/Los_Angeles',
  'US:san francisco': 'America/Los_Angeles',
  'US:san jose': 'America/Los_Angeles',
  'US:san diego': 'America/Los_Angeles',
  'US:seattle': 'America/Los_Angeles',
  'US:portland': 'America/Los_Angeles',
  'US:las vegas': 'America/Los_Angeles',
  'US:anchorage': 'America/Anchorage',
  'US:honolulu': 'Pacific/Honolulu',
  // Canada
  'CA:toronto': 'America/Toronto',
  'CA:montreal': 'America/Toronto',
  'CA:ottawa': 'America/Toronto',
  'CA:halifax': 'America/Halifax',
  'CA:winnipeg': 'America/Winnipeg',
  'CA:calgary': 'America/Edmonton',
  'CA:edmonton': 'America/Edmonton',
  'CA:vancouver': 'America/Vancouver',
  // Australia
  'AU:sydney': 'Australia/Sydney',
  'AU:melbourne': 'Australia/Melbourne',
  'AU:brisbane': 'Australia/Brisbane',
  'AU:adelaide': 'Australia/Adelaide',
  'AU:perth': 'Australia/Perth',
  // Mexico & Brazil
  'MX:mexico city': 'America/Mexico_City',
  'MX:monterrey': 'America/Monterrey',
  'MX:guadalajara': 'America/Mexico_City',
  'MX:tijuana': 'America/Tijuana',
  'MX:cancun': 'America/Cancun',
  'BR:sao paulo': 'America/Sao_Paulo',
  'BR:rio de janeiro': 'America/Sao_Paulo',
  'BR:manaus': 'America/Manaus',
  'EC:puerto ayora': 'Pacific/Galapagos',
  'EC:puerto baquerizo moreno': 'Pacific/Galapagos',
  // Indonesia & Russia
  'ID:jakarta': 'Asia/Jakarta',
  'ID:surabaya': 'Asia/Jakarta',
  'ID:bali': 'Asia/Makassar',
  'ID:denpasar': 'Asia/Makassar',
  'RU:moscow': 'Europe/Moscow',
  'RU:saint petersburg': 'Europe/Moscow',
  'RU:novosibirsk': 'Asia/Novosibirsk',
  'RU:vladivostok': 'Asia/Vladivostok',
});

// A single occurrence in our limited city table is not evidence of global uniqueness.
// Keep country-free matching limited to a conservative subset.
const CITY_ONLY_TIMEZONE = new Map([
  ['novosibirsk', CITY_TIMEZONE['RU:novosibirsk']],
  ['vladivostok', CITY_TIMEZONE['RU:vladivostok']],
]);

function normalizeCityKey(city: unknown): string {
  if (typeof city !== 'string') return '';
  return city
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    formatterFor(trimmed);
    return true;
  } catch {
    return false;
  }
}

export interface RecipientTimezoneResolution {
  timezone: string | null;
  source: 'explicit' | 'city' | 'country' | 'unknown';
}

export function resolveRecipientTimezone(input: {
  countryCode?: unknown;
  city?: string | null;
  timeZone?: string | null;
}): RecipientTimezoneResolution {
  if (isValidIanaTimezone(input.timeZone)) {
    return { timezone: input.timeZone.trim(), source: 'explicit' };
  }
  const cc = normalizeCountry(input.countryCode);
  const cityKey = normalizeCityKey(input.city);
  if (cityKey) {
    const absent = input.countryCode == null || (typeof input.countryCode === 'string' && !cc);
    const byCity = absent ? CITY_ONLY_TIMEZONE.get(cityKey) : CITY_TIMEZONE[`${cc}:${cityKey}`];
    if (byCity) return { timezone: byCity, source: 'city' };
  }
  const timezone = countryTimezone(cc);
  if (timezone) return { timezone, source: 'country' };
  return { timezone: null, source: 'unknown' };
}

const WEEKDAY_INDEX: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function previousWeekday(weekday: number): number {
  return weekday === 1 ? 7 : weekday - 1;
}

export interface RecipientLocalTime {
  timezone: string;
  /** 1=周一 … 7=周日 */
  weekday: number;
  /** 当地小时 × 60 + 分钟 */
  minutes: number;
  source?: 'explicit' | 'city' | 'country' | 'unknown';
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

export function localTimeInTimezone(timezone: string, now: Date, source?: RecipientLocalTime['source']): RecipientLocalTime {
  const parts = formatterFor(timezone).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return { timezone, weekday: WEEKDAY_INDEX[get('weekday')] ?? 0, minutes: hour * 60 + minute, source };
}

export function recipientLocalTime(
  countryCode: unknown,
  now: Date,
  options?: { city?: string | null; timeZone?: string | null },
): RecipientLocalTime | null {
  const resolved = resolveRecipientTimezone({
    countryCode,
    city: options?.city,
    timeZone: options?.timeZone,
  });
  return resolved.timezone ? localTimeInTimezone(resolved.timezone, now, resolved.source) : null;
}

export interface DraftControlInput {
  recipientEmail: string;
  countryCode: unknown;
  now: Date;
  /** S-50：收件公司/联系人已知城市，优先用于时区解析。 */
  city?: string | null;
  /** S-50：显式 IANA 时区（若有）。 */
  timeZone?: string | null;
  /** S-51 / S-52 + 人工单封免限：人工单封发送不受时段/星期以及邮箱日/周/同域小时上限限制（自动任务与多封批量仍保留）。 */
  manualSingle?: boolean;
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
  reasonKind?: 'non_workday' | 'outside_hours' | 'unknown_timezone';
  reason?: string;
  /** 时区不明时不展示虚构的当地时间，需人工明确确认。 */
  timezoneUnknown?: boolean;
  warning?: string;
  countryCode: string;
  localTime?: string;
  windowRange?: string;
  local: RecipientLocalTime | null;
}

export interface HealthCheckScope {
  mailboxAddress?: string | null;
  domain?: string | null;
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
  /** S-77：各收件域本小时最早发送时间（用于推算下次可发时刻）。 */
  oldestHourlyByDomain?: Map<string, number>;
  /** S-77：本周窗口内最早发送时间（用于推算周限额恢复时刻）。 */
  oldestWeeklyAtMs?: number | null;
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
    @Inject(APP_CONFIG) private readonly config: AppConfig,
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
   * 实时熔断检查（S-81 放宽版）：
   * - 传入目标信箱/发件域时：优先仅按目标信箱与目标发件域分别核算退信率与投诉率，坏箱/坏域不连坐健康信箱；
   * - 存在无法归属到具体信箱/发件域的退信/投诉，或调用方未提供目标信箱范围时：保留工作空间级兜底保护。
   */
  async assertHealthy(
    tenant: OutreachTenant,
    now: Date = new Date(),
    scope?: HealthCheckScope,
  ): Promise<void> {
    const since = new Date(now.getTime() - this.bounceWindowDays * 86_400_000);
    const targetMailbox = scope?.mailboxAddress?.trim().toLowerCase() || null;
    const targetDomain =
      scope?.domain?.trim().toLowerCase() ||
      (targetMailbox && targetMailbox.includes('@') ? targetMailbox.split('@')[1]!.toLowerCase() : null);

    const { sends, hardRejects, replies } = await this.prisma.withWorkspace(
      tenant.workspaceId,
      async (tx) => {
        const [sendRows, rejectRows, replyRows] = await Promise.all([
          tx.outreachSend.findMany({
            where: {
              workspaceId: tenant.workspaceId,
              status: 'SENT',
              sentAt: { gte: since },
            },
            select: { mailboxAddress: true },
          }),
          tx.outreachSend.findMany({
            where: {
              workspaceId: tenant.workspaceId,
              status: 'FAILED',
              bounceType: 'HARD',
              createdAt: { gte: since },
            },
            select: { mailboxAddress: true },
          }),
          // 沿用 #408 口径：DSN 退信仅统计已确认硬退（bounceType = 'HARD'），软退信不计入熔断。
          tx.outreachReply.findMany({
            where: {
              workspaceId: tenant.workspaceId,
              OR: [
                { kind: 'BOUNCE', bounceType: 'HARD' },
                { kind: 'COMPLAINT' },
              ],
              receivedAt: { gte: since },
            },
            select: {
              kind: true,
              followupMessage: {
                select: {
                  mailbox: { select: { address: true } },
                  thread: { select: { mailbox: { select: { address: true } } } },
                },
              },
            },
          }),
        ]);
        return { sends: sendRows, hardRejects: rejectRows, replies: replyRows };
      },
    );

    const domainOf = (addr: string | null | undefined): string | null => {
      const clean = addr?.trim().toLowerCase() ?? '';
      const at = clean.indexOf('@');
      return at > 0 && at < clean.length - 1 ? clean.slice(at + 1) : null;
    };

    const replyMailbox = (row: (typeof replies)[number]): string | null => {
      const addr =
        row.followupMessage?.mailbox?.address ??
        row.followupMessage?.thread?.mailbox?.address ??
        null;
      return addr ? addr.trim().toLowerCase() : null;
    };

    const checkThresholds = (
      sendsCount: number,
      hardRejectsCount: number,
      dsnBouncesCount: number,
      complaintsCount: number,
      label: string,
    ) => {
      const attempts = sendsCount + hardRejectsCount;
      const bounces = dsnBouncesCount + hardRejectsCount;
      if (attempts >= this.bounceMinSample && bounces / attempts >= this.bounceRateHalt) {
        throw new ConflictException({
          error: {
            code: 'OUTREACH_MAILBOX_PAUSED',
            message: `${label}滚动 ${this.bounceWindowDays} 天退信率 ${(bounces / attempts * 100).toFixed(1)}% 超过 ${(this.bounceRateHalt * 100).toFixed(1)}% 熔断线，已暂停发信`,
          },
        });
      }
      if (sendsCount >= this.complaintMinSample && complaintsCount / sendsCount >= this.complaintRateHalt) {
        throw new ConflictException({
          error: {
            code: 'OUTREACH_DOMAIN_PAUSED',
            message: `${label}滚动 ${this.bounceWindowDays} 天投诉率 ${(complaintsCount / sendsCount * 100).toFixed(2)}% 超过 ${(this.complaintRateHalt * 100).toFixed(2)}% 红线，已暂停发信`,
          },
        });
      }
    };

    if (targetMailbox || targetDomain) {
      let unattributedBounces = 0;
      let unattributedComplaints = 0;
      let mbBounces = 0;
      let mbComplaints = 0;
      let domBounces = 0;
      let domComplaints = 0;
      for (const r of replies) {
        const mb = replyMailbox(r);
        const dom = domainOf(mb);
        if (!mb) {
          if (r.kind === 'BOUNCE') unattributedBounces += 1;
          else if (r.kind === 'COMPLAINT') unattributedComplaints += 1;
          continue;
        }
        if (targetMailbox && mb === targetMailbox) {
          if (r.kind === 'BOUNCE') mbBounces += 1;
          else if (r.kind === 'COMPLAINT') mbComplaints += 1;
        }
        if (targetDomain && dom === targetDomain) {
          if (r.kind === 'BOUNCE') domBounces += 1;
          else if (r.kind === 'COMPLAINT') domComplaints += 1;
        }
      }

      if (targetMailbox) {
        const mbSends = sends.filter((s) => s.mailboxAddress?.trim().toLowerCase() === targetMailbox).length;
        const mbHardRejects = hardRejects.filter((s) => s.mailboxAddress?.trim().toLowerCase() === targetMailbox).length;
        checkThresholds(mbSends, mbHardRejects, mbBounces, mbComplaints,
          this.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED ? '所选信箱' : `信箱 ${targetMailbox} `);
      }
      if (targetDomain) {
        const domSends = sends.filter((s) => domainOf(s.mailboxAddress) === targetDomain).length;
        const domHardRejects = hardRejects.filter((s) => domainOf(s.mailboxAddress) === targetDomain).length;
        checkThresholds(domSends, domHardRejects, domBounces, domComplaints,
          this.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED ? '所选发件域' : `发件域 ${targetDomain} `);
      }

      // 存在来源不明的退信或投诉（含缺信箱归属的历史记录）时，保留空间级兜底保护。
      const unattributedRejects = hardRejects.filter((s) => !s.mailboxAddress?.trim()).length;
      if (unattributedBounces > 0 || unattributedComplaints > 0 || unattributedRejects > 0) {
        const totalDsnBounces = replies.filter((r) => r.kind === 'BOUNCE').length;
        const totalComplaints = replies.filter((r) => r.kind === 'COMPLAINT').length;
        checkThresholds(sends.length, hardRejects.length, totalDsnBounces, totalComplaints, '本空间（含来源未明记录）');
      }
      return;
    }

    const totalDsnBounces = replies.filter((r) => r.kind === 'BOUNCE').length;
    const totalComplaints = replies.filter((r) => r.kind === 'COMPLAINT').length;
    checkThresholds(sends.length, hardRejects.length, totalDsnBounces, totalComplaints, '本空间');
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
    const [ledgerDaily, ledgerWeekly, oldestWeeklyRow, hourlyRows, unconfirmed, catchAllEvents, released] =
      await this.prisma.withWorkspace(workspaceId, (tx) =>
        Promise.all([
          tx.outreachSend.count({ where: acceptedSince(dayStart) }),
          tx.outreachSend.count({ where: acceptedSince(weekStart) }),
          tx.outreachSend.findFirst({
            where: acceptedSince(weekStart),
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true, sentAt: true },
          }),
          tx.outreachSend.findMany({
            where: acceptedSince(hourStart),
            select: { recipientEmail: true, createdAt: true, sentAt: true },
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
    const oldestHourlyByDomain = new Map<string, number>();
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
      const ts = (('sentAt' in row && row.sentAt instanceof Date) ? row.sentAt : row.createdAt).getTime();
      const prev = oldestHourlyByDomain.get(domain);
      if (prev === undefined || ts < prev) oldestHourlyByDomain.set(domain, ts);
    }
    const oldestWeeklyCandidates = [
      oldestWeeklyRow ? (oldestWeeklyRow.sentAt ?? oldestWeeklyRow.createdAt).getTime() : null,
      ...unconfirmed.map((row) => row.createdAt.getTime()),
    ].filter((ts): ts is number => ts !== null);
    const oldestWeeklyAtMs = oldestWeeklyCandidates.length ? Math.min(...oldestWeeklyCandidates) : null;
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
      oldestHourlyByDomain,
      oldestWeeklyAtMs,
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

  /**
   * 只读检查目标国家/城市当前是否处于允许发送的工作日与时段（S-50 / S-85）：
   * - S-50：优先用已知城市时区，其次国家默认时区；时区不明须明确确认；
   * - S-85：支持跨午夜时段（windowStart > windowEnd）；起止相等仍视为无效配置拒绝。
   */
  checkSendWindow(
    countryCode: unknown,
    now: Date,
    options?: { city?: string | null; timeZone?: string | null; manualTimezoneOverrideConfirmed?: boolean },
  ): SendWindowCheck {
    const cc = normalizeCountry(countryCode) || '';
    const displayCc = cc || '目标国家';
    const resolved = resolveRecipientTimezone({
      countryCode,
      city: options?.city,
      timeZone: options?.timeZone,
    });
    const windowRange = `${this.formatMinutes(this.windowStart)}–${this.formatMinutes(this.windowEnd)}`;
    if (!resolved.timezone) {
      const confirmed = options?.manualTimezoneOverrideConfirmed === true && this.windowStart !== this.windowEnd;
      const warning = confirmed
        ? `无法识别收件人所在时区（${displayCc}），已由人工确认跳过时区检查`
        : `无法识别收件人所在时区（${displayCc}），请人工核对当地作息并确认发送`;
      return {
        allowed: confirmed,
        timezoneUnknown: true,
        warning,
        ...(!confirmed && { reasonKind: 'unknown_timezone' as const, reason: warning }),
        countryCode: cc,
        windowRange,
        local: null,
      };
    }
    const local = localTimeInTimezone(resolved.timezone, now, resolved.source);
    const localTime = this.formatMinutes(local.minutes);
    if (this.windowStart === this.windowEnd) {
      return {
        allowed: false,
        reasonKind: 'outside_hours',
        reason: `发送窗口配置无效（起止时间相同：${windowRange}），已暂停自动推送`,
        countryCode: cc, localTime, windowRange, local,
      };
    }
    const crossesMidnight = this.windowStart > this.windowEnd;
    if (!crossesMidnight) {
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
      if (local.minutes < this.windowStart || local.minutes >= this.windowEnd) {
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

    // S-85：跨午夜窗口（如 22:00–06:00）：午夜前段看当天星期，午夜后段看前一天星期。
    if (local.minutes >= this.windowStart) {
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
      return { allowed: true, countryCode: cc, localTime, windowRange, local };
    }
    if (local.minutes < this.windowEnd) {
      if (!this.weekdays.has(previousWeekday(local.weekday))) {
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
      return { allowed: true, countryCode: cc, localTime, windowRange, local };
    }
    return {
      allowed: false,
      reasonKind: 'outside_hours',
      reason: `邮件目标国家（${displayCc}）当前非发送时段（当地 ${localTime}，跨午夜窗口 ${windowRange}），已延缓推送`,
      countryCode: cc,
      localTime,
      windowRange,
      local,
    };
  }

  /**
   * S-77：按顺延原因计算下次可发时刻（支持普通窗口、跨午夜窗口、UTC 日限、滚动小时/周限），
   * 避免固定 30 分钟空轮询或错过窗口开启时刻。
   */
  computeNextSendableAt(
    code: string,
    ctx: {
      now: Date;
      countryCode?: unknown;
      city?: string | null;
      timeZone?: string | null;
      recipientEmail?: string;
      state?: BatchControlState;
      fallbackSeconds?: number;
    },
  ): Date {
    const nowMs = ctx.now.getTime();
    const minWakeMs = nowMs + 60_000;
    const fallbackMs = nowMs + Math.max(60, ctx.fallbackSeconds ?? 1800) * 1000;

    if (
      code === 'OUTREACH_MAILBOX_DAILY_CAP' ||
      code === 'OUTREACH_CATCH_ALL_MAILBOX_DAILY_CAP' ||
      code === 'OUTREACH_CATCH_ALL_DOMAIN_DAILY_CAP'
    ) {
      const nextUtcMidnight = Date.UTC(
        ctx.now.getUTCFullYear(),
        ctx.now.getUTCMonth(),
        ctx.now.getUTCDate() + 1,
        0,
        1,
        0,
      );
      return new Date(Math.max(minWakeMs, nextUtcMidnight));
    }

    if (code === 'OUTREACH_DOMAIN_RATE_LIMITED') {
      const domain = ctx.recipientEmail?.split('@')[1]?.trim().toLowerCase() ?? '';
      const oldest = domain ? ctx.state?.oldestHourlyByDomain?.get(domain) : undefined;
      if (oldest !== undefined) {
        return new Date(Math.max(minWakeMs, oldest + 3_600_000 + 60_000));
      }
      return new Date(Math.max(minWakeMs, nowMs + 3_600_000));
    }

    if (code === 'OUTREACH_MAILBOX_WEEKLY_CAP') {
      const oldest = ctx.state?.oldestWeeklyAtMs;
      if (typeof oldest === 'number' && Number.isFinite(oldest)) {
        return new Date(Math.max(minWakeMs, oldest + 7 * 86_400_000 + 60_000));
      }
      return new Date(fallbackMs);
    }

    if (code === 'OUTREACH_WINDOW_CLOSED') {
      if (this.windowStart === this.windowEnd) return new Date(fallbackMs);
      const resolved = resolveRecipientTimezone({
        countryCode: ctx.countryCode,
        city: ctx.city,
        timeZone: ctx.timeZone,
      });
      if (!resolved.timezone) return new Date(fallbackMs);
      // 最多向前扫描 8 天，每次精确跳至当天/次日 windowStart 并校准夏令时偏移。
      let probeMs = Math.ceil(minWakeMs / 60_000) * 60_000;
      const maxHorizonMs = nowMs + 8 * 86_400_000;
      for (let guard = 0; guard < 32 && probeMs <= maxHorizonMs; guard += 1) {
        const probeDate = new Date(probeMs);
        const check = this.checkSendWindow(ctx.countryCode, probeDate, {
          city: ctx.city,
          timeZone: resolved.timezone,
        });
        if (check.allowed) return probeDate;
        if (!check.local) return new Date(fallbackMs);
        const minutesNow = check.local.minutes;
        let deltaMinutes: number;
        if (minutesNow < this.windowStart) {
          deltaMinutes = this.windowStart - minutesNow;
        } else {
          deltaMinutes = 1440 - minutesNow + this.windowStart;
        }
        // DST 切换日可能偏移 60 分钟，保守少跳一步再精调。
        const candidateMs = probeMs + Math.max(1, deltaMinutes) * 60_000;
        const candidateLocal = localTimeInTimezone(resolved.timezone, new Date(candidateMs), resolved.source);
        const diff = this.windowStart - candidateLocal.minutes;
        if (Math.abs(diff) <= 120 && diff !== 0) {
          probeMs = Math.max(probeMs + 60_000, candidateMs + diff * 60_000);
        } else {
          probeMs = candidateMs;
        }
      }
      return new Date(fallbackMs);
    }

    return new Date(fallbackMs);
  }

  /**
   * 逐封校验：信箱上限 → 发送窗口 → 同收件域限速 → catch-all 送达控量（收件域/信箱每日上限）。
   * - S-51 / S-52 + 人工单封免限：manualSingle=true（人工单封发送）跳过发送时段、星期、邮箱日/周上限与同域小时上限；
   *   自动队列任务（worker）与多封批量发信仍严格执行全部限额与发送窗口；
   * - catch-all 送达风险控量与永久性合规门禁（OPT_OUT/DNC/禁运/制裁/熔断）始终严格保留。
   */
  checkDraft(state: BatchControlState, input: DraftControlInput): DraftControlVerdict {
    const manualSingle = input.manualSingle === true;
    if (!manualSingle) {
      if (state.dailySent >= state.dailyCap) {
        return { action: 'DEFER', code: 'OUTREACH_MAILBOX_DAILY_CAP' };
      }
      if (state.weeklySent >= state.weeklyCap) {
        return { action: 'DEFER', code: 'OUTREACH_MAILBOX_WEEKLY_CAP' };
      }
    }
    // A single selection alone does not confirm an unknown timezone.
    const windowCheck = this.checkSendWindow(input.countryCode, input.now, {
      city: input.city,
      timeZone: input.timeZone,
      manualTimezoneOverrideConfirmed: input.overrideSendWindow === true,
    });
    if (!windowCheck.allowed && (windowCheck.timezoneUnknown || (!manualSingle && input.overrideSendWindow !== true))) {
      return { action: 'DEFER', code: 'OUTREACH_WINDOW_CLOSED' };
    }
    const domain = input.recipientEmail.split('@')[1]?.trim().toLowerCase() ?? '';
    if (!manualSingle && domain && (state.hourlyByDomain.get(domain) ?? 0) >= state.domainHourlyCap) {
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
