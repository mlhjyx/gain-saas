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

function badEvalResponse(detail: string): BadGatewayException {
  return new BadGatewayException({
    code: 'EVALUATION_INVALID_RESPONSE',
    error: { code: 'EVALUATION_INVALID_RESPONSE', message: detail },
    message: detail,
  });
}

function asObj(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badEvalResponse(`无效响应对象: ${field}`);
  }
  return value as Record<string, unknown>;
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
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

function asNullableUuid(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return asUuid(value, field);
}

function asStr(value: unknown, field: string, maxLen = 4000): string {
  if (typeof value !== 'string') throw badEvalResponse(`无效字符串字段: ${field}`);
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function asNullableStr(value: unknown, field: string, maxLen = 4000): string | null {
  if (value === null || value === undefined) return null;
  return asStr(value, field, maxLen);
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

function asNullableIso(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return asIso(value, field);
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

function asNullableFinite(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  return asFinite(value, field);
}

function asBool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw badEvalResponse(`无效布尔字段: ${field}`);
  return value;
}

export function projectEvaluationSetView(raw: unknown): EvaluationSetViewDto {
  const obj = asObj(raw, 'evaluationSet');
  return {
    id: asUuid(requireOwn(obj, 'id', 'set.id'), 'set.id'),
    name: asStr(requireOwn(obj, 'name', 'set.name'), 'set.name', 200),
    version: asInt(requireOwn(obj, 'version', 'set.version'), 'set.version', 1),
    icpId: asNullableUuid(own(obj, 'icpId'), 'set.icpId'),
    description: asNullableStr(own(obj, 'description'), 'set.description', 4000),
    createdBy: asNullableStr(own(obj, 'createdBy'), 'set.createdBy', 200),
    createdAt: asIso(requireOwn(obj, 'createdAt', 'set.createdAt'), 'set.createdAt'),
  };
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
    region: asStr(requireOwn(obj, 'region', 'coverageHistory.region'), 'coverageHistory.region', 80),
    category: asStr(requireOwn(obj, 'category', 'coverageHistory.category'), 'coverageHistory.category', 200),
    sourceA: asStr(requireOwn(obj, 'sourceA', 'coverageHistory.sourceA'), 'coverageHistory.sourceA', 128),
    sourceB: asStr(requireOwn(obj, 'sourceB', 'coverageHistory.sourceB'), 'coverageHistory.sourceB', 128),
    countA,
    countB,
    overlap,
    estimate: asNullableFinite(own(obj, 'estimate'), 'coverageHistory.estimate'),
    ciLow: asNullableFinite(own(obj, 'ciLow'), 'coverageHistory.ciLow'),
    ciHigh: asNullableFinite(own(obj, 'ciHigh'), 'coverageHistory.ciHigh'),
    estimator: asStr(requireOwn(obj, 'estimator', 'coverageHistory.estimator'), 'coverageHistory.estimator', 64),
    computedAt: asIso(requireOwn(obj, 'computedAt', 'coverageHistory.computedAt'), 'coverageHistory.computedAt'),
  };
}

export function projectEvaluationRunOption(raw: unknown): EvaluationRunOptionDto {
  const obj = asObj(raw, 'evaluationRunOption');
  return {
    runId: asUuid(requireOwn(obj, 'runId', 'run.runId'), 'run.runId'),
    status: asStr(requireOwn(obj, 'status', 'run.status'), 'run.status', 64),
    createdAt: asIso(requireOwn(obj, 'createdAt', 'run.createdAt'), 'run.createdAt'),
    finishedAt: asNullableIso(own(obj, 'finishedAt'), 'run.finishedAt'),
  };
}

export function projectEvaluationReport(
  raw: unknown,
  expectedSetId: string,
  expectedRunId: string,
  expected?: { k?: number; providerKey?: string | null },
): EvaluationReportDto {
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
  const top: EvaluationReportRowDto[] = rawTop.map((item) => {
    const row = asObj(item, 'report.top[]');
    const rawLabel = own(row, 'label');
    let label: EvaluationLabelValue | null = null;
    if (rawLabel !== null && rawLabel !== undefined) {
      if (rawLabel !== 'POSITIVE' && rawLabel !== 'NEGATIVE') {
        throw badEvalResponse('无效标注值');
      }
      label = rawLabel;
    }
    if (label === 'POSITIVE') rowHits += 1;
    else if (label === 'NEGATIVE') rowNegatives += 1;
    else rowUnlabeled += 1;
    return {
      canonicalCompanyId: asUuid(requireOwn(row, 'canonicalCompanyId', 'top.canonicalCompanyId'), 'top.canonicalCompanyId'),
      name: asStr(requireOwn(row, 'name', 'top.name'), 'top.name', 400),
      domain: asNullableStr(own(row, 'domain'), 'top.domain', 253),
      country: asNullableStr(own(row, 'country'), 'top.country', 64),
      verdict: asStr(requireOwn(row, 'verdict', 'top.verdict'), 'top.verdict', 64),
      score: asFinite(requireOwn(row, 'score', 'top.score'), 'top.score'),
      label,
    };
  });
  const providerKey = asNullableStr(own(obj, 'providerKey'), 'report.providerKey', 128);
  const k = asInt(requireOwn(obj, 'k', 'report.k'), 'report.k', 1);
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
  const precisionAtK = asNullableFinite(own(obj, 'precisionAtK'), 'report.precisionAtK');
  const precisionAtLabeledK = asNullableFinite(own(obj, 'precisionAtLabeledK'), 'report.precisionAtLabeledK');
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
}

export function projectCoverageReport(
  raw: unknown,
  expected?: { sourceA: string; sourceB: string },
): CoverageReportDto {
  const obj = asObj(raw, 'coverageReport');
  const sourceA = asStr(requireOwn(obj, 'sourceA', 'coverage.sourceA'), 'coverage.sourceA', 128);
  const sourceB = asStr(requireOwn(obj, 'sourceB', 'coverage.sourceB'), 'coverage.sourceB', 128);
  if (expected && (sourceA !== expected.sourceA || sourceB !== expected.sourceB)) {
    throw badEvalResponse('覆盖率响应来源与请求参数不一致');
  }
  const rawReason = own(obj, 'reason');
  const reason = rawReason === null || rawReason === undefined
    ? null
    : rawReason === 'EMPTY_SOURCE'
      ? 'EMPTY_SOURCE'
      : (() => { throw badEvalResponse('无效 reason'); })();
  const rawWarning = own(obj, 'warning');
  const warning = rawWarning === null || rawWarning === undefined
    ? null
    : rawWarning === 'ZERO_OVERLAP'
      ? 'ZERO_OVERLAP'
      : (() => { throw badEvalResponse('无效 warning'); })();
  const countA = asInt(requireOwn(obj, 'countA', 'coverage.countA'), 'coverage.countA', 0);
  const countB = asInt(requireOwn(obj, 'countB', 'coverage.countB'), 'coverage.countB', 0);
  const overlap = asInt(requireOwn(obj, 'overlap', 'coverage.overlap'), 'coverage.overlap', 0);
  const observedUnion = asInt(requireOwn(obj, 'observedUnion', 'coverage.observedUnion'), 'coverage.observedUnion', 0);
  const estimable = asBool(requireOwn(obj, 'estimable', 'coverage.estimable'), 'coverage.estimable');
  const estimate = asNullableFinite(own(obj, 'estimate'), 'coverage.estimate');
  const ciLow = asNullableFinite(own(obj, 'ciLow'), 'coverage.ciLow');
  const ciHigh = asNullableFinite(own(obj, 'ciHigh'), 'coverage.ciHigh');
  const recallEstimate = asNullableFinite(own(obj, 'recallEstimate'), 'coverage.recallEstimate');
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
    region: asStr(requireOwn(obj, 'region', 'coverage.region'), 'coverage.region', 80),
    category: asStr(requireOwn(obj, 'category', 'coverage.category'), 'coverage.category', 200),
    sourceA,
    sourceB,
    countA,
    countB,
    overlap,
    estimator: asStr(requireOwn(obj, 'estimator', 'coverage.estimator'), 'coverage.estimator', 64),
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
}
