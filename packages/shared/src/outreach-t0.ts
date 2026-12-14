/**
 * D3 法域合规多通道外联规则与 T0 轻外联纯函数（server 与 web 共用，零漂移）。
 * 与引擎 multi-channel-playbook.ts 对齐：
 * - DE / AT / CH / CA / AE / SA：严格同意制（CONSENT_REQUIRED），无显式 OPT_IN 禁止冷邮；
 * - GB / UK：缺少可核验的订阅者和本次用途依据，营销邮件待核，送达风险另判；
 * - US / FR / 其余 EU / 合法 ISO 国家：OPT_OUT（SMTP 发送门仍按 US 地址 / FR 来源告知校验页脚）；
 * - 缺失/非法国家代码或禁运国（KP / IR / SY / CU）：REVIEW_REQUIRED（fail-closed）；
 * - 主动外呼 WhatsApp（wa.me）：仅拉美/亚非拉温热白名单市场 + 有效号码 + 非禁联 + 带退订提示时放行；
 * - 禁联（suppressed）或制裁冻结（sanctionsHold）：一票否决全部 4 个 T0 触达动作。
 */

export type D3JurisdictionPolicy = 'CONSENT_REQUIRED' | 'OPT_OUT' | 'REVIEW_REQUIRED';
export type T0ConsentState = 'OPT_IN' | 'OPT_OUT' | 'UNKNOWN' | 'MISSING';
export type T0ChannelKey = 'mailto' | 'linkedin' | 'whatsapp' | 'form';

export const PUBLISHED_NUMBER_CHANNELS = [
  'phone', 'whatsapp', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao',
] as const;
export type PublishedNumberChannel = (typeof PUBLISHED_NUMBER_CHANNELS)[number];
export type T0TouchChannel = T0ChannelKey | PublishedNumberChannel;
export type PublishedNumberAction = 'open' | 'copy';

export interface PublishedNumberActionInput {
  id: string;
  action: PublishedNumberAction;
  target: string;
  confirmedSourceUrl?: string;
}

export type PublishedNumberActionVerdict =
  | { allowed: true }
  | { allowed: false; reasonCode:
      | 'DNC_UNAVAILABLE'
      | 'SUPPRESSED'
      | 'SANCTIONS_HOLD'
      | 'CALL_BASIS_REQUIRED'
      | 'SOURCE_CONFIRMATION_REQUIRED' };

interface PublishedNumberActionTarget {
  channel: PublishedNumberChannel;
  outreachPhoneE164?: string | null;
  phoneExt?: string | null;
  actionHref: string | null;
  copyValue: string | null;
}

const PUBLISHED_NUMBER_E164 = /^\+[1-9]\d{6,14}$/u;
const MESSAGING_HOSTS: Partial<Record<PublishedNumberChannel, readonly string[]>> = {
  whatsapp: ['wa.me', 'api.whatsapp.com', 'www.whatsapp.com', 'whatsapp.com'],
  telegram: ['t.me', 'telegram.me'],
  line: ['line.me', 'lin.ee'],
  zalo: ['zalo.me'],
  viber: ['invite.viber.com', 'chats.viber.com'],
  kakao: ['pf.kakao.com', 'open.kakao.com'],
};

export function publishedNumberActionValue(
  row: PublishedNumberActionTarget,
  action: PublishedNumberAction,
): string | null {
  const value = (action === 'open' ? row.actionHref : row.copyValue)?.trim();
  if (!value || value.length > 500 || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  const phone = row.outreachPhoneE164;
  if (phone != null && !PUBLISHED_NUMBER_E164.test(phone)) return null;
  if (row.channel === 'phone' && !phone) return null;
  if (action === 'copy') return value;

  if (row.channel === 'phone') {
    if (!/^tel:\+?\d{5,15}(?:;ext=\d{1,8})?$/iu.test(value)) return null;
    const ext = row.phoneExt;
    return ext && !/^\d{1,8}$/u.test(ext) ? null : `tel:${phone}${ext ? `;ext=${ext}` : ''}`;
  }
  if (row.channel === 'viber' && phone &&
    value === `viber://chat?number=${encodeURIComponent(phone)}`) {
    return value;
  }
  if (!/^https:\/\//iu.test(value)) return null;
  try {
    const url = new URL(value);
    if (!MESSAGING_HOSTS[row.channel]?.includes(url.hostname) || url.username || url.password ||
      url.port || url.pathname === '/') {
      return null;
    }
    if (row.channel === 'whatsapp') {
      // Direct manual chat, with no prefilled text or other URL parameters.
      if (phone) return `https://wa.me/${phone.slice(1)}`;
      return url.hostname === 'wa.me' && /^\/message\/[a-z0-9_-]{4,128}\/?$/iu.test(url.pathname)
        ? `${url.origin}${url.pathname}` : null;
    }
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}


export const STRICT_CONSENT_COUNTRIES: ReadonlySet<string> = new Set([
  'DE',
  'AT',
  'CH',
  'CA',
  'AE',
  'SA',
]);

export const EMBARGOED_COUNTRIES: ReadonlySet<string> = new Set(['KP', 'IR', 'SY', 'CU']);

export const EU_EEA_COUNTRIES: ReadonlySet<string> = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR',
  'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL',
  'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO',
]);

export const WARM_MANUAL_WHATSAPP_COUNTRIES: ReadonlySet<string> = new Set([
  'BR', 'MX', 'CO', 'CL', 'PE', 'AR', 'IN', 'ID', 'MY', 'TH', 'VN', 'PH', 'ZA',
]);

/** 标准 ISO 3166-1 alpha-2（含 UK 别名，剔除禁运国与保留测试码 XX/ZZ）。 */
const KNOWN_ISO_COUNTRIES: ReadonlySet<string> = new Set([
  'AD', 'AE', 'AF', 'AG', 'AI', 'AL', 'AM', 'AO', 'AQ', 'AR', 'AS', 'AT', 'AU', 'AW', 'AX', 'AZ',
  'BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH', 'BI', 'BJ', 'BL', 'BM', 'BN', 'BO', 'BQ', 'BR', 'BS', 'BT', 'BV', 'BW', 'BY', 'BZ',
  'CA', 'CC', 'CD', 'CF', 'CG', 'CH', 'CI', 'CK', 'CL', 'CM', 'CN', 'CO', 'CR', 'CV', 'CW', 'CX', 'CY', 'CZ',
  'DE', 'DJ', 'DK', 'DM', 'DO', 'DZ',
  'EC', 'EE', 'EG', 'EH', 'ER', 'ES', 'ET',
  'FI', 'FJ', 'FK', 'FM', 'FO', 'FR',
  'GA', 'GB', 'GD', 'GE', 'GF', 'GG', 'GH', 'GI', 'GL', 'GM', 'GN', 'GP', 'GQ', 'GR', 'GS', 'GT', 'GU', 'GW', 'GY',
  'HK', 'HM', 'HN', 'HR', 'HT', 'HU',
  'ID', 'IE', 'IL', 'IM', 'IN', 'IO', 'IQ', 'IS', 'IT',
  'JE', 'JM', 'JO', 'JP',
  'KE', 'KG', 'KH', 'KI', 'KM', 'KN', 'KR', 'KW', 'KY', 'KZ',
  'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV', 'LY',
  'MA', 'MC', 'MD', 'ME', 'MF', 'MG', 'MH', 'MK', 'ML', 'MM', 'MN', 'MO', 'MP', 'MQ', 'MR', 'MS', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ',
  'NA', 'NC', 'NE', 'NF', 'NG', 'NI', 'NL', 'NO', 'NP', 'NR', 'NU', 'NZ',
  'OM',
  'PA', 'PE', 'PF', 'PG', 'PH', 'PK', 'PL', 'PM', 'PN', 'PR', 'PS', 'PT', 'PW', 'PY',
  'QA',
  'RE', 'RO', 'RS', 'RU', 'RW',
  'SA', 'SB', 'SC', 'SD', 'SE', 'SG', 'SH', 'SI', 'SJ', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV', 'SX', 'SZ',
  'TC', 'TD', 'TF', 'TG', 'TH', 'TJ', 'TK', 'TL', 'TM', 'TN', 'TO', 'TR', 'TT', 'TV', 'TW', 'TZ',
  'UA', 'UG', 'UK', 'UM', 'US', 'UY', 'UZ',
  'VA', 'VC', 'VE', 'VG', 'VI', 'VN', 'VU',
  'WF', 'WS',
  'YE', 'YT',
  'ZA', 'ZM', 'ZW',
]);

const UK_CORPORATE_SUFFIX_RE =
  /\b(?:ltd\.?|limited|plc|p\.l\.c\.|llp|l\.l\.p\.|lp|cic|cio|inc\.?|corp\.?)\b/i;

const EMAIL_SIMPLE_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export function normalizeCountryCode(countryCode: unknown): string {
  return typeof countryCode === 'string' ? countryCode.trim().toUpperCase() : '';
}

export function isKnownIsoCountry(countryCode: unknown): boolean {
  const cc = normalizeCountryCode(countryCode);
  return cc.length === 2 && KNOWN_ISO_COUNTRIES.has(cc);
}

/**
 * @deprecated 仅兼容旧的名称匹配调用。名称后缀不能证明订阅者身份或许可。
 */
export function isUkCorporateSubscriber(companyName?: string | null): boolean {
  return typeof companyName === 'string' && UK_CORPORATE_SUFFIX_RE.test(companyName.trim());
}

export function resolveD3JurisdictionPolicy(
  countryCode: unknown,
  _opts?: { companyName?: string | null },
): D3JurisdictionPolicy {
  const country = normalizeCountryCode(countryCode);
  if (!country || country.length !== 2 || EMBARGOED_COUNTRIES.has(country)) {
    return 'REVIEW_REQUIRED';
  }
  // 现有营销入口没有绑定收件目标、来源、时间和本次用途的独立证据。
  // OPT_IN、公司名或曾有来询均不能证明这封邮件是对所请求内容的答复。
  if (country === 'GB' || country === 'UK') return 'REVIEW_REQUIRED';
  if (STRICT_CONSENT_COUNTRIES.has(country)) {
    return 'CONSENT_REQUIRED';
  }
  if (KNOWN_ISO_COUNTRIES.has(country)) {
    return 'OPT_OUT';
  }
  return 'REVIEW_REQUIRED';
}

export function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isSafeLinkedinUrl(raw: unknown): raw is string {
  if (!isSafeHttpUrl(raw)) return false;
  try {
    const host = new URL(raw.trim()).hostname.toLowerCase();
    return host === 'linkedin.com' || host.endsWith('.linkedin.com');
  } catch {
    return false;
  }
}

export function normalizeWebsiteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed.replace(/^\/+/, '')}`;
}

export function normalizePhoneDigits(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const waMatch = /(?:wa\.me\/|api\.whatsapp\.com\/send\?[^#]*phone=)(\+?\d[\d\s\-()]{5,20})/i.exec(
    trimmed,
  );
  const candidate = waMatch ? waMatch[1]! : trimmed;
  const digits = candidate.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return digits;
}

export function maskEmailLocalPart(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return '***';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (local.length <= 1) return `*@${domain}`;
  return `${local[0]}***@${domain}`;
}

export function buildMailtoHref(email: string, subject: string, body: string): string | null {
  const clean = email.trim().replace(/[\r\n]/g, '');
  if (!EMAIL_SIMPLE_RE.test(clean)) return null;
  const params = [
    `subject=${encodeURIComponent(subject.trim())}`,
    `body=${encodeURIComponent(body.trim())}`,
  ].join('&');
  return `mailto:${clean}?${params}`;
}

export const WHATSAPP_OPTOUT_FOOTER = 'Reply STOP if you prefer not to hear from us.';

export function buildWhatsappHref(phoneOrUrl: string, message: string): string | null {
  const digits = normalizePhoneDigits(phoneOrUrl);
  if (!digits) return null;
  const trimmed = message.trim();
  const hasOptOut = /\bstop\b|退订|opt[\s-]?out/i.test(trimmed);
  const text = trimmed
    ? hasOptOut
      ? trimmed
      : `${trimmed}\n\n${WHATSAPP_OPTOUT_FOOTER}`
    : WHATSAPP_OPTOUT_FOOTER;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

const GENERIC_OUTREACH_GREETINGS: Readonly<Record<string, string>> = Object.freeze({
  de: 'Guten Tag,',
  it: 'Buongiorno,',
  es: 'Hola,',
  pt: 'Olá,',
  fr: 'Bonjour,',
  nl: 'Goedendag,',
  en: 'Hello,',
});

const COUNTRY_TO_OUTREACH_LANG: Readonly<Record<string, string>> = Object.freeze({
  DE: 'de',
  AT: 'de',
  CH: 'de',
  IT: 'it',
  ES: 'es',
  MX: 'es',
  CL: 'es',
  CO: 'es',
  AR: 'es',
  PT: 'pt',
  BR: 'pt',
  FR: 'fr',
  BE: 'fr',
  LU: 'fr',
  NL: 'nl',
});

const GENERIC_GREETING_PREFIX_RE =
  /^(?:hi|hello|dear|hallo|guten\s+tag|bonjour|buongiorno|hola|ol[áa]|goedendag)\b/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 目标语言的通用无姓名问候（与引擎 contact-name-review 保持一致）。 */
export function genericOutreachGreeting(language?: string | null): string {
  const lang = (language ?? 'en').trim().toLowerCase().slice(0, 2);
  return (Object.prototype.hasOwnProperty.call(GENERIC_OUTREACH_GREETINGS, lang)
    ? GENERIC_OUTREACH_GREETINGS[lang]
    : GENERIC_OUTREACH_GREETINGS.en) as string;
}

/** 按两位国家代码返回目标语言通用问候（未核实推测姓名不得当真名称呼）。 */
export function genericOutreachGreetingForCountry(countryCode?: string | null): string {
  const cc = normalizeCountryCode(countryCode);
  const lang = Object.prototype.hasOwnProperty.call(COUNTRY_TO_OUTREACH_LANG, cc)
    ? COUNTRY_TO_OUTREACH_LANG[cc]
    : 'en';
  return genericOutreachGreeting(lang);
}

/**
 * 当姓名处于邮箱推测待核状态时，若正文首句仍直接用该推测姓名作称呼（如 `Hi Anna Mueller,`），
 * 将首句称呼替换为目标语言通用问候（如 `Guten Tag,` / `Hello,`）。
 */
export function replaceDerivedNameGreeting(
  body: string,
  contactName?: string | null,
  countryCode?: string | null,
): string {
  const raw = body ?? '';
  const trimmed = raw.trimStart();
  const fullName = (contactName ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed || !fullName) return raw;
  const parts = fullName.split(' ');
  const namePatterns = [escapeRegExp(fullName)];
  const firstToken = parts[0] ?? '';
  if (firstToken.length >= 2 && firstToken.toLowerCase() !== fullName.toLowerCase()) {
    namePatterns.push(escapeRegExp(firstToken));
  }
  const lastToken = parts.length >= 2 ? (parts[parts.length - 1] ?? '') : '';
  if (
    lastToken.length >= 2 &&
    lastToken.toLowerCase() !== fullName.toLowerCase() &&
    lastToken.toLowerCase() !== firstToken.toLowerCase()
  ) {
    namePatterns.push(escapeRegExp(lastToken));
  }
  const salutationRe = new RegExp(
    `^(?:hi|hello|dear|hallo|guten\\s+tag|bonjour|buongiorno|hola|ol[áa]|goedendag)\\s+(?:(?:mr\\.?|ms\\.?|mrs\\.?|dr\\.?|herr|frau)\\s+)?(?:${namePatterns.join('|')})\\s*[,:!]?`,
    'iu',
  );
  if (!salutationRe.test(trimmed)) return raw;
  const leadingWs = raw.slice(0, raw.length - trimmed.length);
  const generic = genericOutreachGreetingForCountry(countryCode);
  return `${leadingWs}${trimmed.replace(salutationRe, generic)}`;
}

export function buildLinkedInIcebreaker(input: {
  companyName?: string | null;
  contactName?: string | null;
  nameDerivedPendingReview?: boolean;
  countryCode?: string | null;
  body?: string | null;
}): string {
  const derivedPending = Boolean(input.nameDerivedPendingReview);
  const rawContact = (input.contactName ?? '').trim();
  const contact = derivedPending ? '' : rawContact;
  const company = (input.companyName ?? '').trim();
  const normalizedBody = (input.body ?? '').replace(/\s+/g, ' ').trim();
  const rawBody = derivedPending
    ? replaceDerivedNameGreeting(normalizedBody, rawContact, input.countryCode)
    : normalizedBody;
  const greeting = derivedPending
    ? `${genericOutreachGreetingForCountry(input.countryCode)} `
    : contact
      ? `Hi ${contact}, `
      : company
        ? `Hi ${company} team, `
        : 'Hi, ';
  const core =
    rawBody ||
    (company
      ? `reaching out regarding B2B supply collaboration with ${company}. Happy to share specs and lead times.`
      : 'reaching out regarding B2B supply collaboration. Happy to share product specs and lead times.');
  const combined = rawBody && GENERIC_GREETING_PREFIX_RE.test(rawBody)
    ? rawBody
    : `${greeting}${core}`;
  if (combined.length <= 300) return combined;
  return `${combined.slice(0, 297).trimEnd()}...`;
}

export type WorkspaceSuppressionChannelType = 'email' | 'phone' | 'whatsapp';

/** 渠道级禁联状态（与引擎工作空间禁联与平台硬退信口径一致）。 */
export interface ChannelSuppressionStatus {
  suppressed: boolean;
  reason: string | null;
  actorId: string | null;
  suppressedAt: string | null;
  revocable: boolean;
  scope: 'workspace' | 'global' | null;
}

const ENGINE_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const IPV4_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * 与引擎 suppression-value.ts / clean.ts / canonical-domain.ts 完全对齐的渠道值规范化：
 * - email：严格 ASCII 邮箱正则、本地部分 1..64 且无首尾点/连续点、域名剥离前导 `www.` 与尾点、
 *   拒绝 IP 字面量并校验每段 DNS label；
 * - phone / whatsapp：提取 wa.me / ?phone= / tel: / 00 / + 并规范为 E.164（+ 加 7–15 位非 0 开头数字）。
 */
export function canonicalizeSuppressionChannel(
  type: WorkspaceSuppressionChannelType,
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (type === 'email') {
    if (trimmed.length > 256) return null;
    const email = trimmed.toLowerCase();
    if (email.length > 254 || !ENGINE_EMAIL_RE.test(email)) return null;
    const sep = email.lastIndexOf('@');
    const local = email.slice(0, sep);
    if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
      return null;
    }
    const domain = email
      .slice(sep + 1)
      .replace(/^(?:www\.)+/u, '')
      .replace(/\.+$/u, '');
    if (!domain || domain.length > 253 || !domain.includes('.') || IPV4_LITERAL_RE.test(domain)) {
      return null;
    }
    const labels = domain.split('.');
    if (labels.some((label) => !label || label.length > 63 || !DNS_LABEL_RE.test(label))) {
      return null;
    }
    return `${local}@${domain}`;
  }
  if (trimmed.length > 128) return null;
  let candidate = trimmed;
  const waPath = /^(?:https?:\/\/)?(?:www\.)?wa\.me\/(\+?[0-9][0-9\s\-().]{5,30})/iu.exec(candidate);
  if (waPath) {
    candidate = `+${waPath[1]!.replace(/\D/gu, '')}`;
  } else {
    const waApi = /[?&]phone=(\+?[0-9][0-9\s\-().]{5,30})/iu.exec(candidate);
    if (waApi) {
      candidate = `+${waApi[1]!.replace(/\D/gu, '')}`;
    } else {
      candidate = candidate.replace(/^tel:/iu, '').trim();
    }
  }
  const normalized = candidate.replace(/^00/u, '+').replace(/[^\d+]/gu, '');
  if (!normalized.startsWith('+')) return null;
  const digits = normalized.slice(1).replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return null;
  return `+${digits}`;
}

export interface T0ChannelEvaluationInput {
  countryCode?: string | null;
  companyName?: string | null;
  contactName?: string | null;
  /** 为 true 时表示 contactName 仅由邮箱推测待核，不将其拼入领英按人名搜索关键词。 */
  nameDerivedPendingReview?: boolean;
  email?: string | null;
  phone?: string | null;
  whatsappUrl?: string | null;
  linkedinUrl?: string | null;
  formUrl?: string | null;
  consentStatus?: T0ConsentState;
  suppressed?: boolean;
  emailSuppressed?: boolean;
  phoneSuppressed?: boolean;
  whatsappSuppressed?: boolean;
  sanctionsHold?: boolean;
  dncCheckFailed?: boolean;
  /** S-114：非 13 个温热国家时，仅当本空间活跃账号下目标号码本身有客户来信会话，才允许回复（不放开冷启动）。 */
  verifiedInboundConversation?: boolean;
}

export interface T0ChannelVerdict {
  allowed: boolean;
  reasonCode: string | null;
}

export interface T0LinkedInVerdict extends T0ChannelVerdict {
  mode: 'direct' | 'search';
  url: string | null;
}

export interface T0WhatsappVerdict extends T0ChannelVerdict {
  normalizedPhone: string | null;
  /** S-114：仅因本空间活跃账号下目标号码本身存在来信会话而放行的回复模式（非温热国家冷启动）。 */
  replyOnly?: boolean;
  /** S-114：服务端核实命中的来信会话 ID（供前端打开原会话，不作冷启动）。 */
  verifiedConversationId?: string | null;
  /** S-114：服务端核实命中的最近一条来信时间（ISO 字符串）。 */
  verifiedLastInboundAt?: string | null;
}

export interface T0FormVerdict extends T0ChannelVerdict {
  url: string | null;
}

export interface T0EvaluationResult {
  countryCode: string;
  jurisdictionPolicy: D3JurisdictionPolicy;
  blockedAll: boolean;
  blockCode: 'SUPPRESSED' | 'SANCTIONS_HOLD' | 'DNC_UNAVAILABLE' | null;
  advisoryCode?: 'JURISDICTION_UK_ADVISORY' | 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY' | null;
  complianceTag: string;
  recommendedSequence: readonly T0ChannelKey[];
  channels: {
    mailto: T0ChannelVerdict;
    linkedin: T0LinkedInVerdict;
    whatsapp: T0WhatsappVerdict;
    form: T0FormVerdict;
  };
}

export function evaluateT0Channels(input: T0ChannelEvaluationInput): T0EvaluationResult {
  const countryCode = normalizeCountryCode(input.countryCode);
  const consentStatus = input.consentStatus ?? 'MISSING';
  const companyName = input.companyName ?? '';
  const policy = resolveD3JurisdictionPolicy(
    countryCode,
    companyName ? { companyName } : input.companyName !== undefined ? { companyName: input.companyName } : undefined,
  );

  const isSanctioned = Boolean(input.sanctionsHold) || EMBARGOED_COUNTRIES.has(countryCode);
  const isSuppressed = Boolean(input.suppressed) || consentStatus === 'OPT_OUT';
  const dncFailed = Boolean(input.dncCheckFailed);

  const directProfileUrl = isSafeLinkedinUrl(input.linkedinUrl)
    ? input.linkedinUrl.trim()
    : null;
  const searchableContactName = input.nameDerivedPendingReview
    ? ''
    : (input.contactName ?? '').trim();
  const profileSearchQuery = [searchableContactName, input.companyName]
    .filter(Boolean)
    .join(' ')
    .trim();
  const fallbackSearchUrl = profileSearchQuery
    ? `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(profileSearchQuery)}`
    : null;
  const safeFormUrl = isSafeHttpUrl(input.formUrl) ? input.formUrl.trim() : null;
  const normalizedPhone =
    normalizePhoneDigits(input.whatsappUrl) ?? normalizePhoneDigits(input.phone);

  if (isSanctioned || isSuppressed || dncFailed) {
    const blockCode = isSanctioned
      ? 'SANCTIONS_HOLD'
      : isSuppressed
        ? 'SUPPRESSED'
        : 'DNC_UNAVAILABLE';
    return {
      countryCode,
      jurisdictionPolicy: policy,
      blockedAll: true,
      blockCode,
      complianceTag: `${countryCode || 'UNKNOWN'}:${blockCode}`,
      recommendedSequence: [],
      channels: {
        mailto: { allowed: false, reasonCode: blockCode },
        linkedin: {
          allowed: false,
          reasonCode: blockCode,
          mode: directProfileUrl ? 'direct' : 'search',
          url: null,
        },
        whatsapp: { allowed: false, reasonCode: blockCode, normalizedPhone: null, replyOnly: false },
        form: { allowed: false, reasonCode: blockCode, url: null },
      },
    };
  }

  const cleanEmail = (input.email ?? '').trim();
  const hasValidEmail = EMAIL_SIMPLE_RE.test(cleanEmail);
  // S-01 / S-02 / S-03：DE/AT/CH/CA/AE/SA 不再要求事先 OPT_IN；英国（GB/UK）与国家不明改为提示不拦；
  // 禁运国（KP/IR/SY/CU）、制裁命中、OPT_OUT 与禁联已在上方严格拦截。
  const advisoryCode: T0EvaluationResult['advisoryCode'] =
    countryCode === 'GB' || countryCode === 'UK'
      ? 'JURISDICTION_UK_ADVISORY'
      : policy === 'REVIEW_REQUIRED'
        ? 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY'
        : null;
  let mailto: T0ChannelVerdict;
  if (input.emailSuppressed) {
    mailto = { allowed: false, reasonCode: 'EMAIL_SUPPRESSED' };
  } else if (!hasValidEmail) {
    mailto = { allowed: false, reasonCode: 'NO_EMAIL' };
  } else {
    mailto = { allowed: true, reasonCode: null };
  }

  const resolvedProfileUrl = directProfileUrl ?? fallbackSearchUrl;
  const linkedin: T0LinkedInVerdict = resolvedProfileUrl
    ? {
        allowed: true,
        reasonCode: null,
        mode: directProfileUrl ? 'direct' : 'search',
        url: resolvedProfileUrl,
      }
    : {
        allowed: false,
        reasonCode: 'NO_LINKEDIN_TARGET',
        mode: 'search',
        url: null,
      };

  let whatsapp: T0WhatsappVerdict;
  const isWarmWhatsappCountry = WARM_MANUAL_WHATSAPP_COUNTRIES.has(countryCode);
  if (input.phoneSuppressed || input.whatsappSuppressed) {
    whatsapp = {
      allowed: false,
      reasonCode: 'WHATSAPP_SUPPRESSED',
      normalizedPhone: null,
      replyOnly: false,
    };
  } else if (!normalizedPhone) {
    whatsapp = {
      allowed: false,
      reasonCode: 'NO_PHONE_OR_WHATSAPP',
      normalizedPhone: null,
      replyOnly: false,
    };
  } else if (!isWarmWhatsappCountry) {
    if (input.verifiedInboundConversation === true) {
      // S-114：非温热国家不放开冷启动，仅当本空间活跃账号下目标号码本身有客户来信会话时允许回复。
      whatsapp = {
        allowed: true,
        reasonCode: 'WHATSAPP_VERIFIED_INBOUND_REPLY',
        normalizedPhone,
        replyOnly: true,
      };
    } else {
      whatsapp = {
        allowed: false,
        reasonCode: 'JURISDICTION_WHATSAPP_OUTBOUND_BLOCKED',
        normalizedPhone,
        replyOnly: false,
      };
    }
  } else {
    whatsapp = {
      allowed: true,
      reasonCode: null,
      normalizedPhone,
      replyOnly: false,
    };
  }

  const form: T0FormVerdict = safeFormUrl
    ? { allowed: true, reasonCode: null, url: safeFormUrl }
    : { allowed: false, reasonCode: 'NO_FORM_URL', url: null };

  const baseSequence: T0ChannelKey[] = (isWarmWhatsappCountry || whatsapp.allowed)
    ? ['mailto', 'whatsapp', 'linkedin', 'form']
    : ['mailto', 'linkedin', 'form'];
  const recommendedSequence: T0ChannelKey[] = baseSequence.filter((channel) => {
    if (channel === 'mailto' && input.emailSuppressed) return false;
    if (channel === 'whatsapp' && (input.phoneSuppressed || input.whatsappSuppressed)) return false;
    return true;
  });

  const complianceTag =
    advisoryCode === 'JURISDICTION_UK_ADVISORY'
      ? 'GB:ADVISORY'
      : advisoryCode === 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY'
        ? `${countryCode || 'UNKNOWN'}:ADVISORY`
        : EU_EEA_COUNTRIES.has(countryCode)
          ? `${countryCode}:GDPR_LI`
          : countryCode === 'US'
            ? 'US:CAN_SPAM_FOOTER'
            : WARM_MANUAL_WHATSAPP_COUNTRIES.has(countryCode)
              ? `${countryCode}:B2B_FOOTER+WA_MANUAL_4GUARD`
              : `${countryCode}:B2B_FOOTER`;

  return {
    countryCode,
    jurisdictionPolicy: policy,
    blockedAll: false,
    blockCode: null,
    advisoryCode,
    complianceTag,
    recommendedSequence,
    channels: { mailto, linkedin, whatsapp, form },
  };
}
