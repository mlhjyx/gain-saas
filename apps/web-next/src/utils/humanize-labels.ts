type RawLabel = string | null | undefined;
type Label = readonly [zh: string, en: string];

function isChinese(locale: string): boolean {
  return /^zh(?:-|$)/i.test(locale);
}

function keyOf(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

// Leave absent facts blank. Unrecognized codes get a neutral label, never a guessed status.
function labels(entries: Record<string, Label>, fallback: Label) {
  const byCode = new Map(Object.entries(entries));
  return (raw: RawLabel, locale: string): string => {
    if (!raw?.trim()) return '';
    const label = byCode.get(keyOf(raw)) ?? fallback;
    return label[isChinese(locale) ? 0 : 1];
  };
}

export const humanizeSeniority = labels({
  owner: ['企业主', 'Owner'],
  founder: ['创始人', 'Founder'],
  partner: ['合伙人', 'Partner'],
  president: ['总裁', 'President'],
  c_level: ['高管', 'Executive'],
  c_suite: ['高管', 'Executive'],
  executive: ['高管', 'Executive'],
  vp: ['副总裁', 'VP'],
  vice_president: ['副总裁', 'Vice President'],
  head: ['部门负责人', 'Department Head'],
  director: ['总监', 'Director'],
  manager: ['经理', 'Manager'],
  lead: ['团队负责人', 'Team Lead'],
  senior: ['资深员工', 'Senior Staff'],
  staff: ['专员', 'Specialist'],
  individual_contributor: ['专业人员', 'Individual Contributor'],
  entry_level: ['初级员工', 'Entry Level'],
  intern: ['实习生', 'Intern'],
}, ['职级待确认', 'Seniority Unconfirmed']);

export const humanizeBuyingRole = labels({
  economic_buyer: ['核心决策人', 'Decision Maker'],
  decision_maker: ['决策人', 'Decision Maker'],
  technical_buyer: ['技术把关人', 'Technical Evaluator'],
  procurement: ['采购负责人', 'Procurement Lead'],
  champion: ['内部推动人', 'Champion'],
  influencer: ['业务参与人', 'Influencer'],
  user: ['使用方', 'End User'],
  end_user: ['使用方', 'End User'],
  gatekeeper: ['对接人', 'Gatekeeper'],
}, ['采购角色待确认', 'Buying Role Unconfirmed']);

const current: Label = ['在职已确认', 'Verified Current'];
const former: Label = ['已离职', 'Former'];
export const humanizeAffiliation = labels({
  verified: current,
  confirmed: current,
  current,
  likely_current: ['预计在职', 'Likely Current'],
  former,
  departed: former,
}, ['在职待确认', 'Unconfirmed']);

const risky: Label = ['可能有退信风险', 'Risky'];
export const humanizeContactPointStatus = labels({
  valid: ['已核实可用', 'Verified'],
  risky,
  catch_all_risky: risky,
  invalid: ['无效地址', 'Invalid'],
  blocked: ['已禁止联系', 'Blocked'],
}, ['待核实', 'Unverified']);

export const humanizeSourceType = labels({
  impressum: ['官网企业信息页', 'Company Legal Notice'],
  contact_page: ['官网联系页', 'Company Contact Page'],
  homepage: ['企业官网', 'Company Website'],
  website: ['企业官网', 'Company Website'],
  about_page: ['官网介绍页', 'About Us Page'],
  team_page: ['官网团队页', 'Team Page'],
  directory: ['行业名录', 'Industry Directory'],
  social: ['社媒主页', 'Social Profile'],
  trade_fair: ['展会名录', 'Exhibitor Directory'],
  tender: ['招投标公示', 'Tender Notice'],
  regulatory: ['官方备案', 'Official Filing'],
  provider: ['商业数据库', 'Business Database'],
  operator: ['团队录入', 'Team Entry'],
  pattern_guess: ['邮箱规则推测', 'Inferred from Email Pattern'],
}, ['其他来源', 'Other Source']);

export const humanizeChannelType = labels({
  email: ['邮箱', 'Email'],
  phone: ['电话', 'Phone'],
  mobile: ['手机', 'Mobile'],
  fax: ['传真', 'Fax'],
  sms: ['短信', 'SMS'],
  whatsapp: ['WhatsApp', 'WhatsApp'],
  linkedin: ['LinkedIn', 'LinkedIn'],
  website: ['官网', 'Website'],
  contact_form: ['官网联系表单', 'Contact Form'],
  wechat: ['微信', 'WeChat'],
  facebook: ['Facebook', 'Facebook'],
  instagram: ['Instagram', 'Instagram'],
  telegram: ['Telegram', 'Telegram'],
  youtube: ['YouTube', 'YouTube'],
  x: ['X', 'X'],
}, ['其他渠道', 'Other Channel']);

const departments = new Map(Object.entries({
  procurement: '采购部',
  purchasing: '采购部',
  engineering: '工程技术部',
  supply_chain: '供应链部',
  operations: '运营部',
  sales: '销售部',
  executive: '管理层',
  management: '管理层',
  finance: '财务部',
  quality: '品控部',
  marketing: '市场部',
  production: '生产部',
  logistics: '物流部',
  human_resources: '人力资源部',
  'r&d': '研发部',
  research_and_development: '研发部',
}));

export function humanizeDepartment(raw: RawLabel, locale: string): string {
  const name = raw?.trim().replace(/[_\s]+/g, ' ') ?? '';
  return isChinese(locale) ? departments.get(keyOf(name)) ?? name : name;
}

const revenueFormat = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 1,
  minimumFractionDigits: 0,
});

export function formatCompanyScale(
  employeeCount?: number | null,
  revenueUsd?: number | null,
  locale = 'zh-CN',
): string[] {
  const zh = isChinese(locale);
  const metrics: string[] = [];
  if (employeeCount != null && Number.isFinite(employeeCount) && employeeCount > 0) {
    const count = employeeCount.toLocaleString(zh ? 'zh-CN' : 'en-US');
    metrics.push(zh ? `约 ${count} 人` : `About ${count} ${employeeCount === 1 ? 'employee' : 'employees'}`);
  }
  if (revenueUsd != null && Number.isFinite(revenueUsd) && revenueUsd > 0) {
    const revenue = revenueFormat.format(revenueUsd);
    metrics.push(zh ? `年营收约 ${revenue}` : `About ${revenue} in annual revenue`);
  }
  return metrics;
}
