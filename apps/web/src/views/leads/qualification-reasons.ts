import type { Lead, LeadPackage } from '#/api/gainos';
import { $t } from '#/locales';
import { parseJudge } from './judge';

export type QualifyReasonTone = 'danger' | 'info' | 'neutral' | 'warning';

export interface QualifyReasonBadge {
  code: string;
  label: string;
  tone: QualifyReasonTone;
}

/**
 * 引擎 L-E1（#1459，backend/apps/api/src/lead/reason-codes.ts 与 scoring.ts）
 * 在待确认队列中产出的全部资格判断原因码（含常量名与运行时字符串别名）。
 */
const QUALIFY_REASON_META: Record<string, { i18nKey: string; tone: QualifyReasonTone }> = {
  NEEDS_CONTACT_LOOKUP: {
    i18nKey: 'gainos.leads.qualifyReasons.NEEDS_CONTACT_LOOKUP',
    tone: 'warning',
  },
  MISSING_CONTACT_POINT: {
    i18nKey: 'gainos.leads.qualifyReasons.MISSING_CONTACT_POINT',
    tone: 'warning',
  },
  GATE_DOMAINLESS_MULTI_SOURCE_REVIEW: {
    i18nKey: 'gainos.leads.qualifyReasons.DOMAINLESS_MULTI_SOURCE_REVIEW',
    tone: 'info',
  },
  DOMAINLESS_MULTI_SOURCE_REVIEW: {
    i18nKey: 'gainos.leads.qualifyReasons.DOMAINLESS_MULTI_SOURCE_REVIEW',
    tone: 'info',
  },
  TED_DUAL_ROLE_REVIEW: {
    i18nKey: 'gainos.leads.qualifyReasons.TED_DUAL_ROLE_REVIEW',
    tone: 'info',
  },
  GATE_COUNTRY_CONFLICT_REVIEW: {
    i18nKey: 'gainos.leads.qualifyReasons.GATE_COUNTRY_CONFLICT_REVIEW',
    tone: 'info',
  },
  GATE_SIZE_BORDERLINE_REVIEW: {
    i18nKey: 'gainos.leads.qualifyReasons.GATE_SIZE_BORDERLINE_REVIEW',
    tone: 'info',
  },
  TED_WINNER_SUPPLY_SIDE: {
    i18nKey: 'gainos.leads.qualifyReasons.TED_WINNER_SUPPLY_SIDE',
    tone: 'warning',
  },
  SANCTIONS_HOLD: {
    i18nKey: 'gainos.leads.qualifyReasons.SANCTIONS_HOLD',
    tone: 'danger',
  },
  GATE_COUNTRY_MISMATCH: {
    i18nKey: 'gainos.leads.qualifyReasons.GATE_COUNTRY_MISMATCH',
    tone: 'warning',
  },
  GATE_SIZE_OUT_OF_RANGE: {
    i18nKey: 'gainos.leads.qualifyReasons.GATE_SIZE_OUT_OF_RANGE',
    tone: 'warning',
  },
  GATE_DOMAIN_MISSING: {
    i18nKey: 'gainos.leads.qualifyReasons.GATE_DOMAIN_MISSING',
    tone: 'warning',
  },
  GATE_DOMAIN_DEAD: {
    i18nKey: 'gainos.leads.qualifyReasons.GATE_DOMAIN_DEAD',
    tone: 'warning',
  },
};

const DISPLAY_ORDER = [
  'NEEDS_CONTACT_LOOKUP',
  'MISSING_CONTACT_POINT',
  'GATE_DOMAINLESS_MULTI_SOURCE_REVIEW',
  'DOMAINLESS_MULTI_SOURCE_REVIEW',
  'TED_DUAL_ROLE_REVIEW',
  'GATE_COUNTRY_CONFLICT_REVIEW',
  'GATE_SIZE_BORDERLINE_REVIEW',
  'TED_WINNER_SUPPLY_SIDE',
  'SANCTIONS_HOLD',
  'GATE_COUNTRY_MISMATCH',
  'GATE_SIZE_OUT_OF_RANGE',
  'GATE_DOMAIN_MISSING',
  'GATE_DOMAIN_DEAD',
] as const;

function canonicalCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  // 引擎 scoring.ts 常量 DOMAINLESS_MULTI_SOURCE_REVIEW 的运行时值为 GATE_DOMAINLESS_MULTI_SOURCE_REVIEW，去重归一避免重复展示两枚相同徽标。
  if (code === 'GATE_DOMAINLESS_MULTI_SOURCE_REVIEW') return 'DOMAINLESS_MULTI_SOURCE_REVIEW';
  return code;
}

export function extractLeadQualificationCodes(
  lead?: Lead | null,
  pkg?: LeadPackage | null,
): string[] {
  const rawCodes: string[] = [];
  const detailReasons = lead?.scoreDetail?.reasonCodes;
  if (Array.isArray(detailReasons)) {
    for (const item of detailReasons) {
      if (typeof item === 'string' && item.trim()) rawCodes.push(item.trim());
    }
  }
  if (Array.isArray(lead?.fitReasonCodes)) {
    for (const item of lead.fitReasonCodes) {
      if (typeof item === 'string' && item.trim()) rawCodes.push(item.trim());
    }
  }
  if (lead?.fitReasons) {
    for (const item of parseJudge(lead.fitReasons).reasonCodes) {
      if (item.trim()) rawCodes.push(item.trim());
    }
  }
  if (Array.isArray(pkg?.fit?.reason_codes)) {
    for (const item of pkg.fit.reason_codes) {
      if (typeof item === 'string' && item.trim()) rawCodes.push(item.trim());
    }
  }
  const scores = lead?.scores ?? (pkg?.scores as Record<string, unknown> | undefined);
  if (scores && typeof scores === 'object' && Number((scores as Record<string, unknown>).reachability) === 0) {
    rawCodes.push('MISSING_CONTACT_POINT');
  }
  if (lead?.queue === 'sanctions_hold') {
    rawCodes.push('SANCTIONS_HOLD');
  }

  const seen = new Set<string>();
  const matched: string[] = [];
  for (const raw of rawCodes) {
    const upper = raw.toUpperCase();
    const canon = canonicalCode(upper);
    if (!Object.hasOwn(QUALIFY_REASON_META, upper) && !Object.hasOwn(QUALIFY_REASON_META, canon)) continue;
    if (seen.has(canon)) continue;
    seen.add(canon);
    matched.push(canon);
  }
  matched.sort((a, b) => {
    const ia = DISPLAY_ORDER.indexOf(a as (typeof DISPLAY_ORDER)[number]);
    const ib = DISPLAY_ORDER.indexOf(b as (typeof DISPLAY_ORDER)[number]);
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  });
  return matched;
}

export function leadQualificationBadges(
  lead?: Lead | null,
  pkg?: LeadPackage | null,
): QualifyReasonBadge[] {
  return extractLeadQualificationCodes(lead, pkg).map((code) => {
    const meta = QUALIFY_REASON_META[code] ?? {
      i18nKey: `gainos.leads.qualifyReasons.${code}`,
      tone: 'neutral' as const,
    };
    const translated = $t(meta.i18nKey as Parameters<typeof $t>[0]);
    return {
      code,
      label: translated === meta.i18nKey ? code : translated,
      tone: meta.tone,
    };
  });
}

/** 待确认队列「缺联系方式」筛选口径：命中缺联系渠道/待补查原因码、无公司书面渠道或可达性为 0。 */
export function leadNeedsContact(lead: Lead): boolean {
  const codes = extractLeadQualificationCodes(lead);
  if (codes.includes('NEEDS_CONTACT_LOOKUP') || codes.includes('MISSING_CONTACT_POINT')) {
    return true;
  }
  if (lead.hasCompanyWrittenChannel === false) return true;
  if (lead.scores && typeof lead.scores === 'object' && Number((lead.scores as Record<string, unknown>).reachability) === 0) {
    return true;
  }
  return false;
}
