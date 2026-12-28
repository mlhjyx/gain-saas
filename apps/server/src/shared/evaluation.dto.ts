import { BadGatewayException } from '@nestjs/common';

export type EvaluationLabelValue = 'POSITIVE' | 'NEGATIVE';

export interface EvaluationSetViewDto {
  id: string;
  name: string;
  version: number;
  icpId: string | null;
  description: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface EvaluationSetSummaryDto extends EvaluationSetViewDto {
  labelCount: number;
  positiveCount: number;
  negativeCount: number;
}

export interface CoverageHistoryItemDto {
  id: string;
  region: string;
  category: string;
  sourceA: string;
  sourceB: string;
  countA: number;
  countB: number;
  overlap: number;
  estimate: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  estimator: string;
  computedAt: string;
}

export interface EvaluationRunOptionDto {
  runId: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
}

export interface EvaluationLabelInputDto {
  canonicalCompanyId?: string | null;
  domain?: string | null;
  name?: string | null;
  country?: string | null;
  label: EvaluationLabelValue;
  note?: string | null;
}

export interface EvaluationReportRowDto {
  canonicalCompanyId: string;
  name: string;
  domain: string | null;
  country: string | null;
  verdict: string;
  score: number;
  label: EvaluationLabelValue | null;
}

export interface EvaluationReportDto {
  set: EvaluationSetViewDto;
  runId: string;
  providerKey: string | null;
  k: number;
  candidateCount: number;
  evaluated: number;
  hits: number;
  negatives: number;
  unlabeled: number;
  precisionAtK: number | null;
  precisionAtLabeledK: number | null;
  top: EvaluationReportRowDto[];
}

export interface CoverageReportDto {
  region: string;
  category: string;
  sourceA: string;
  sourceB: string;
  countA: number;
  countB: number;
  overlap: number;
  estimator: string;
  estimable: boolean;
  reason: 'EMPTY_SOURCE' | null;
  observedUnion: number;
  estimate: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  recallEstimate: number | null;
  warning: 'ZERO_OVERLAP' | null;
  computedAt: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * ISO 3166-1 alpha-2 全量代码（含 XK），与 Backend `iso3166.ts` 保持严格一致。
 */
const ISO_3166_ALPHA2: ReadonlySet<string> = new Set(
  `
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO
BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ
DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP
GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG
KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML
MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE
PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL
SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM
US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW
`.trim().split(/\s+/),
);

/**
 * 与 Backend `measurement/country-aliases.json` + `evaluation/keys.ts` 保持严格一致的地区别名反查表。
 */
const COUNTRY_ALIAS_GROUPS: Readonly<Record<string, readonly string[]>> = {
  DE: ['德国', 'DEUTSCHLAND', 'GERMANY', 'DEU'],
  FR: ['法国', 'FRANCE', 'FRA'],
  US: ['美国', 'UNITED STATES', 'UNITED STATES OF AMERICA', 'USA'],
  CN: ['中国', 'CHINA', 'CHN', 'PRC', 'P.R.C.', 'P.R. CHINA', "PEOPLE'S REPUBLIC OF CHINA", 'MAINLAND CHINA', '中国大陆'],
  GB: ['英国', 'UNITED KINGDOM', 'UK', 'GREAT BRITAIN', 'GBR'],
  IT: ['意大利', 'ITALY', 'ITALIA', 'ITA'],
  ES: ['西班牙', 'SPAIN', 'ESPAÑA', 'ESPANA', 'ESP'],
  NL: ['荷兰', 'NETHERLANDS', 'NEDERLAND', 'HOLLAND', 'NLD'],
  CH: ['瑞士', 'SWITZERLAND', 'SCHWEIZ', 'SUISSE', 'SVIZZERA', 'CHE'],
  AT: ['奥地利', 'AUSTRIA', 'ÖSTERREICH', 'OESTERREICH', 'AUT'],
  BE: ['比利时', 'BELGIUM', 'BELGIË', 'BELGIQUE', 'BEL'],
  PL: ['波兰', 'POLAND', 'POLSKA', 'POL'],
  SE: ['瑞典', 'SWEDEN', 'SVERIGE', 'SWE'],
  NO: ['挪威', 'NORWAY', 'NORGE', 'NOR'],
  DK: ['丹麦', 'DENMARK', 'DANMARK', 'DNK'],
  FI: ['芬兰', 'FINLAND', 'SUOMI', 'FIN'],
  CZ: ['捷克', 'CZECHIA', 'CZECH REPUBLIC', 'CZE'],
  IE: ['爱尔兰', 'IRELAND', 'IRL'],
  PT: ['葡萄牙', 'PORTUGAL', 'PRT'],
  JP: ['日本', 'JAPAN', 'JPN'],
  KR: ['韩国', 'SOUTH KOREA', 'KOREA', 'KOR'],
  CA: ['加拿大', 'CANADA', 'CAN'],
  AU: ['澳大利亚', 'AUSTRALIA', 'AUS'],
  NZ: ['新西兰', 'NEW ZEALAND', 'NZL'],
  BR: ['巴西', 'BRAZIL', 'BRASIL', 'BRA'],
  MX: ['墨西哥', 'MEXICO', 'MÉXICO', 'MEX'],
  SG: ['新加坡', 'SINGAPORE', 'SGP'],
  IN: ['印度', 'INDIA', 'IND'],
  AE: ['阿联酋', '阿拉伯联合酋长国', 'UAE', 'UNITED ARAB EMIRATES', 'ARE'],
  SA: ['沙特', '沙特阿拉伯', 'SAUDI ARABIA', 'SAU'],
  ZA: ['南非', 'SOUTH AFRICA', 'ZAF'],
  TR: ['土耳其', 'TURKEY', 'TÜRKIYE', 'TURKIYE', 'TUR'],
  HU: ['匈牙利', 'HUNGARY', 'HUN'],
  RO: ['罗马尼亚', 'ROMANIA', 'ROU'],
  GR: ['希腊', 'GREECE', 'GRC'],
  HK: ['HONG KONG', 'HONG KONG, CHINA', 'HONG KONG SAR', 'HONG KONG SAR, CHINA', 'HONGKONG', '中国香港', '香港'],
  TW: ['TAIWAN', 'TAIWAN, PROVINCE OF CHINA', 'TAIWAN, CHINA', 'REPUBLIC OF CHINA', '台湾', '中国台湾'],
  MO: ['MACAO', 'MACAU', 'MACAO, CHINA', 'MACAU, CHINA', '中国澳门', '澳门'],
};

const COUNTRY_ALIAS_CODES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(COUNTRY_ALIAS_GROUPS).flatMap(([code, aliases]) =>
      aliases.map((alias) => [alias, code]),
    ),
  ),
);

/**
 * 与 Backend `evaluationRegion()` 保持逐字一致的地区规范化：
 * 别名表命中 -> ISO-3166 alpha-2 大写 -> 未识别自由文本原样保留。
 */
export function canonicalEvaluationRegion(value: string): string {
  const region = value.trim();
  const upper = region.toUpperCase();
  return COUNTRY_ALIAS_CODES[upper] ?? (ISO_3166_ALPHA2.has(upper) ? upper : region);
}

function badEvalResponse(detail: string, requestId?: string): BadGatewayException {
  return new BadGatewayException({
    code: 'EVALUATION_INVALID_RESPONSE',
    ...(requestId ? { requestId } : {}),
    error: { code: 'EVALUATION_INVALID_RESPONSE', message: detail },
    ...(requestId ? { meta: { requestId } } : {}),
    message: detail,
  });
}

function withEvalRequestId<T>(requestId: string | undefined, fn: () => T): T {
  if (!requestId) return fn();
  try {
    return fn();
  } catch (err) {
    if (err instanceof BadGatewayException) {
      const res = err.getResponse() as { message?: unknown } | string;
      const detail =
        typeof res === 'object' && res && typeof res.message === 'string'
          ? res.message
          : '无效评估响应';
      throw badEvalResponse(detail, requestId);
    }
    throw err;
  }
}

function asObj(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badEvalResponse(`无效响应对象: ${field}`);
  }
  return value as Record<string, unknown>;
}

function requireOwn(obj: Record<string, unknown>, key: string, field: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
    throw badEvalResponse(`缺少必需字段: ${field}`);
  }
  return obj[key];
}

function asUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw badEvalResponse(`无效 UUID 字段: ${field}`);
  }
  return value.toLowerCase();
}

function asRequiredNullableUuid(obj: Record<string, unknown>, key: string, field: string): string | null {
  const raw = requireOwn(obj, key, field);
  if (raw === null) return null;
  return asUuid(raw, field);
}

/**
 * 与 Backend `class-validator` `@MaxLength()`（`validator/lib/isLength`）一致的字符计数：
 * 扣除 UTF-16 代理对与变体选择序列，确保 Backend 合法接受的 Unicode 样本在列表与报告投影中不被误拒。
 */
function validatorCharLength(value: string): number {
  const presentationSequences = value.match(/[^\uFE0F\uFE0E][\uFE0F\uFE0E]/g);
  const surrogatePairs = value.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g);
  return value.length - (presentationSequences?.length ?? 0) - (surrogatePairs?.length ?? 0);
}

function asStrictStr(value: unknown, field: string, maxLen: number, minLen = 1): string {
  if (typeof value !== 'string' || value.length < minLen || value.length > maxLen) {
    throw badEvalResponse(`无效字符串字段: ${field}`);
  }
  return value;
}

function asValidatorStrictStr(value: unknown, field: string, maxLen: number, minLen = 1): string {
  if (typeof value !== 'string') {
    throw badEvalResponse(`无效字符串字段: ${field}`);
  }
  const len = validatorCharLength(value);
  if (len < minLen || len > maxLen) {
    throw badEvalResponse(`无效字符串字段: ${field}`);
  }
  return value;
}

function asRequiredNullableStrictStr(
  obj: Record<string, unknown>,
  key: string,
  field: string,
  maxLen: number,
  minLen = 1,
): string | null {
  const raw = requireOwn(obj, key, field);
  if (raw === null) return null;
  return asStrictStr(raw, field, maxLen, minLen);
}

function asRequiredNullableValidatorStrictStr(
  obj: Record<string, unknown>,
  key: string,
  field: string,
  maxLen: number,
  minLen = 1,
): string | null {
  const raw = requireOwn(obj, key, field);
  if (raw === null) return null;
  return asValidatorStrictStr(raw, field, maxLen, minLen);
}

function asStr(value: unknown, field: string, maxLen = 4000): string {
  if (typeof value !== 'string') throw badEvalResponse(`无效字符串字段: ${field}`);
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function asRequiredNullableStr(
  obj: Record<string, unknown>,
  key: string,
  field: string,
  maxLen = 4000,
): string | null {
  const raw = requireOwn(obj, key, field);
  if (raw === null) return null;
  return asStr(raw, field, maxLen);
}

function asIso(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw badEvalResponse(`无效时间戳字段: ${field}`);
  }
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) {
    throw badEvalResponse(`无效时间戳字段: ${field}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59
  ) {
    throw badEvalResponse(`无效时间戳字段: ${field}`);
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = Number(match[9]);
    if (tzHour > 23 || tzMin > 59) {
      throw badEvalResponse(`无效时间戳字段: ${field}`);
    }
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() + 1 !== month ||
    calendarCheck.getUTCDate() !== day ||
    calendarCheck.getUTCHours() !== hour ||
    calendarCheck.getUTCMinutes() !== minute ||
    calendarCheck.getUTCSeconds() !== second
  ) {
    throw badEvalResponse(`无效日历日期: ${field}`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw badEvalResponse(`无效时间戳字段: ${field}`);
  }
  return new Date(parsed).toISOString();
}

function asRequiredNullableIso(obj: Record<string, unknown>, key: string, field: string): string | null {
  const raw = requireOwn(obj, key, field);
  if (raw === null) return null;
  return asIso(raw, field);
}

function asInt(value: unknown, field: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw badEvalResponse(`无效整数字段: ${field}`);
  }
  return value;
}

function asFinite(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw badEvalResponse(`无效数值字段: ${field}`);
  }
  return value;
}

function asRequiredNullableFinite(
  obj: Record<string, unknown>,
  key: string,
  field: string,
): number | null {
  const raw = requireOwn(obj, key, field);
  if (raw === null) return null;
  return asFinite(raw, field);
}

function asBool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw badEvalResponse(`无效布尔字段: ${field}`);
  return value;
}

export function projectEvaluationSetView(
  raw: unknown,
  expected?: { name?: string; version?: number; icpId?: string | null },
  requestId?: string,
): EvaluationSetViewDto {
  return withEvalRequestId(requestId, () => {
    const obj = asObj(raw, 'evaluationSet');
    // Backend CreateEvaluationSetDto allows empty/whitespace-trimmed names (VARCHAR(200) NOT NULL),
    // so read projections accept minLen=0 while createSet enforces non-empty name via schema + expected.name.
    const name = asValidatorStrictStr(requireOwn(obj, 'name', 'set.name'), 'set.name', 200, 0);
    const version = asInt(requireOwn(obj, 'version', 'set.version'), 'set.version', 1);
    const icpId = asRequiredNullableUuid(obj, 'icpId', 'set.icpId');
    if (expected?.name !== undefined && name !== expected.name) {
      throw badEvalResponse('样本集名称与请求参数不一致');
    }
    if (expected?.version !== undefined && version !== expected.version) {
      throw badEvalResponse('样本集版本与请求参数不一致');
    }
    if (expected?.icpId !== undefined && icpId !== expected.icpId) {
      throw badEvalResponse('样本集 ICP 与请求参数不一致');
    }
    return {
      id: asUuid(requireOwn(obj, 'id', 'set.id'), 'set.id'),
      name,
      version,
      icpId,
      description: asRequiredNullableValidatorStrictStr(obj, 'description', 'set.description', 4000, 0),
      createdBy: asRequiredNullableValidatorStrictStr(obj, 'createdBy', 'set.createdBy', 200, 0),
      createdAt: asIso(requireOwn(obj, 'createdAt', 'set.createdAt'), 'set.createdAt'),
    };
  });
}

export function projectEvaluationSetSummary(raw: unknown): EvaluationSetSummaryDto {
  const obj = asObj(raw, 'evaluationSetSummary');
  const labelCount = asInt(requireOwn(obj, 'labelCount', 'set.labelCount'), 'set.labelCount', 0);
  const positiveCount = asInt(requireOwn(obj, 'positiveCount', 'set.positiveCount'), 'set.positiveCount', 0);
  const negativeCount = asInt(requireOwn(obj, 'negativeCount', 'set.negativeCount'), 'set.negativeCount', 0);
  if (positiveCount + negativeCount !== labelCount) {
    throw badEvalResponse('样本集正负标注数之和必须等于总标注数');
  }
  return {
    ...projectEvaluationSetView(obj),
    labelCount,
    positiveCount,
    negativeCount,
  };
}

export function projectCoverageHistoryItem(raw: unknown): CoverageHistoryItemDto {
  const obj = asObj(raw, 'coverageHistoryItem');
  const countA = asInt(requireOwn(obj, 'countA', 'coverageHistory.countA'), 'coverageHistory.countA', 0);
  const countB = asInt(requireOwn(obj, 'countB', 'coverageHistory.countB'), 'coverageHistory.countB', 0);
  const overlap = asInt(requireOwn(obj, 'overlap', 'coverageHistory.overlap'), 'coverageHistory.overlap', 0);
  if (overlap > countA || overlap > countB) {
    throw badEvalResponse('覆盖率历史重叠数大于单源样本数');
  }
  return {
    id: asUuid(requireOwn(obj, 'id', 'coverageHistory.id'), 'coverageHistory.id'),
    region: asValidatorStrictStr(requireOwn(obj, 'region', 'coverageHistory.region'), 'coverageHistory.region', 80, 1),
    category: asValidatorStrictStr(requireOwn(obj, 'category', 'coverageHistory.category'), 'coverageHistory.category', 200, 1),
    sourceA: asStrictStr(requireOwn(obj, 'sourceA', 'coverageHistory.sourceA'), 'coverageHistory.sourceA', 128, 1),
    sourceB: asStrictStr(requireOwn(obj, 'sourceB', 'coverageHistory.sourceB'), 'coverageHistory.sourceB', 128, 1),
    countA,
    countB,
    overlap,
    estimate: asRequiredNullableFinite(obj, 'estimate', 'coverageHistory.estimate'),
    ciLow: asRequiredNullableFinite(obj, 'ciLow', 'coverageHistory.ciLow'),
    ciHigh: asRequiredNullableFinite(obj, 'ciHigh', 'coverageHistory.ciHigh'),
    estimator: asStrictStr(requireOwn(obj, 'estimator', 'coverageHistory.estimator'), 'coverageHistory.estimator', 64, 1),
    computedAt: asIso(requireOwn(obj, 'computedAt', 'coverageHistory.computedAt'), 'coverageHistory.computedAt'),
  };
}

export function projectEvaluationRunOption(raw: unknown): EvaluationRunOptionDto {
  const obj = asObj(raw, 'evaluationRunOption');
  return {
    runId: asUuid(requireOwn(obj, 'runId', 'run.runId'), 'run.runId'),
    status: asStrictStr(requireOwn(obj, 'status', 'run.status'), 'run.status', 64, 1),
    createdAt: asIso(requireOwn(obj, 'createdAt', 'run.createdAt'), 'run.createdAt'),
    finishedAt: asRequiredNullableIso(obj, 'finishedAt', 'run.finishedAt'),
  };
}

export function projectEvaluationReport(
  raw: unknown,
  expectedSetId: string,
  expectedRunId: string,
  expected?: { k?: number; providerKey?: string | null },
  requestId?: string,
): EvaluationReportDto {
  return withEvalRequestId(requestId, () => {
    const obj = asObj(raw, 'evaluationReport');
    const set = projectEvaluationSetView(requireOwn(obj, 'set', 'report.set'));
    const runId = asUuid(requireOwn(obj, 'runId', 'report.runId'), 'report.runId');
    if (set.id !== expectedSetId.toLowerCase() || runId !== expectedRunId.toLowerCase()) {
      throw badEvalResponse('评估报告与请求的样本集或运行编号不匹配');
    }
    const rawTop = requireOwn(obj, 'top', 'report.top');
    if (!Array.isArray(rawTop)) throw badEvalResponse('report.top 必须为数组');
    let rowHits = 0;
    let rowNegatives = 0;
    let rowUnlabeled = 0;
    const seenCompanyIds = new Set<string>();
    const top: EvaluationReportRowDto[] = rawTop.map((item) => {
      const row = asObj(item, 'report.top[]');
      const canonicalCompanyId = asUuid(
        requireOwn(row, 'canonicalCompanyId', 'top.canonicalCompanyId'),
        'top.canonicalCompanyId',
      );
      if (seenCompanyIds.has(canonicalCompanyId)) {
        throw badEvalResponse('评估报告明细包含重复候选公司');
      }
      seenCompanyIds.add(canonicalCompanyId);
      const rawLabel = requireOwn(row, 'label', 'top.label');
      let label: EvaluationLabelValue | null = null;
      if (rawLabel !== null) {
        if (rawLabel !== 'POSITIVE' && rawLabel !== 'NEGATIVE') {
          throw badEvalResponse('无效标注值');
        }
        label = rawLabel;
      }
      if (label === 'POSITIVE') rowHits += 1;
      else if (label === 'NEGATIVE') rowNegatives += 1;
      else rowUnlabeled += 1;
      return {
        canonicalCompanyId,
        name: asStr(requireOwn(row, 'name', 'top.name'), 'top.name', 400),
        domain: asRequiredNullableStr(row, 'domain', 'top.domain', 253),
        country: asRequiredNullableStr(row, 'country', 'top.country', 64),
        verdict: asStrictStr(requireOwn(row, 'verdict', 'top.verdict'), 'top.verdict', 64, 1),
        score: asFinite(requireOwn(row, 'score', 'top.score'), 'top.score'),
        label,
      };
    });
    const providerKey = asRequiredNullableStrictStr(obj, 'providerKey', 'report.providerKey', 128, 1);
    const k = asInt(requireOwn(obj, 'k', 'report.k'), 'report.k', 1);
    if (k > 50) {
      throw badEvalResponse('评估报告 k 超出合法范围 1..50');
    }
    if (expected?.k !== undefined && k !== expected.k) {
      throw badEvalResponse('评估报告 k 与请求参数不一致');
    }
    if (expected?.providerKey !== undefined && providerKey !== expected.providerKey) {
      throw badEvalResponse('评估报告 providerKey 与请求参数不一致');
    }
    const candidateCount = asInt(requireOwn(obj, 'candidateCount', 'report.candidateCount'), 'report.candidateCount', 0);
    const evaluated = asInt(requireOwn(obj, 'evaluated', 'report.evaluated'), 'report.evaluated', 0);
    const hits = asInt(requireOwn(obj, 'hits', 'report.hits'), 'report.hits', 0);
    const negatives = asInt(requireOwn(obj, 'negatives', 'report.negatives'), 'report.negatives', 0);
    const unlabeled = asInt(requireOwn(obj, 'unlabeled', 'report.unlabeled'), 'report.unlabeled', 0);
    const precisionAtK = asRequiredNullableFinite(obj, 'precisionAtK', 'report.precisionAtK');
    const precisionAtLabeledK = asRequiredNullableFinite(obj, 'precisionAtLabeledK', 'report.precisionAtLabeledK');
    const expectedEvaluated = Math.min(k, candidateCount);
    if (
      evaluated !== expectedEvaluated ||
      evaluated !== top.length ||
      evaluated !== hits + negatives + unlabeled ||
      hits !== rowHits ||
      negatives !== rowNegatives ||
      unlabeled !== rowUnlabeled
    ) {
      throw badEvalResponse('评估报告计数与明细不一致');
    }
    if (
      evaluated === 0
        ? precisionAtK !== null
        : precisionAtK === null ||
          precisionAtK < 0 ||
          precisionAtK > 1 ||
          Math.abs(precisionAtK - hits / evaluated) > 1e-9
    ) {
      throw badEvalResponse('评估报告 precisionAtK 与 hits/evaluated 不一致');
    }
    const labeled = hits + negatives;
    if (
      labeled === 0
        ? precisionAtLabeledK !== null
        : precisionAtLabeledK === null ||
          precisionAtLabeledK < 0 ||
          precisionAtLabeledK > 1 ||
          Math.abs(precisionAtLabeledK - hits / labeled) > 1e-9
    ) {
      throw badEvalResponse('评估报告 precisionAtLabeledK 与 hits/(hits+negatives) 不一致');
    }
    return {
      set,
      runId,
      providerKey,
      k,
      candidateCount,
      evaluated,
      hits,
      negatives,
      unlabeled,
      precisionAtK,
      precisionAtLabeledK,
      top,
    };
  });
}

export function projectCoverageReport(
  raw: unknown,
  expected?: { sourceA: string; sourceB: string; region?: string; category?: string },
  requestId?: string,
): CoverageReportDto {
  return withEvalRequestId(requestId, () => {
    const obj = asObj(raw, 'coverageReport');
    const sourceA = asStrictStr(requireOwn(obj, 'sourceA', 'coverage.sourceA'), 'coverage.sourceA', 128, 1);
    const sourceB = asStrictStr(requireOwn(obj, 'sourceB', 'coverage.sourceB'), 'coverage.sourceB', 128, 1);
    const region = asStrictStr(requireOwn(obj, 'region', 'coverage.region'), 'coverage.region', 80, 1);
    const category = asStrictStr(requireOwn(obj, 'category', 'coverage.category'), 'coverage.category', 200, 1);
    if (sourceA === sourceB) {
      throw badEvalResponse('覆盖率响应双源不能相同');
    }
    if (expected) {
      if (sourceA !== expected.sourceA || sourceB !== expected.sourceB) {
        throw badEvalResponse('覆盖率响应来源与请求参数不一致');
      }
      if (expected.region !== undefined && region !== canonicalEvaluationRegion(expected.region)) {
        throw badEvalResponse('覆盖率响应地区与请求参数不一致');
      }
      if (expected.category !== undefined && category !== expected.category.trim()) {
        throw badEvalResponse('覆盖率响应品类与请求参数不一致');
      }
    }
    const rawReason = requireOwn(obj, 'reason', 'coverage.reason');
    const reason = rawReason === null
      ? null
      : rawReason === 'EMPTY_SOURCE'
        ? 'EMPTY_SOURCE'
        : (() => { throw badEvalResponse('无效 reason'); })();
    const rawWarning = requireOwn(obj, 'warning', 'coverage.warning');
    const warning = rawWarning === null
      ? null
      : rawWarning === 'ZERO_OVERLAP'
        ? 'ZERO_OVERLAP'
        : (() => { throw badEvalResponse('无效 warning'); })();
    const countA = asInt(requireOwn(obj, 'countA', 'coverage.countA'), 'coverage.countA', 0);
    const countB = asInt(requireOwn(obj, 'countB', 'coverage.countB'), 'coverage.countB', 0);
    const overlap = asInt(requireOwn(obj, 'overlap', 'coverage.overlap'), 'coverage.overlap', 0);
    const observedUnion = asInt(requireOwn(obj, 'observedUnion', 'coverage.observedUnion'), 'coverage.observedUnion', 0);
    const estimable = asBool(requireOwn(obj, 'estimable', 'coverage.estimable'), 'coverage.estimable');
    const estimate = asRequiredNullableFinite(obj, 'estimate', 'coverage.estimate');
    const ciLow = asRequiredNullableFinite(obj, 'ciLow', 'coverage.ciLow');
    const ciHigh = asRequiredNullableFinite(obj, 'ciHigh', 'coverage.ciHigh');
    const recallEstimate = asRequiredNullableFinite(obj, 'recallEstimate', 'coverage.recallEstimate');
    if (overlap > countA || overlap > countB || observedUnion !== countA + countB - overlap) {
      throw badEvalResponse('覆盖率计数与并集不一致');
    }
    const emptySource = countA === 0 || countB === 0;
    if (emptySource) {
      if (
        estimable !== false ||
        reason !== 'EMPTY_SOURCE' ||
        warning !== null ||
        estimate !== null ||
        ciLow !== null ||
        ciHigh !== null ||
        recallEstimate !== null
      ) {
        throw badEvalResponse('空源覆盖率响应不符合 EMPTY_SOURCE 口径');
      }
    } else {
      const expectedWarning = overlap === 0 ? 'ZERO_OVERLAP' : null;
      if (estimable !== true || reason !== null || warning !== expectedWarning) {
        throw badEvalResponse('可估计覆盖率标志或 ZERO_OVERLAP 警告与计数不一致');
      }
      if (estimate === null || ciLow === null || ciHigh === null || recallEstimate === null) {
        throw badEvalResponse('可估计覆盖率缺少必需数值字段');
      }
      const expectedEstimate = ((countA + 1) * (countB + 1)) / (overlap + 1) - 1;
      const expectedVariance =
        ((countA + 1) * (countB + 1) * (countA - overlap) * (countB - overlap)) /
        ((overlap + 1) * (overlap + 1) * (overlap + 2));
      const halfWidth = 1.96 * Math.sqrt(expectedVariance);
      const expectedCiLow = Math.min(Math.max(expectedEstimate - halfWidth, observedUnion), expectedEstimate);
      const expectedCiHigh = Math.max(expectedEstimate + halfWidth, expectedEstimate);
      const expectedRecall = observedUnion / expectedEstimate;
      if (
        ciLow > estimate ||
        estimate > ciHigh ||
        recallEstimate < 0 ||
        recallEstimate > 1 ||
        Math.abs(estimate - expectedEstimate) > 1e-5 ||
        Math.abs(ciLow - expectedCiLow) > 1e-5 ||
        Math.abs(ciHigh - expectedCiHigh) > 1e-5 ||
        Math.abs(recallEstimate - expectedRecall) > 1e-5
      ) {
        throw badEvalResponse('覆盖率 Chapman 估计、区间或召回率与计数不一致');
      }
    }
    return {
      region,
      category,
      sourceA,
      sourceB,
      countA,
      countB,
      overlap,
      estimator: asStrictStr(requireOwn(obj, 'estimator', 'coverage.estimator'), 'coverage.estimator', 64, 1),
      estimable,
      reason,
      observedUnion,
      estimate,
      ciLow,
      ciHigh,
      recallEstimate,
      warning,
      computedAt: asIso(requireOwn(obj, 'computedAt', 'coverage.computedAt'), 'coverage.computedAt'),
    };
  });
}
