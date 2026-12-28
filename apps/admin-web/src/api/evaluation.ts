import { adminRequest, isId } from './desk';

export interface EvaluationSetView {
  id: string;
  name: string;
  version: number;
  icpId: string | null;
  description: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface EvaluationSetSummary extends EvaluationSetView {
  labelCount: number;
  positiveCount: number;
  negativeCount: number;
}

export interface CoverageHistoryItem {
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

export interface EvaluationRunOption {
  runId: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
}

export type EvaluationLabelValue = 'POSITIVE' | 'NEGATIVE';

export interface EvaluationLabelInput {
  canonicalCompanyId?: string | null;
  domain?: string | null;
  name?: string | null;
  country?: string | null;
  label: EvaluationLabelValue;
  note?: string | null;
}

export interface EvaluationReportRow {
  canonicalCompanyId: string;
  name: string;
  domain: string | null;
  country: string | null;
  verdict: string;
  score: number;
  label: EvaluationLabelValue | null;
}

export interface EvaluationReport {
  set: EvaluationSetView;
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
  top: EvaluationReportRow[];
}

export interface CoverageReport extends Omit<CoverageHistoryItem, 'id'> {
  estimable: boolean;
  reason: 'EMPTY_SOURCE' | null;
  observedUnion: number;
  recallEstimate: number | null;
  warning: 'ZERO_OVERLAP' | null;
}

interface EvaluationSetsResponse {
  workspaceId: string;
  sets: EvaluationSetSummary[];
  coverageHistory: CoverageHistoryItem[];
}

interface EvaluationRunsResponse {
  workspaceId: string;
  runs: EvaluationRunOption[];
}

function evaluationPath(workspaceId: string) {
  return '/support/' + encodeURIComponent(workspaceId) + '/evaluation';
}

export async function listEvaluationSets(workspaceId: string, signal: AbortSignal) {
  const res = await adminRequest<EvaluationSetsResponse>(evaluationPath(workspaceId) + '/sets', signal);
  if (res?.workspaceId !== workspaceId.toLowerCase() ||
      !Array.isArray(res.sets) || !Array.isArray(res.coverageHistory)) throw new Error('Invalid evaluation sets response');
  return res;
}

export async function listEvaluationRuns(workspaceId: string, signal: AbortSignal) {
  const res = await adminRequest<EvaluationRunsResponse>(evaluationPath(workspaceId) + '/runs', signal);
  if (res?.workspaceId !== workspaceId.toLowerCase() || !Array.isArray(res.runs)) {
    throw new Error('Invalid evaluation runs response');
  }
  return res;
}

export async function createEvaluationSet(
  workspaceId: string,
  input: { name: string; version?: number; icpId?: string | null; description?: string | null },
  signal: AbortSignal,
) {
  const { name, version, icpId, description } = input;
  const res = await adminRequest<{ data: EvaluationSetView }>(
    evaluationPath(workspaceId) + '/sets', signal, { name, version, icpId, description },
  );
  const data = res?.data;
  if (!isId(data?.id) || typeof data.name !== 'string' || !data.name.trim() ||
      !Number.isInteger(data.version) || data.version < 1) throw new Error('Invalid evaluation set response');
  return data;
}

export async function addEvaluationLabels(
  workspaceId: string, setId: string, labels: EvaluationLabelInput[], signal: AbortSignal,
) {
  const payload = labels.map(({ canonicalCompanyId, domain, name, country, label, note }) => ({
    canonicalCompanyId, domain, name, country, label, note,
  }));
  const res = await adminRequest<{ data: { setId: string; upserted: number } }>(
    evaluationPath(workspaceId) + '/sets/' + encodeURIComponent(setId) + '/labels', signal, { labels: payload },
  );
  const data = res?.data;
  if (typeof data?.setId !== 'string' || data.setId.toLowerCase() !== setId.toLowerCase() ||
      !Number.isInteger(data.upserted) || data.upserted !== payload.length) {
    throw new Error('Invalid evaluation labels response');
  }
  return data;
}

export async function getEvaluationReport(
  workspaceId: string, setId: string, params: { runId: string; providerKey?: string; k?: number }, signal: AbortSignal,
) {
  const query = new URLSearchParams({ runId: params.runId });
  if (params.k !== undefined) query.set('k', String(params.k));
  if (params.providerKey !== undefined) query.set('providerKey', params.providerKey);
  const res = await adminRequest<{ data: EvaluationReport }>(
    evaluationPath(workspaceId) + '/sets/' + encodeURIComponent(setId) + '/report?' + query, signal,
  );
  const top = res?.data?.top;
  if (res?.data?.set?.id !== setId.toLowerCase() || res.data.runId !== params.runId.toLowerCase() ||
      !Array.isArray(top)) throw new Error('Invalid evaluation report response');
  const seenCompanies = new Set<string>();
  for (const row of top) {
    const cid = typeof row?.canonicalCompanyId === 'string' ? row.canonicalCompanyId.toLowerCase() : '';
    if (!isId(cid) || seenCompanies.has(cid)) throw new Error('Invalid evaluation report response');
    seenCompanies.add(cid);
  }
  return res.data;
}

export async function computeEvaluationCoverage(
  workspaceId: string, input: { sourceA: string; sourceB: string; region: string; category: string }, signal: AbortSignal,
) {
  const { sourceA, sourceB, region, category } = input;
  const res = await adminRequest<{ data: CoverageReport }>(
    evaluationPath(workspaceId) + '/coverage', signal, { sourceA, sourceB, region, category }, 'POST',
  );
  const data = res?.data;
  if (!data || typeof data.estimable !== 'boolean' ||
      ![data.countA, data.countB, data.overlap, data.observedUnion].every(count => Number.isInteger(count) && count >= 0) ||
      typeof data.computedAt !== 'string' || Number.isNaN(Date.parse(data.computedAt))) {
    throw new Error('Invalid evaluation coverage response');
  }
  return data;
}
