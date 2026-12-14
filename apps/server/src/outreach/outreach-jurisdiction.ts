import {
  EMBARGOED_COUNTRIES,
  EU_EEA_COUNTRIES,
  isUkCorporateSubscriber,
  normalizeCountryCode,
  resolveD3JurisdictionPolicy,
  type D3JurisdictionPolicy,
  type T0ConsentState,
} from '@gain-saas/shared';

export type OutreachJurisdictionPolicy = D3JurisdictionPolicy;
export type OutreachConsentState = T0ConsentState;

const DEFAULT_FR_PROVENANCE_FALLBACK = "une source publique d'informations d'entreprise";
const DEFAULT_EN_PROVENANCE_FALLBACK = 'publicly available business information';
const DEFAULT_ZH_PROVENANCE_FALLBACK = '公开的企业信息来源';

export const DEFAULT_FR_SOURCE_NOTICE_LINES = {
  frTemplate:
    "Vos coordonnées professionnelles proviennent d'une source publique (source : {source}). Vous pouvez vous opposer à tout moment à de futurs envois via le lien de désinscription ci-dessous.",
  enTemplate:
    'Your business contact details were obtained from a publicly available source (source: {source}). You may object or unsubscribe at any time via the unsubscribe link below.',
  frFallbackSource: DEFAULT_FR_PROVENANCE_FALLBACK,
  enFallbackSource: DEFAULT_EN_PROVENANCE_FALLBACK,
  zhFallbackSource: DEFAULT_ZH_PROVENANCE_FALLBACK,
} as const;

const CJK_RE = /[\u3400-\u9fff]/u;
const FRENCH_HINT_RE = /\b(?:vos|coordonnées|proviennent|désinscription|opposer|publique|source\s*:)\b/iu;
const URL_OR_EMAIL_RE = /(?:https?:\/\/|www\.|@)/iu;
const LATIN_STREET_RE =
  /\b(?:\d+[a-z]?(?:-\d+)?\s+[a-z\u00c0-\u024f]{2,}|[a-z\u00c0-\u024f]{2,}(?:straße|strasse|str\.?|weg|platz|allee|gasse|rue|avenue|boulevard|via|calle)\s*\d+|\d+\s*(?:st|nd|rd|th)\b|(?:street|st\.?|road|rd\.?|avenue|ave\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|way|parkway|pkwy|court|ct\.?|plaza|square|sq\.?|highway|hwy|industrial\s+park|building|bldg\.?|suite|ste\.?|floor|fl\.?|room|rm\.?|unit|block|no\.?\s*\d+|#\s*\d+))\b/iu;
const CJK_STREET_RE =
  /(?:\d+\s*号|[东南西北中]?[路街道巷弄大道胡同园区大厦广场楼栋座室层单元])/u;
const POSTAL_CODE_STRONG_RE =
  /(?:(?:^|[\s,\-–])(?:\d{5}(?:-\d{4})?|\d{6})(?:$|[\s,.])|\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b|\b[A-Z]\d[A-Z]\s*\d[A-Z]\d\b|\b\d{4}\s?[A-Z]{2}\b|\b\d{3}-\d{4}\b)/iu;
const POSTAL_CODE_4DIGIT_RE = /(?:^|[\s,])\d{4}(?:[\s,]+[A-Za-z\u00c0-\u024f]{2,}|(?=$|[\s,.]))/u;
const CJK_ADMIN_RE = /(?:省|市|区|县|自治区|特别行政区|州|郡|府)/gu;
const CJK_COUNTRY_RE =
  /(?:中国|中华人民共和国|香港|澳门|台湾|日本|韩国|新加坡|美国|英国|德国|法国|加拿大|澳大利亚|China|USA|United\s+States|UK|Germany|France|Japan)/iu;

/**
 * L-S1-F：校验物理邮寄地址完整性（CAN-SPAM 要求真实可投递物理地址，禁止仅填城市或国家）：
 * - 拉丁文地址需同时包含：街道/门牌/楼宇、邮编、城市/州或地区与国家（至少 3 段逗号分隔且末段含国家字母）；
 * - 中文地址需同时包含：国家、至少两级行政区划（如省/市/区）、街道门牌/楼宇与邮编。
 */
export function isCompletePostalAddress(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 15 || cleaned.length > 300) return false;
  if (URL_OR_EMAIL_RE.test(cleaned)) return false;

  if (CJK_RE.test(cleaned)) {
    const hasStreet = CJK_STREET_RE.test(cleaned) || LATIN_STREET_RE.test(cleaned);
    const hasPostal = POSTAL_CODE_STRONG_RE.test(cleaned);
    const adminMatches = cleaned.match(CJK_ADMIN_RE);
    const hasAdmin = (adminMatches?.length ?? 0) >= 2;
    const hasCountry = CJK_COUNTRY_RE.test(cleaned);
    return hasStreet && hasPostal && hasAdmin && hasCountry;
  }

  const parts = cleaned
    .split(',')
    .map((segment) => segment.replace(/\.+$/, '').trim())
    .filter(Boolean);
  if (parts.length < 3) return false;

  const lastSegment = parts[parts.length - 1]!;
  // 末段必须是国家名称/代码（至少 2 个字母，且不能仅为邮编数字）
  if (!/[A-Za-z\u00c0-\u024f]{2,}/u.test(lastSegment) || /^\d[\d\s-]*$/.test(lastSegment)) {
    return false;
  }

  const hasStreet = LATIN_STREET_RE.test(cleaned);
  if (!hasStreet) return false;

  const hasPostal =
    POSTAL_CODE_STRONG_RE.test(cleaned) ||
    (parts.length >= 4 && POSTAL_CODE_4DIGIT_RE.test(parts.slice(1).join(', ')));
  if (!hasPostal) return false;

  // 除首段（街道/楼宇）与末段（国家）之外，中间段必须包含城市/州/地区字母信息
  const middle = parts.slice(1, -1).join(' ');
  const middleWords = middle.match(/[A-Za-z\u00c0-\u024f]{2,}/gu) ?? [];
  if (middleWords.length === 0) return false;

  return true;
}

function cleanNoticeText(raw: string | null | undefined): string {
  return (raw ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim();
}

function cleanSourceLabel(raw: string | null | undefined): string | null {
  const cleaned = (raw ?? '')
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 120) : null;
}

/**
 * L-S1-F：生成法国与欧盟/欧洲经济区邮件末尾的公开来源与反对/退订说明。
 * 优先级：租户自定义模板 → 平台全局兜底（OUTREACH_FR_SOURCE_NOTICE）→ 内置法语+英语双语通用模板。
 * 任何情况下均能产出合法页脚，不再因未配全局环境变量拦截法国发信。
 */
export function renderFrEuSourceNotice(options: {
  customTemplate?: string | null;
  globalFallback?: string | null;
  provenanceSource?: string | null;
}): string[] {
  const source = cleanSourceLabel(options.provenanceSource);
  const custom = cleanNoticeText(options.customTemplate);
  const effectiveTemplate = custom || cleanNoticeText(options.globalFallback);
  if (effectiveTemplate) {
    const fallbackSource = CJK_RE.test(effectiveTemplate)
      ? DEFAULT_ZH_PROVENANCE_FALLBACK
      : FRENCH_HINT_RE.test(effectiveTemplate)
        ? DEFAULT_FR_PROVENANCE_FALLBACK
        : DEFAULT_EN_PROVENANCE_FALLBACK;
    const filled = effectiveTemplate.replace(/\{source\}/gi, source ?? fallbackSource);
    return filled
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }
  const frLine = DEFAULT_FR_SOURCE_NOTICE_LINES.frTemplate.replace(
    /\{source\}/g,
    source ?? DEFAULT_FR_PROVENANCE_FALLBACK,
  );
  const enLine = DEFAULT_FR_SOURCE_NOTICE_LINES.enTemplate.replace(
    /\{source\}/g,
    source ?? DEFAULT_EN_PROVENANCE_FALLBACK,
  );
  return [frLine, enLine];
}

/**
 * 外联法域矩阵（第 5 章 §5.3.1.1 + L-S1 人工单封放宽）：
 * - DE/AT/CH/CA/AE/SA：S-01 不再要求事先明示同意（CONSENT_REQUIRED 改为放行，同意记录照常可记，OPT_OUT 仍永久拦截；
 *   其中 DE/AT 等 EU/EEA 国家仍附公开来源与退订告知页脚）；
 * - US：CAN-SPAM opt-out 模型，可发，页脚需有真实物理邮政地址；
 * - FR：CNIL 对职业相关 B2B 允许合法利益（opt-out 模型），可发，页脚需告知数据来源与反对方式；
 * - GB/UK（S-02）与未知国家（S-03）：改为合规提示不拦截；
 * - 禁运国（KP/IR/SY/CU）与制裁：始终严格拦截。
 */
/** @deprecated 名称匹配不能证明订阅者身份或许可。 */
export { isUkCorporateSubscriber };

export function outreachJurisdictionPolicy(
  countryCode: unknown,
  opts?: { companyName?: string | null },
): OutreachJurisdictionPolicy {
  return resolveD3JurisdictionPolicy(countryCode, opts);
}

export function normalizeCountry(countryCode: unknown): string {
  return normalizeCountryCode(countryCode);
}

export interface EmailJurisdictionConfig {
  /** CAN-SPAM 要求的物理邮政地址（工作空间配置优先，OUTREACH_US_POSTAL_ADDRESS 兜底）。 */
  usPostalAddress?: string;
  /** 租户自定义的法国/欧盟来源说明模板（可含 {source} 占位符）。 */
  frSourceNotice?: string;
  /** 平台全局兜底来源说明（OUTREACH_FR_SOURCE_NOTICE）。 */
  globalFrSourceNotice?: string;
  /** 该收件人联系方式的实际公开出处（如官网域名或公开名录名称）。 */
  contactProvenanceSource?: string | null;
}

export interface EmailJurisdictionDecision {
  allowed: boolean;
  policy: OutreachJurisdictionPolicy;
  /** 拒绝原因闭集码；allowed=true 时为空。 */
  code?: string;
  message?: string;
  /** S-02 / S-03：非拦截型合规提示（英国或收件国家不明）。 */
  advisoryCode?: 'JURISDICTION_UK_ADVISORY' | 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY';
  advisoryMessage?: string;
  /** 该法域要求随信发送的页脚行（身份/地址/来源告知），发送器负责拼装。 */
  footerLines: string[];
}

/**
 * 法域同意策略的唯一判定梯（发送门与只读 eligibility API 共用，防止两份合规逻辑漂移）：
 * OPT_OUT 永久压制 → 禁运国（KP/IR/SY/CU）硬拦截 → GB/UK 与未知国家提示不拦 → DE/AT/CH/CA/AE/SA 放行（同意仍可记）。
 * 页脚要求（US 地址 / FR 来源告知 / EU 来源与退订告知）由发送门的 evaluateEmailJurisdiction 追加。
 */
export function evaluateConsentPolicy(input: {
  countryCode: unknown;
  consentStatus: OutreachConsentState;
  companyName?: string | null;
}): {
  allowed: boolean;
  policy: OutreachJurisdictionPolicy;
  code?: string;
  message?: string;
  advisoryCode?: 'JURISDICTION_UK_ADVISORY' | 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY';
  advisoryMessage?: string;
} {
  const country = normalizeCountry(input.countryCode);
  const policy = outreachJurisdictionPolicy(
    country,
    input.companyName !== undefined ? { companyName: input.companyName } : undefined,
  );
  if (input.consentStatus === 'OPT_OUT') {
    return {
      allowed: false,
      policy,
      code: 'OUTREACH_OPTED_OUT',
      message: '该联系人已退订或明确拒联，任何批次不得再发送',
    };
  }
  if (EMBARGOED_COUNTRIES.has(country)) {
    return {
      allowed: false,
      policy,
      code: 'JURISDICTION_EMBARGOED',
      message: '该收件人位于制裁禁运国家或地区（KP/IR/SY/CU），禁止发信',
    };
  }
  if (country === 'GB' || country === 'UK') {
    return {
      allowed: true,
      policy,
      advisoryCode: 'JURISDICTION_UK_ADVISORY',
      advisoryMessage: '英国收件人建议核对企业邮箱与营销合法利益依据（提示不拦截）',
    };
  }
  if (policy === 'REVIEW_REQUIRED') {
    return {
      allowed: true,
      policy,
      advisoryCode: 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY',
      advisoryMessage: '未识别收件人国家，建议发前核对目标市场合规要求（提示不拦截）',
    };
  }
  // S-01：DE/AT/CH/CA/AE/SA（CONSENT_REQUIRED）不再要求事先 OPT_IN，同意记录仍照常可记。
  return { allowed: true, policy };
}

/**
 * 发送路径上的法域同意门（逐封判定，纯函数，便于单测与审计复算）。
 * 输入：收件人国家 + 该联系人最新同意状态 + 法域页脚配置；输出：放行/拒绝 + 提示 + 页脚行。
 * fail-closed：OPT_OUT 或禁运国（KP/IR/SY/CU）严格拒绝；US/FR 缺少必需页脚拒绝。
 */
export function evaluateEmailJurisdiction(input: {
  countryCode: unknown;
  consentStatus: OutreachConsentState;
  usPostalAddress?: string;
  frSourceNotice?: string;
  globalFrSourceNotice?: string;
  contactProvenanceSource?: string | null;
  companyName?: string | null;
}): EmailJurisdictionDecision {
  const decision = evaluateConsentPolicy(input);
  if (!decision.allowed) {
    return { ...decision, footerLines: [] };
  }
  const advisory = decision.advisoryCode
    ? { advisoryCode: decision.advisoryCode, advisoryMessage: decision.advisoryMessage }
    : {};
  const country = normalizeCountry(input.countryCode);
  if (country === 'US') {
    const address = input.usPostalAddress?.trim();
    if (!address || !isCompletePostalAddress(address)) {
      return {
        allowed: false,
        policy: decision.policy,
        code: 'JURISDICTION_US_POSTAL_ADDRESS_REQUIRED',
        message: '发往美国的邮件需要填写完整的公司邮寄地址（含街道、城市、州或地区、邮编与国家），请在发信界面或发信设置中补填',
        footerLines: [],
      };
    }
    return { allowed: true, policy: decision.policy, ...advisory, footerLines: [address] };
  }
  if (country === 'FR' || EU_EEA_COUNTRIES.has(country)) {
    const footerLines = renderFrEuSourceNotice({
      customTemplate: input.frSourceNotice,
      globalFallback: input.globalFrSourceNotice,
      provenanceSource: input.contactProvenanceSource,
    });
    return { allowed: true, policy: decision.policy, ...advisory, footerLines };
  }
  return { allowed: true, policy: decision.policy, ...advisory, footerLines: [] };
}
