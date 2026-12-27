export type AvatarPalette = 'warm' | 'slate' | 'blue' | 'teal' | 'violet' | 'coral';

export const COMPANY_EMBLEMS = {
  valve: { kind: 'valve', palette: 'blue', labelZh: '阀门与管件', labelEn: 'Valves & Fittings' },
  pump: { kind: 'pump', palette: 'teal', labelZh: '泵业与液压', labelEn: 'Pumps & Hydraulics' },
  flow: { kind: 'flow', palette: 'violet', labelZh: '流体测控与仪表', labelEn: 'Flow & Instrumentation' },
  precision: { kind: 'precision', palette: 'warm', labelZh: '精密加工与装备', labelEn: 'Precision & CNC' },
  distributor: { kind: 'distributor', palette: 'slate', labelZh: '经销与贸易', labelEn: 'Distributor & Trade' },
  machinery: { kind: 'machinery', palette: 'coral', labelZh: '工业机械制造', labelEn: 'Industrial Machinery' },
  energy: { kind: 'energy', palette: 'warm', labelZh: '能源与电力设备', labelEn: 'Energy & Power' },
  automotive: { kind: 'automotive', palette: 'slate', labelZh: '汽车与轨交', labelEn: 'Automotive & Mobility' },
  chemical: { kind: 'chemical', palette: 'violet', labelZh: '化工与新材料', labelEn: 'Chemicals & Materials' },
  medical: { kind: 'medical', palette: 'teal', labelZh: '医疗与实验仪器', labelEn: 'Medical & Lab' },
  marine: { kind: 'marine', palette: 'blue', labelZh: '船舶海工与港口', labelEn: 'Marine & Offshore' },
  construction: { kind: 'construction', palette: 'coral', labelZh: '工程建设与暖通', labelEn: 'Construction & EPC' },
  enterprise: { kind: 'enterprise', palette: 'slate', labelZh: '实业企业', labelEn: 'Industrial Enterprise' },
} as const satisfies Record<string, { kind: string; palette: AvatarPalette; labelZh: string; labelEn: string }>;

export type CompanyEmblemKind = keyof typeof COMPANY_EMBLEMS;

export interface CompanyEmblemMeta {
  kind: CompanyEmblemKind;
  palette: AvatarPalette;
  labelZh: string;
  labelEn: string;
}

interface CompanySignals {
  name?: string | null;
  industry?: string | null;
  businessModel?: string | null;
  category?: string | null;
  attributes?: Record<string, unknown> | null;
}

const trade = /经销|代理|贸易公司|批发|分销|\b(?:resellers?|distributors?|distribution|wholesale(?:rs?)?|trading|traders?|brokers?|dealers?|merchants?)\b/gi;
const manufacturing = /制造|生产|加工|代工|\b(?:oem|odm|manufactur(?:e|ers?|ing)|factory)\b/i;
const tradeFallback = /贸易|进出口|\b(?:supply|imports?|exports?|importers?|exporters?)\b/i;

// Order breaks ties at the same position. Keep machinery distinct from machining,
// and avoid short fragments such as "ev" in "Development".
const signals: [CompanyEmblemKind, RegExp][] = [
  ['valve', /阀|管件|法兰|valve|fitting|flange|actuator|piping/gi],
  ['pump', /泵|液压|压缩机|pump|hydraulic|pneumatic|compressor|turbine/gi],
  ['flow', /流体|仪表|测控|传感|\b(?:flow)?meters?\b|flow|gauge|sensor|instrument|control/gi],
  ['precision', /精密|数控|齿轮|轴承|自动化|precision|cnc|machin(?!ery)|automation|robot|gear|bearing|tooling/gi],
  ['medical', /医疗|医药|生物|实验|医用|medical|pharma|biotech|clinical|\blabs?\b|\blaborator|diagnostic/gi],
  ['energy', /能源|电力|光伏|储能|电池|电网|energy|solar|power|battery|grid|\bwind(?:\b|power|turb|farm|energy)/gi],
  ['automotive', /汽车|车辆|整车|商用车|乘用车|电动车|机车|客车|卡车|轨交|航空|\bauto(?:motive|mobile|parts)?\b|motor|vehicle|mobility|(?<!\bguide )\brail(?:way|road|transit)?\b|aerospace|\bevs?\b/gi],
  ['marine', /船舶|海工|海洋|港口|航运|marine|offshore|vessel|\bship|maritime/gi],
  ['chemical', /化工|石化|材料|塑料|橡胶|钢铁|金属|chem|petro|polymer|material|steel|metal|alloy/gi],
  ['construction', /建筑|工程|总包|暖通|建材|epc|construction|building|hvac|infra/gi],
  ['distributor', trade],
  ['machinery', /机械|重工|制造|设备|\boem\b|machinery|equipment|manufacturing|factory|industrial/gi],
];

function signalText(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/[_\s]+/g, ' ').trim() : '';
}

export function resolveCompanyEmblem(input: CompanySignals): CompanyEmblemMeta {
  if (!isRecord(input)) return COMPANY_EMBLEMS.enterprise;
  const industry = signalText(input.industry);
  const category = signalText(input.category);
  const model = signalText(input.businessModel);
  const manufacturer = manufacturing.test(industry) || manufacturing.test(model);
  if (!manufacturer && (model.search(trade) >= 0 || category.search(trade) >= 0)) {
    return COMPANY_EMBLEMS.distributor;
  }
  const attributes = Object.entries(isRecord(input.attributes) ? input.attributes : {}).flatMap(([key, value]) =>
    value === true ? [key] : Array.isArray(value) ? value : [value],
  );
  // Structured keywords carry more weight than legal suffixes. An OEM or
  // import/export role alone should not displace a named product vertical.
  const structured = [industry, category, ...attributes.map(signalText)].join('\n');
  const text = [structured, signalText(input.name), model].join('\n');
  let best: CompanyEmblemKind = 'enterprise';
  let bestScore = 0;
  let earliest = Infinity;
  for (const [kind, pattern] of signals) {
    if (manufacturer && kind === 'distributor') continue;
    const hits = new Set<string>();
    let score = 0;
    let first = Infinity;
    for (const match of text.matchAll(pattern)) {
      if (hits.has(match[0])) continue;
      if (!hits.size) first = match.index;
      score += match.index < structured.length ? 3 : 1;
      hits.add(match[0]);
    }
    // Generic machinery terms should not win a tie with a specific industry.
    if (score > bestScore || (score === bestScore && kind !== 'machinery' && first < earliest)) {
      best = kind;
      bestScore = score;
      earliest = first;
    }
  }
  if (best === 'enterprise' && !manufacturer && tradeFallback.test(text)) return COMPANY_EMBLEMS.distributor;
  return COMPANY_EMBLEMS[best];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// List, detail and purchase payloads have different projections. Only bind
// known avatar fields, keeping the first available value for each field.
export function companyAvatarProps(...sources: unknown[]) {
  const rows = sources.filter(isRecord).flatMap(source => {
    const company = source.company ?? source.buyerCompany ?? source.buyer;
    return [
      company, isRecord(company) && company.profile, source.company_profile,
      source.companyProfile, source.buyerProfile, source.profile, source,
    ].filter(isRecord);
  });
  function text(...keys: string[]) {
    for (const row of rows) {
      for (const key of keys) {
        const value = row[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
    }
  }
  return {
    src: text('logoUrl', 'logo_url', 'buyerLogoUrl', 'companyLogoUrl'),
    industry: text('industry', 'buyerIndustry', 'companyIndustry'),
    businessModel: text('businessModel', 'business_model', 'buyerBusinessModel', 'companyBusinessModel'),
    category: text('category', 'buyerCategory', 'companyCategory'),
    attributes: rows.map(row => row.attributes ?? row.buyerAttributes ?? row.companyAttributes).find(isRecord),
  };
}
