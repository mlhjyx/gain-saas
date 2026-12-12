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

const EU_B2B_DEFAULT_NOTICE =
  'Source: publicly available corporate website. You may object to future emails at any time via the unsubscribe link.';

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
  /** CAN-SPAM 要求的物理邮政地址（OUTREACH_US_POSTAL_ADDRESS）。 */
  usPostalAddress?: string;
  /** CNIL 要求的来源告知（OUTREACH_FR_SOURCE_NOTICE）。 */
  frSourceNotice?: string;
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
        message: '美国收件人需要 CAN-SPAM 物理邮政地址页脚（OUTREACH_US_POSTAL_ADDRESS 未配置）',
        footerLines: [],
      };
    }
    return { allowed: true, policy: decision.policy, footerLines: [address] };
  }
  if (country === 'FR') {
    const notice = input.frSourceNotice?.trim();
    if (!notice) {
      return {
        allowed: false,
        policy: decision.policy,
        code: 'JURISDICTION_FR_SOURCE_NOTICE_REQUIRED',
        message: '法国收件人需要数据来源告知页脚（OUTREACH_FR_SOURCE_NOTICE 未配置）',
        footerLines: [],
      };
    }
    return { allowed: true, policy: decision.policy, footerLines: [notice] };
  }
  if (decision.policy === 'OPT_OUT' && EU_EEA_COUNTRIES.has(country)) {
    return { allowed: true, policy: decision.policy, footerLines: [EU_B2B_DEFAULT_NOTICE] };
  }
  return { allowed: true, policy: decision.policy, footerLines: [] };
}
