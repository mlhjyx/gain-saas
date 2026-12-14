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
 * 外联法域矩阵（第 5 章 §5.3.1.1 + D3 全球法域对齐引擎 multi-channel-playbook）：
 * - DE/AT/CH/CA/AE/SA：UWG §7(2) Nr.2 / CASL / UAE PDPL / Saudi PDPL，B2B 冷邮必须事先明示同意（OPT_IN）；
 * - US：CAN-SPAM opt-out 模型，可发，但页脚必须有真实物理邮政地址；
 * - FR：CNIL 对职业相关 B2B 允许合法利益（opt-out 模型），可发，但必须告知数据来源与反对方式；
 * - GB/UK：营销用途和收件人依据待核，送达风险另判；
 * - 其余 EU/EEA（IT/ES/NL/BE/PL 等）与合法 ISO 3166-1 国家：OPT_OUT（EU 国家默认附公开来源与退订告知页脚）；
 * - 缺失/非法国家代码或禁运国（KP/IR/SY/CU）：REVIEW_REQUIRED，fail-closed。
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
  /** 该法域要求随信发送的页脚行（身份/地址/来源告知），发送器负责拼装。 */
  footerLines: string[];
}

/**
 * 法域同意策略的唯一判定梯（发送门与只读 eligibility API 共用，防止两份合规逻辑漂移）：
 * OPT_OUT 永久压制 → REVIEW_REQUIRED 默认不发 → CONSENT_REQUIRED 必须 OPT_IN。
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
} {
  const policy = outreachJurisdictionPolicy(
    input.countryCode,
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
  if (policy === 'REVIEW_REQUIRED') {
    const country = normalizeCountry(input.countryCode);
    return {
      allowed: false,
      policy,
      code: EMBARGOED_COUNTRIES.has(country) ? 'JURISDICTION_EMBARGOED' : 'JURISDICTION_REVIEW_REQUIRED',
      message: country === 'GB' || country === 'UK'
        ? '英国收件人及本次营销用途的依据待核，暂不发送。来询仅涉及所请求的答复，不能授权额外推广'
        : '该法域缺少合法国家代码或属于禁运/人工复核区，默认不发送',
    };
  }
  if (policy === 'CONSENT_REQUIRED' && input.consentStatus !== 'OPT_IN') {
    return {
      allowed: false,
      policy,
      code: 'JURISDICTION_CONSENT_REQUIRED',
      message: '该法域要求事先显式同意（OPT_IN），当前无有效同意记录',
    };
  }
  return { allowed: true, policy };
}

/**
 * 发送路径上的法域同意门（逐封判定，纯函数，便于单测与审计复算）。
 * 输入：收件人国家 + 该联系人最新同意状态 + 法域页脚配置；输出：放行/拒绝 + 页脚行。
 * fail-closed：国家无法识别或属禁运国 → REVIEW_REQUIRED；US/FR 缺少必需页脚 → 拒绝（不裸发）。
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
  const country = normalizeCountry(input.countryCode);
  if (country === 'US') {
    const address = input.usPostalAddress?.trim();
    if (!address) {
      return {
        allowed: false,
        policy: decision.policy,
        code: 'JURISDICTION_US_POSTAL_ADDRESS_REQUIRED',
        message: '发往美国的邮件需要填写公司邮寄地址（CAN-SPAM 页脚），请在发信界面或发信设置中补填',
        footerLines: [],
      };
    }
    return { allowed: true, policy: decision.policy, footerLines: [address] };
  }
  if (country === 'FR' || EU_EEA_COUNTRIES.has(country)) {
    const footerLines = renderFrEuSourceNotice({
      customTemplate: input.frSourceNotice,
      globalFallback: input.globalFrSourceNotice,
      provenanceSource: input.contactProvenanceSource,
    });
    return { allowed: true, policy: decision.policy, footerLines };
  }
  return { allowed: true, policy: decision.policy, footerLines: [] };
}
