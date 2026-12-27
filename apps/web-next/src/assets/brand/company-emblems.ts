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

const trade = /经销|代理|贸易|批发|分销|reseller|distributor|wholesale|trading|trader|supply|import|export|merchant/i;
// Match in product priority order. Keep machinery distinct from machining,
// and avoid short fragments such as "ev" in "Development".
const signals: [CompanyEmblemKind, RegExp][] = [
  ['valve', /阀|管件|法兰|valve|fitting|flange|actuator|piping/i],
  ['pump', /泵|液压|压缩机|pump|hydraulic|pneumatic|compressor|turbine/i],
  ['flow', /流体|仪表|测控|传感|flow|meter|gauge|sensor|instrument|control/i],
  ['precision', /精密|数控|齿轮|轴承|自动化|precision|cnc|machin(?!ery)|automation|robot|gear|bearing|tooling/i],
  ['medical', /医疗|医药|生物|实验|医用|medical|pharma|biotech|clinical|\blab|diagnostic/i],
  ['energy', /能源|电力|光伏|储能|电池|电网|energy|solar|power|battery|grid|\bwind(?!ow)/i],
  ['automotive', /汽车|车|轨交|航空|auto|motor|vehicle|mobility|rail|aerospace|\bevs?\b/i],
  ['marine', /船舶|海工|海洋|港口|航运|marine|offshore|vessel|\bship|maritime/i],
  ['chemical', /化工|石化|材料|塑料|橡胶|钢铁|金属|chem|petro|polymer|material|steel|metal|alloy/i],
  ['construction', /建筑|工程|总包|暖通|建材|epc|construction|building|hvac|infra/i],
  ['distributor', trade],
  ['machinery', /机械|重工|制造|设备|oem|machinery|equipment|manufacturing|factory|industrial/i],
];

function match(text: string) {
  const kind = signals.find(([, pattern]) => pattern.test(text))?.[0];
  return kind && COMPANY_EMBLEMS[kind];
}

export function resolveCompanyEmblem(input: CompanySignals): CompanyEmblemMeta {
  if (trade.test(input.businessModel ?? '') || trade.test(input.category ?? '')) {
    return COMPANY_EMBLEMS.distributor;
  }
  const attributes = Object.entries(input.attributes ?? {}).flatMap(([key, value]) =>
    value === true ? [key] : Array.isArray(value) ? value : [value],
  );
  const facts = [input.industry, input.category, ...attributes]
    .filter(value => typeof value === 'string').join(' ').replaceAll('_', ' ');
  return match(facts) ?? match(input.businessModel ?? '') ?? match(input.name ?? '') ?? COMPANY_EMBLEMS.enterprise;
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
