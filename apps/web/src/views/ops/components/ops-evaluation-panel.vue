<script lang="ts" setup>
import { computed, onMounted, ref, watch } from 'vue';

import { formatDateTime } from '@gain-saas/shared';
import { Input } from 'ant-design-vue';

import GsModal from '#/components/gainos/ui/gs-modal.vue';
import { preferences } from '@vben/preferences';

import { opsErrorText } from '#/api/ops-error';
import { $t } from '#/locales';

defineOptions({ name: 'OpsEvaluationPanel' });

export interface WorkspaceOption {
  id: string;
  name: string;
}

interface EvaluationSetRow {
  id: string;
  name: string;
  version: number;
  icpId: string | null;
  description: string | null;
  createdBy: string | null;
  createdAt: string;
  labelCount: number;
  positiveCount: number;
  negativeCount: number;
}

interface CoverageEstimateRow {
  id?: string;
  region: string;
  category: string;
  sourceA: string;
  sourceB: string;
  countA: number;
  countB: number;
  overlap: number;
  estimator: string;
  estimable?: boolean;
  reason?: string | null;
  observedUnion?: number;
  estimate: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  recallEstimate?: number | null;
  warning?: string | null;
  computedAt: string;
}

interface EvaluationReportRow {
  canonicalCompanyId: string;
  name: string;
  domain: string | null;
  country: string | null;
  verdict: string;
  score: number;
  label: 'POSITIVE' | 'NEGATIVE' | null;
}

interface EvaluationReportView {
  set: { id: string; name: string; version: number };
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

interface DiscoveryRunOption {
  id: string;
  status: string;
  created_at?: string;
}

const props = defineProps<{
  workspaces?: WorkspaceOption[];
}>();

const emit = defineEmits<{
  (e: 'notice', message: string): void;
  (e: 'error', message: string): void;
}>();

const localWorkspaces = ref<WorkspaceOption[]>([]);
const workspaceList = computed(() =>
  props.workspaces && props.workspaces.length > 0 ? props.workspaces : localWorkspaces.value,
);
const selectedWorkspaceId = ref('');
const subTab = ref<'sets' | 'report' | 'coverage'>('sets');

const loadingSets = ref(false);
const errorText = ref('');
const sets = ref<EvaluationSetRow[]>([]);
const coverageHistory = ref<CoverageEstimateRow[]>([]);
const recentRuns = ref<DiscoveryRunOption[]>([]);

const createOpen = ref(false);
const createBusy = ref(false);
const createForm = ref({ name: '', version: 1, description: '' });

const labelTargetSet = ref<EvaluationSetRow | null>(null);
const labelBusy = ref(false);
const labelForm = ref({
  domain: '',
  name: '',
  country: '',
  label: 'POSITIVE' as 'POSITIVE' | 'NEGATIVE',
  note: '',
});
const labelModalOpen = computed({
  get: () => labelTargetSet.value !== null,
  set: (v: boolean) => {
    if (!v && !labelBusy.value) {
      labelTargetSet.value = null;
    }
  },
});

const reportSetId = ref('');
const reportRunId = ref('');
const reportProviderKey = ref('');
const reportK = ref(10);
const reportLoading = ref(false);
const reportData = ref<EvaluationReportView | null>(null);

const covSourceA = ref('serper');
const covSourceB = ref('exa');
const covRegion = ref('DE');
const covCategory = ref('');
const covLoading = ref(false);
const covResult = ref<CoverageEstimateRow | null>(null);

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers({ 'content-type': 'application/json', 'Accept-Language': preferences.app.locale });
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const response = await fetch(path, { credentials: 'include', ...init, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(opsErrorText(body, response.status));
  }
  return body as T;
}

function pct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return $t('opsWave3.common.none');
  }
  return `${(value * 100).toFixed(1)}%`;
}

function fmtNum(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return $t('opsWave3.common.none');
  }
  return Math.round(value).toLocaleString();
}

async function ensureWorkspaces(): Promise<void> {
  if (workspaceList.value.length > 0) {
    if (!selectedWorkspaceId.value) {
      selectedWorkspaceId.value = workspaceList.value[0]!.id;
    }
    return;
  }
  try {
    const res = await api<{ workspaces: WorkspaceOption[] }>('/api/ops/workspaces');
    localWorkspaces.value = Array.isArray(res.workspaces) ? res.workspaces : [];
    if (!selectedWorkspaceId.value && localWorkspaces.value[0]) {
      selectedWorkspaceId.value = localWorkspaces.value[0].id;
    }
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err);
  }
}

async function loadWorkspaceEvaluationData(): Promise<void> {
  if (!selectedWorkspaceId.value) return;
  loadingSets.value = true;
  errorText.value = '';
  try {
    const [setsRes, runsRes] = await Promise.all([
      api<{ data: { sets: EvaluationSetRow[]; coverageHistory: CoverageEstimateRow[] } }>(
        `/api/ops/evaluation/sets?workspaceId=${encodeURIComponent(selectedWorkspaceId.value)}`,
      ),
      api<{ runs: DiscoveryRunOption[] }>(
        `/api/ops/workspaces/${encodeURIComponent(selectedWorkspaceId.value)}/runs`,
      ).catch(() => ({ runs: [] })),
    ]);
    sets.value = setsRes.data?.sets ?? [];
    coverageHistory.value = setsRes.data?.coverageHistory ?? [];
    recentRuns.value = Array.isArray(runsRes.runs) ? runsRes.runs : [];
    if (!reportSetId.value && sets.value[0]) {
      reportSetId.value = sets.value[0].id;
    }
    if (!reportRunId.value && recentRuns.value[0]) {
      reportRunId.value = recentRuns.value[0].id;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errorText.value = msg;
    emit('error', msg);
  } finally {
    loadingSets.value = false;
  }
}

async function submitCreateSet(): Promise<void> {
  if (!selectedWorkspaceId.value || createBusy.value) return;
  const name = createForm.value.name.trim();
  if (!name) return;
  createBusy.value = true;
  try {
    const res = await api<{ data: EvaluationSetRow }>('/api/ops/evaluation/sets', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: selectedWorkspaceId.value,
        name,
        version: Number(createForm.value.version) || 1,
        ...(createForm.value.description.trim()
          ? { description: createForm.value.description.trim() }
          : {}),
      }),
    });
    const created = res.data;
    if (created?.id) {
      reportSetId.value = created.id;
    }
    emit(
      'notice',
      $t('opsWave3.evaluation.setCreatedNotice', {
        name: created?.name ?? name,
        version: created?.version ?? createForm.value.version,
      }),
    );
    createOpen.value = false;
    createForm.value = { name: '', version: 1, description: '' };
    await loadWorkspaceEvaluationData();
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    createBusy.value = false;
  }
}

function openAddLabel(setRow: EvaluationSetRow): void {
  labelTargetSet.value = setRow;
  labelForm.value = { domain: '', name: '', country: '', label: 'POSITIVE', note: '' };
}

async function submitLabel(): Promise<void> {
  if (!labelTargetSet.value || !selectedWorkspaceId.value || labelBusy.value) return;
  const domain = labelForm.value.domain.trim();
  const name = labelForm.value.name.trim();
  if (!domain && !name) {
    emit('error', $t('opsWave3.evaluation.labelMissingCandidate'));
    return;
  }
  labelBusy.value = true;
  try {
    const res = await api<{ data: { upserted: number } }>(
      `/api/ops/evaluation/sets/${encodeURIComponent(labelTargetSet.value.id)}/labels`,
      {
        method: 'POST',
        body: JSON.stringify({
          workspaceId: selectedWorkspaceId.value,
          labels: [
            {
              ...(domain ? { domain } : {}),
              ...(name ? { name } : {}),
              ...(labelForm.value.country.trim() ? { country: labelForm.value.country.trim() } : {}),
              label: labelForm.value.label,
              ...(labelForm.value.note.trim() ? { note: labelForm.value.note.trim() } : {}),
            },
          ],
        }),
      },
    );
    emit(
      'notice',
      $t('opsWave3.evaluation.labelSavedNotice', { count: res.data?.upserted ?? 1 }),
    );
    labelTargetSet.value = null;
    await loadWorkspaceEvaluationData();
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    labelBusy.value = false;
  }
}

async function runPrecisionReport(): Promise<void> {
  if (!selectedWorkspaceId.value || !reportSetId.value.trim() || !reportRunId.value.trim()) return;
  reportLoading.value = true;
  errorText.value = '';
  try {
    const params = new URLSearchParams({
      workspaceId: selectedWorkspaceId.value,
      runId: reportRunId.value.trim(),
      k: String(Math.min(50, Math.max(1, Number(reportK.value) || 10))),
    });
    if (reportProviderKey.value.trim()) {
      params.set('providerKey', reportProviderKey.value.trim());
    }
    const res = await api<{ data: EvaluationReportView }>(
      `/api/ops/evaluation/sets/${encodeURIComponent(reportSetId.value.trim())}/report?${params.toString()}`,
    );
    reportData.value = res.data ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    reportData.value = null;
    errorText.value = msg;
    emit('error', msg);
  } finally {
    reportLoading.value = false;
  }
}

async function computeCoverage(): Promise<void> {
  if (!selectedWorkspaceId.value || !covSourceA.value.trim() || !covSourceB.value.trim()) return;
  covLoading.value = true;
  errorText.value = '';
  try {
    const params = new URLSearchParams({
      workspaceId: selectedWorkspaceId.value,
      sourceA: covSourceA.value.trim(),
      sourceB: covSourceB.value.trim(),
      region: covRegion.value.trim(),
      category: covCategory.value.trim(),
    });
    const res = await api<{ data: CoverageEstimateRow }>(
      `/api/ops/evaluation/coverage?${params.toString()}`,
    );
    covResult.value = res.data ?? null;
    await loadWorkspaceEvaluationData();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errorText.value = msg;
    emit('error', msg);
  } finally {
    covLoading.value = false;
  }
}

function handleWorkspaceChange(): void {
  reportSetId.value = '';
  reportRunId.value = '';
  reportData.value = null;
  covResult.value = null;
  void loadWorkspaceEvaluationData();
}

watch(
  () => props.workspaces,
  (next) => {
    if (next && next.length > 0 && !selectedWorkspaceId.value) {
      selectedWorkspaceId.value = next[0]!.id;
      void loadWorkspaceEvaluationData();
    }
  },
);

onMounted(async () => {
  await ensureWorkspaces();
  if (selectedWorkspaceId.value) {
    await loadWorkspaceEvaluationData();
  }
});
</script>

<template>
  <!-- terms-lint-disable-file: 运营台获客质量评估与 Chapman 双源覆盖估计工作台 -->
  <div class="ops__stack" data-gs="ops-evaluation-panel">
    <article class="ops__card ops__card--wide">
      <div class="ops__toolbar">
        <div>
          <h3>{{ $t('opsWave3.evaluation.title') }}</h3>
          <p class="ops__muted">{{ $t('opsWave3.evaluation.subtitle') }}</p>
        </div>
        <div class="ops__row-actions">
          <select
            v-model="selectedWorkspaceId"
            :aria-label="$t('opsWave3.common.workspace')"
            data-gs="ops-eval-workspace-select"
            @change="handleWorkspaceChange"
          >
            <option v-if="workspaceList.length === 0" value="">
              {{ $t('opsWave3.common.selectWorkspace') }}
            </option>
            <option v-for="ws in workspaceList" :key="ws.id" :value="ws.id">
              {{ ws.name }}
            </option>
          </select>
          <button type="button" class="ops__btn" :disabled="loadingSets" @click="loadWorkspaceEvaluationData">
            {{ loadingSets ? $t('opsWave3.common.loading') : $t('opsWave3.common.refresh') }}
          </button>
        </div>
      </div>

      <div class="ops-subtabs" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="subTab === 'sets'"
          class="ops-subtab"
          :class="{ 'is-active': subTab === 'sets' }"
          data-gs="ops-eval-tab-sets"
          @click="subTab = 'sets'"
        >
          {{ $t('opsWave3.evaluation.subtabSets') }}
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="subTab === 'report'"
          class="ops-subtab"
          :class="{ 'is-active': subTab === 'report' }"
          data-gs="ops-eval-tab-report"
          @click="subTab = 'report'"
        >
          {{ $t('opsWave3.evaluation.subtabReport') }}
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="subTab === 'coverage'"
          class="ops-subtab"
          :class="{ 'is-active': subTab === 'coverage' }"
          data-gs="ops-eval-tab-coverage"
          @click="subTab = 'coverage'"
        >
          {{ $t('opsWave3.evaluation.subtabCoverage') }}
        </button>
      </div>

      <p v-if="errorText" class="ops__error" role="alert" data-gs="ops-eval-error">
        {{ errorText }}
      </p>

      <!-- Sub-tab 1: Golden Sets & Labels -->
      <div v-if="subTab === 'sets'" class="ops__stack" data-gs="ops-eval-sets-view">
        <div class="ops__toolbar">
          <strong>{{ $t('opsWave3.evaluation.setsListTitle') }}</strong>
          <button
            type="button"
            class="ops__btn ops__btn--primary"
            :disabled="!selectedWorkspaceId"
            data-gs="ops-eval-create-set-btn"
            @click="createOpen = true"
          >
            {{ $t('opsWave3.evaluation.createSetBtn') }}
          </button>
        </div>

        <p v-if="loadingSets && sets.length === 0" class="ops__muted">
          {{ $t('opsWave3.common.loading') }}
        </p>

        <div v-else-if="sets.length === 0" class="ops-empty" data-gs="ops-eval-sets-empty">
          <strong>{{ $t('opsWave3.evaluation.emptySetsTitle') }}</strong>
          <p class="ops__muted">{{ $t('opsWave3.evaluation.emptySetsHint') }}</p>
          <button
            type="button"
            class="ops__btn ops__btn--primary"
            :disabled="!selectedWorkspaceId"
            @click="createOpen = true"
          >
            {{ $t('opsWave3.evaluation.createSetBtn') }}
          </button>
        </div>

        <div v-else class="ops__table-wrap">
          <table class="ops__table" data-gs="ops-eval-sets-table">
            <thead>
              <tr>
                <th>{{ $t('opsWave3.evaluation.colSetName') }}</th>
                <th>{{ $t('opsWave3.evaluation.colLabels') }}</th>
                <th>{{ $t('opsWave3.evaluation.colDesc') }}</th>
                <th>{{ $t('opsWave3.evaluation.colCreatedAt') }}</th>
                <th>{{ $t('opsWave3.common.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in sets" :key="item.id">
                <td>
                  <strong>{{ item.name }}</strong>
                  <span class="ops__pill">v{{ item.version }}</span>
                </td>
                <td>
                  {{ $t('opsWave3.evaluation.labelCount', { total: item.labelCount, pos: item.positiveCount, neg: item.negativeCount }) }}
                </td>
                <td>{{ item.description || $t('opsWave3.common.none') }}</td>
                <td>{{ formatDateTime(item.createdAt) || $t('opsWave3.common.none') }}</td>
                <td class="ops__row-actions">
                  <button
                    type="button"
                    class="ops__btn"
                    :data-gs="`ops-eval-add-label-${item.id}`"
                    @click="openAddLabel(item)"
                  >
                    {{ $t('opsWave3.evaluation.addLabelBtn') }}
                  </button>
                  <button
                    type="button"
                    class="ops__btn"
                    @click="reportSetId = item.id; subTab = 'report'"
                  >
                    {{ $t('opsWave3.evaluation.subtabReport') }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Sub-tab 2: Top-K Precision Report -->
      <div v-else-if="subTab === 'report'" class="ops__stack" data-gs="ops-eval-report-view">
        <div class="ops__inline-form">
          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.reportSetSelect') }}</span>
            <select v-if="sets.length > 0" v-model="reportSetId" data-gs="ops-eval-report-set">
              <option v-for="s in sets" :key="s.id" :value="s.id">
                {{ s.name }} (v{{ s.version }})
              </option>
            </select>
            <input
              v-else
              v-model="reportSetId"
              type="text"
              :placeholder="$t('opsWave3.evaluation.reportSetIdInput')"
              data-gs="ops-eval-report-set-input"
            />
          </label>

          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.reportTaskSelect') }}</span>
            <select v-if="recentRuns.length > 0" v-model="reportRunId" data-gs="ops-eval-report-run">
              <option v-for="r in recentRuns" :key="r.id" :value="r.id">
                {{ r.status }} · {{ formatDateTime(r.created_at) || r.id.slice(0, 8) }}
              </option>
            </select>
            <input
              v-else
              v-model="reportRunId"
              type="text"
              :placeholder="$t('opsWave3.evaluation.reportTaskIdPlaceholder')"
              data-gs="ops-eval-report-run-input"
            />
          </label>

          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.reportProvider') }}</span>
            <input
              v-model="reportProviderKey"
              type="text"
              :placeholder="$t('opsWave3.evaluation.reportProviderPlaceholder')"
            />
          </label>

          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.reportK') }}</span>
            <input v-model.number="reportK" type="number" min="1" max="50" />
          </label>

          <button
            type="button"
            class="ops__btn ops__btn--primary"
            :disabled="reportLoading || !selectedWorkspaceId || !reportSetId.trim() || !reportRunId.trim()"
            data-gs="ops-eval-run-report-btn"
            @click="runPrecisionReport"
          >
            {{ reportLoading ? $t('opsWave3.common.loading') : $t('opsWave3.evaluation.runReportBtn') }}
          </button>
        </div>

        <p v-if="!reportData && !reportLoading" class="ops__muted">
          {{ $t('opsWave3.evaluation.reportEmptyHint') }}
        </p>

        <template v-else-if="reportData">
          <div class="ops-kpi-grid" data-gs="ops-eval-report-summary">
            <div class="ops-kpi-card">
              <span class="ops-kpi-label">{{ $t('opsWave3.evaluation.precisionAtK', { k: reportData.k }) }}</span>
              <strong class="ops-kpi-value ops-num">{{ pct(reportData.precisionAtK) }}</strong>
            </div>
            <div class="ops-kpi-card">
              <span class="ops-kpi-label">{{ $t('opsWave3.evaluation.precisionAtLabeled') }}</span>
              <strong class="ops-kpi-value ops-num">{{ pct(reportData.precisionAtLabeledK) }}</strong>
            </div>
            <div class="ops-kpi-card">
              <span class="ops-kpi-label">{{ $t('opsWave3.evaluation.candidateTotal') }}</span>
              <strong class="ops-kpi-value ops-num">{{ reportData.candidateCount }}</strong>
              <span class="ops__muted">
                {{ $t('opsWave3.evaluation.evaluatedBreakdown', { k: reportData.evaluated, hits: reportData.hits, neg: reportData.negatives, unlabeled: reportData.unlabeled }) }}
              </span>
            </div>
          </div>

          <div class="ops__table-wrap">
            <table class="ops__table" data-gs="ops-eval-report-table">
              <thead>
                <tr>
                  <th>{{ $t('opsWave3.evaluation.colRank') }}</th>
                  <th>{{ $t('opsWave3.evaluation.colCompany') }}</th>
                  <th>{{ $t('opsWave3.evaluation.colCountry') }}</th>
                  <th>{{ $t('opsWave3.evaluation.colSystemVerdict') }}</th>
                  <th class="ops-num">{{ $t('opsWave3.evaluation.colScore') }}</th>
                  <th>{{ $t('opsWave3.evaluation.colHumanLabel') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, idx) in reportData.top" :key="row.canonicalCompanyId">
                  <td class="ops-num">#{{ idx + 1 }}</td>
                  <td>
                    <strong>{{ row.name }}</strong>
                    <div v-if="row.domain" class="ops__muted">{{ row.domain }}</div>
                  </td>
                  <td>{{ row.country || $t('opsWave3.common.none') }}</td>
                  <td><span class="ops__pill">{{ row.verdict }}</span></td>
                  <td class="ops-num">{{ row.score.toFixed(3) }}</td>
                  <td>
                    <span
                      class="ops__badge"
                      :class="row.label === 'POSITIVE' ? 'is-ok' : row.label === 'NEGATIVE' ? 'is-bad' : 'is-muted'"
                    >
                      {{ row.label === 'POSITIVE' ? $t('opsWave3.evaluation.verdictPositive') : row.label === 'NEGATIVE' ? $t('opsWave3.evaluation.verdictNegative') : $t('opsWave3.evaluation.labelUnlabeled') }}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>

      <!-- Sub-tab 3: Chapman Dual-Source Coverage -->
      <div v-else class="ops__stack" data-gs="ops-eval-coverage-view">
        <div class="ops__inline-form">
          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.coverageSourceA') }}</span>
            <input v-model="covSourceA" type="text" data-gs="ops-eval-cov-a" />
          </label>
          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.coverageSourceB') }}</span>
            <input v-model="covSourceB" type="text" data-gs="ops-eval-cov-b" />
          </label>
          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.coverageRegion') }}</span>
            <input v-model="covRegion" type="text" data-gs="ops-eval-cov-region" />
          </label>
          <label class="ops__field">
            <span>{{ $t('opsWave3.evaluation.coverageCategory') }}</span>
            <input v-model="covCategory" type="text" data-gs="ops-eval-cov-category" />
          </label>
          <button
            type="button"
            class="ops__btn ops__btn--primary"
            :disabled="covLoading || !selectedWorkspaceId || !covSourceA.trim() || !covSourceB.trim() || !covRegion.trim() || !covCategory.trim()"
            data-gs="ops-eval-cov-btn"
            @click="computeCoverage"
          >
            {{ covLoading ? $t('opsWave3.common.loading') : $t('opsWave3.evaluation.coverageCalcBtn') }}
          </button>
        </div>

        <div v-if="covResult" class="ops-kpi-grid" data-gs="ops-eval-cov-result">
          <div class="ops-kpi-card">
            <span class="ops-kpi-label">{{ $t('opsWave3.evaluation.coverageEstimate') }}</span>
            <strong class="ops-kpi-value ops-num">
              {{ covResult.estimable === false ? $t('opsWave3.evaluation.coverageNotEstimable') : fmtNum(covResult.estimate) }}
            </strong>
            <span class="ops__muted">
              {{ $t('opsWave3.evaluation.coverageOverlap', { a: covResult.countA, b: covResult.countB, overlap: covResult.overlap, union: covResult.observedUnion ?? (covResult.countA + covResult.countB - covResult.overlap) }) }}
            </span>
          </div>
          <div class="ops-kpi-card">
            <span class="ops-kpi-label">{{ $t('opsWave3.evaluation.coverageCi') }}</span>
            <strong class="ops-kpi-value ops-num">
              {{ fmtNum(covResult.ciLow) }} ~ {{ fmtNum(covResult.ciHigh) }}
            </strong>
            <span v-if="covResult.warning === 'ZERO_OVERLAP'" class="ops__badge is-warn">
              {{ $t('opsWave3.evaluation.coverageZeroOverlap') }}
            </span>
          </div>
          <div class="ops-kpi-card">
            <span class="ops-kpi-label">{{ $t('opsWave3.evaluation.coverageRecall') }}</span>
            <strong class="ops-kpi-value ops-num">{{ pct(covResult.recallEstimate) }}</strong>
          </div>
        </div>
        <p v-else class="ops__muted">{{ $t('opsWave3.evaluation.coverageEmptyHint') }}</p>

        <div v-if="coverageHistory.length > 0" class="ops__stack">
          <h4>{{ $t('opsWave3.evaluation.coverageHistoryTitle') }}</h4>
          <div class="ops__table-wrap">
            <table class="ops__table">
              <thead>
                <tr>
                  <th>{{ $t('opsWave3.evaluation.coverageRegion') }}</th>
                  <th>{{ $t('opsWave3.evaluation.coverageCategory') }}</th>
                  <th>{{ $t('opsWave3.evaluation.coverageSourceA') }} / {{ $t('opsWave3.evaluation.coverageSourceB') }}</th>
                  <th class="ops-num">{{ $t('opsWave3.evaluation.coverageEstimate') }}</th>
                  <th class="ops-num">{{ $t('opsWave3.evaluation.coverageCi') }}</th>
                  <th>{{ $t('opsWave3.common.updatedAt') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in coverageHistory" :key="row.id || `${row.region}-${row.computedAt}`">
                  <td>{{ row.region }}</td>
                  <td>{{ row.category }}</td>
                  <td>{{ row.sourceA }} vs {{ row.sourceB }} ({{ row.countA }} / {{ row.countB }} / ∩{{ row.overlap }})</td>
                  <td class="ops-num">{{ fmtNum(row.estimate) }}</td>
                  <td class="ops-num">{{ fmtNum(row.ciLow) }} ~ {{ fmtNum(row.ciHigh) }}</td>
                  <td>{{ formatDateTime(row.computedAt) || $t('opsWave3.common.none') }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </article>

    <GsModal
      v-model:open="createOpen"
      :cancel-text="$t('opsWave3.common.cancel')"
      :confirm-loading="createBusy"
      :ok-text="$t('opsWave3.evaluation.createSetBtn')"
      :subtitle="$t('opsWave3.evaluation.createModalSubtitle')"
      :title="$t('opsWave3.evaluation.createModalTitle')"
      size="sm"
      @ok="submitCreateSet"
    >
      <div class="ops__stack" data-gs="ops-eval-create-modal">
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.setName') }} *</span>
          <input
            v-model="createForm.name"
            type="text"
            maxlength="200"
            :placeholder="$t('opsWave3.evaluation.setNamePlaceholder')"
            data-gs="ops-eval-set-name-input"
          />
        </label>
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.setVersion') }}</span>
          <input v-model.number="createForm.version" type="number" min="1" max="1000" />
        </label>
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.setDesc') }}</span>
          <Input.TextArea
            v-model:value="createForm.description"
            :maxlength="4000"
            :placeholder="$t('opsWave3.evaluation.setDescPlaceholder')"
            :rows="3"
          />
        </label>
      </div>
    </GsModal>

    <GsModal
      v-model:open="labelModalOpen"
      :cancel-text="$t('opsWave3.common.cancel')"
      :confirm-loading="labelBusy"
      :ok-text="$t('opsWave3.common.confirm')"
      :subtitle="$t('opsWave3.evaluation.labelModalSubtitle')"
      :title="$t('opsWave3.evaluation.labelModalTitle')"
      size="sm"
      @ok="submitLabel"
    >
      <div class="ops__stack" data-gs="ops-eval-label-modal">
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.labelDomain') }}</span>
          <input
            v-model="labelForm.domain"
            type="text"
            maxlength="253"
            :placeholder="$t('opsWave3.evaluation.labelDomainPlaceholder')"
            data-gs="ops-eval-label-domain"
          />
        </label>
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.labelCompanyName') }}</span>
          <input
            v-model="labelForm.name"
            type="text"
            maxlength="400"
            :placeholder="$t('opsWave3.evaluation.labelCompanyNamePlaceholder')"
          />
        </label>
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.labelCountry') }}</span>
          <input
            v-model="labelForm.country"
            type="text"
            maxlength="64"
            :placeholder="$t('opsWave3.evaluation.labelCountryPlaceholder')"
          />
        </label>
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.labelVerdict') }}</span>
          <select v-model="labelForm.label" data-gs="ops-eval-label-verdict">
            <option value="POSITIVE">{{ $t('opsWave3.evaluation.verdictPositive') }}</option>
            <option value="NEGATIVE">{{ $t('opsWave3.evaluation.verdictNegative') }}</option>
          </select>
        </label>
        <label class="ops__field">
          <span>{{ $t('opsWave3.evaluation.labelNote') }}</span>
          <Input.TextArea
            v-model:value="labelForm.note"
            :maxlength="2000"
            :placeholder="$t('opsWave3.evaluation.labelNotePlaceholder')"
            :rows="2"
          />
        </label>
      </div>
    </GsModal>
  </div>
</template>

<style scoped>
.ops-subtabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--gs-border);
}
.ops-subtab {
  border: 1px solid var(--gs-border-strong);
  background: var(--gs-surface);
  color: var(--gs-fg-2);
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.ops-subtab.is-active {
  background: var(--gs-accent-soft);
  border-color: var(--gs-accent);
  color: var(--gs-accent-fg);
  font-weight: 650;
}
.ops-empty {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 20px 16px;
  border: 1px dashed var(--gs-border-strong);
  border-radius: 12px;
  background: var(--gs-surface-2);
}
.ops-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}
.ops-kpi-card {
  display: grid;
  align-content: start;
  gap: 6px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
}
.ops-kpi-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg-muted);
}
.ops-kpi-value {
  font-size: 22px;
  font-weight: 650;
  color: var(--gs-fg);
}
.ops-num {
  font-variant-numeric: tabular-nums;
}
</style>
