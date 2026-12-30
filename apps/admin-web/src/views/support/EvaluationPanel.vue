<script setup lang="ts">
import { CircleAlert, RefreshCw } from '@lucide/vue';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { activeUserId, endSession, loginNotice, scope } from '../../api/admin';
import { ApiError, isId, time } from '../../api/desk';
import {
  addEvaluationLabels,
  computeEvaluationCoverage,
  createEvaluationSet,
  getEvaluationReport,
  listEvaluationRuns,
  listEvaluationSets,
  type CoverageHistoryItem,
  type CoverageReport,
  type EvaluationLabelValue,
  type EvaluationReport,
  type EvaluationRunOption,
  type EvaluationSetSummary,
} from '../../api/evaluation';
import { canDiagnose } from '../../api/support';

const props = defineProps<{ workspaceId: string }>();
const tab = ref<'sets' | 'report' | 'coverage'>('sets');
const sets = shallowRef<EvaluationSetSummary[]>([]);
const coverageHistory = shallowRef<CoverageHistoryItem[]>([]);
const recentRuns = shallowRef<EvaluationRunOption[]>([]);
const reportData = shallowRef<EvaluationReport>();
const covResult = shallowRef<CoverageReport>();
const selectedSetId = ref('');
const selectedRunId = ref('');
const manualRunId = ref('');
const providerKey = ref('');
const reportK = ref<number | ''>(10);
const createOpen = ref(false);
const labelSetId = ref('');
const createForm = ref(newCreateForm());
const labelForm = ref(newLabelForm());
const coverageForm = ref(newCoverageForm());
const loading = ref(false);
const setsLoaded = ref(false);
const feedback = ref('');
const errorText = ref('');
const labelSet = computed(() => sets.value.find(item => item.id === labelSetId.value));
const allowed = computed(() => canDiagnose.value && !!activeUserId.value &&
  isId(props.workspaceId) && scope.value === props.workspaceId);
const verdictLabels: Record<EvaluationLabelValue, string> = { POSITIVE: '正例', NEGATIVE: '负例' };
const providerKeyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const estimateFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

let currentSeq = 0;
let pending: AbortController | undefined;

function newCreateForm() {
  return { name: '', version: 1 as number | '', description: '' };
}

function newLabelForm() {
  return { domain: '', name: '', country: '', label: 'POSITIVE' as EvaluationLabelValue, note: '' };
}

function newCoverageForm() {
  return { sourceA: 'serper', sourceB: 'exa', region: 'DE', category: '' };
}

function stopRequest() {
  currentSeq++;
  pending?.abort();
  pending = undefined;
}

function clearState() {
  stopRequest();
  tab.value = 'sets';
  sets.value = [];
  coverageHistory.value = [];
  recentRuns.value = [];
  reportData.value = undefined;
  covResult.value = undefined;
  selectedSetId.value = '';
  selectedRunId.value = '';
  manualRunId.value = '';
  providerKey.value = '';
  reportK.value = 10;
  createOpen.value = false;
  labelSetId.value = '';
  createForm.value = newCreateForm();
  labelForm.value = newLabelForm();
  coverageForm.value = newCoverageForm();
  loading.value = false;
  setsLoaded.value = false;
  feedback.value = '';
  errorText.value = '';
}

function handleError(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      clearState();
      if (error.status === 401) {
        endSession();
        loginNotice.value = '管理会话已过期或权限有变，请重新登录。';
      } else {
        errorText.value = '当前账号没有此工作空间的 AI 质量评估权限。';
      }
      return;
    }
    if (error.status === 503 && error.code === 'EVALUATION_DB_UNAVAILABLE') {
      sets.value = [];
      coverageHistory.value = [];
      setsLoaded.value = false;
      labelSetId.value = '';
      labelForm.value = newLabelForm();
      errorText.value = '评估数据库当前不可用，无法读取样本集与覆盖历史（并非空库）';
      return;
    }
    if (error.status === 400) {
      errorText.value = '提交参数有误，请检查输入格式后重试。';
      return;
    }
    if (error.status === 409 && error.code === 'EVALUATION_SET_EXISTS') {
      errorText.value = '同名同版本的样本集已存在。';
      return;
    }
  }
  errorText.value = fallback;
}

interface RequestContext {
  workspaceId: string;
  signal: AbortSignal;
  current: () => boolean;
}

async function runRequest(fallback: string, action: (ctx: RequestContext) => Promise<void>) {
  if (!allowed.value || loading.value) return;
  const workspaceId = props.workspaceId;
  const seq = ++currentSeq;
  const controller = new AbortController();
  pending = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
  const current = () => seq === currentSeq && props.workspaceId === workspaceId &&
    canDiagnose.value && allowed.value;

  loading.value = true;
  feedback.value = '';
  errorText.value = '';
  try {
    await action({ workspaceId, signal, current });
  } catch (error) {
    if (current()) {
      handleError(error, feedback.value ? '操作已完成。暂时无法刷新样本集与覆盖历史，请手动刷新。' : fallback);
    }
  } finally {
    if (current()) {
      pending = undefined;
      loading.value = false;
    }
  }
}

async function loadSets({ workspaceId, signal, current }: RequestContext) {
  const result = await listEvaluationSets(workspaceId, signal);
  if (!current()) return;
  sets.value = result.sets;
  coverageHistory.value = result.coverageHistory;
  setsLoaded.value = true;
}

function refresh() {
  return runRequest('暂时无法读取评估数据，请刷新重试。', async ctx => {
    await loadSets(ctx);
    if (!ctx.current()) return;
    const result = await listEvaluationRuns(ctx.workspaceId, ctx.signal);
    if (!ctx.current()) return;
    recentRuns.value = result.runs;
    if (!result.runs.some(run => run.runId === selectedRunId.value)) selectedRunId.value = '';
  });
}

function submitCreate() {
  const { name, version, description } = createForm.value;
  if (!name || typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > 1000) return;
  return runRequest('未能确认样本集创建结果，请刷新样本集后核对。', async ctx => {
    const created = await createEvaluationSet(ctx.workspaceId, { name, version, description: description || null }, ctx.signal);
    if (!ctx.current()) return;
    createForm.value = newCreateForm();
    createOpen.value = false;
    feedback.value = '已创建样本集「' + created.name + '」v' + created.version + '。';
    await loadSets(ctx);
  });
}

function openLabel(setId: string) {
  labelForm.value = newLabelForm();
  labelSetId.value = setId;
}

function submitLabel() {
  const setId = labelSetId.value;
  const { domain, name, country, label, note } = labelForm.value;
  if (!isId(setId) || (!domain && !name)) return;
  return runRequest('未能确认标注保存结果，请刷新样本集后核对。', async ctx => {
    await addEvaluationLabels(ctx.workspaceId, setId, [{
      domain: domain || null, name: name || null, country: country || null, label, note: note || null,
    }], ctx.signal);
    if (!ctx.current()) return;
    openLabel('');
    reportData.value = undefined;
    feedback.value = '标注已保存。';
    await loadSets(ctx);
  });
}

function goToReport(setId: string) {
  selectedSetId.value = setId;
  reportData.value = undefined;
  tab.value = 'report';
}

function submitReport() {
  if (!allowed.value || loading.value) return;
  const setId = selectedSetId.value;
  const runId = manualRunId.value || selectedRunId.value;
  const k = reportK.value;
  feedback.value = '';
  reportData.value = undefined;
  if (!isId(setId) || !isId(runId)) {
    errorText.value = '请选择样本集和近期运行，或输入完整的样本集及运行编号。';
    return;
  }
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 1 || k > 50) {
    errorText.value = '截断深度 K 必须是 1 到 50 之间的整数。';
    return;
  }
  const provider = providerKey.value;
  if (provider && !providerKeyPattern.test(provider)) {
    errorText.value = '来源键须为 1 到 128 个字母、数字或符号（_ . : -）。';
    return;
  }
  const params = { runId, k, providerKey: provider || undefined };
  return runRequest('暂时无法生成评估报告，请检查样本集和运行编号后重试。', async ctx => {
    const result = await getEvaluationReport(ctx.workspaceId, setId, params, ctx.signal);
    if (!ctx.current()) return;
    reportData.value = result;
  });
}

function submitCoverage() {
  if (!allowed.value || loading.value) return;
  const input = { ...coverageForm.value };
  if (!input.sourceA || !input.sourceB || !input.region || !input.category) return;
  feedback.value = '';
  if (input.sourceA === input.sourceB) {
    errorText.value = '来源 A 与来源 B 不能相同。';
    return;
  }
  if (!providerKeyPattern.test(input.sourceA) || !providerKeyPattern.test(input.sourceB)) {
    errorText.value = '来源 A 和来源 B 须各为 1 到 128 个字母、数字或符号（_ . : -）。';
    return;
  }
  return runRequest('未能确认覆盖率计算结果，请刷新覆盖历史后核对。', async ctx => {
    covResult.value = undefined;
    const result = await computeEvaluationCoverage(ctx.workspaceId, input, ctx.signal);
    if (!ctx.current()) return;
    covResult.value = result;
    feedback.value = '覆盖率已计算并写入覆盖历史。';
    await loadSets(ctx);
  });
}

function percentage(value: number) {
  return (value * 100).toFixed(1) + '%';
}

function estimate(value: number | null) {
  return value === null ? '—' : estimateFormat.format(value);
}

function interval(low: number | null, high: number | null) {
  return low === null || high === null ? '—' : estimate(low) + ' – ' + estimate(high);
}

watch([() => props.workspaceId, activeUserId, canDiagnose, scope], () => {
  clearState();
  void refresh();
}, { immediate: true, flush: 'sync' });

function useRun(runId: string) {
  if (!allowed.value || loading.value || !isId(runId)) return;
  stopRequest();
  selectedRunId.value = '';
  manualRunId.value = runId;
  providerKey.value = '';
  reportData.value = undefined;
  tab.value = 'report';
  document.querySelector('[data-testid="evaluation-panel"]')?.scrollIntoView({block:'start'});
}
defineExpose({ useRun, loading });
onBeforeUnmount(stopRequest);
</script>

<template>
  <section class="panel pad stack evaluation" data-testid="evaluation-panel" :data-workspace-id="workspaceId">
    <div class="toolbar">
      <div class="evaluation-actions" role="group" aria-label="评估视图">
        <button type="button" class="small-button" :aria-pressed="tab === 'sets'" data-testid="eval-tab-sets" @click="tab = 'sets'">
          样本集与打标
        </button>
        <button type="button" class="small-button" :aria-pressed="tab === 'report'" data-testid="eval-tab-report" @click="tab = 'report'">
          Precision@K 报告
        </button>
        <button type="button" class="small-button" :aria-pressed="tab === 'coverage'" data-testid="eval-tab-coverage" @click="tab = 'coverage'">
          双源覆盖率估计
        </button>
      </div>
      <button type="button" class="small-button inline" :disabled="loading || !allowed" data-testid="eval-refresh-btn" @click="refresh">
        <RefreshCw :size="15" aria-hidden="true" />刷新数据
      </button>
    </div>
    <p v-if="feedback" class="message" role="status" data-testid="eval-feedback">{{ feedback }}</p>
    <p v-if="errorText" class="message error inline" role="alert" data-testid="eval-error">
      <CircleAlert :size="16" aria-hidden="true" />{{ errorText }}
    </p>
    <p v-if="loading" class="muted" role="status">正在处理评估请求…</p>

    <div v-if="tab === 'sets'" class="stack" data-testid="eval-sets-view">
      <div class="toolbar">
        <h2>样本集</h2>
        <button type="button" class="small-button" :disabled="loading || !allowed" :aria-expanded="createOpen"
          data-testid="eval-open-create-btn" @click="createOpen = !createOpen">
          {{ createOpen ? '收起表单' : '新建样本集' }}
        </button>
      </div>
      <form v-if="createOpen" class="panel pad stack" data-testid="eval-create-form" @submit.prevent="submitCreate">
        <div class="fields">
          <label class="field">名称
            <input v-model.trim="createForm.name" required maxlength="200" data-testid="eval-create-name" />
          </label>
          <label class="field">版本
            <input v-model.number="createForm.version" type="number" required min="1" max="1000" data-testid="eval-create-version" />
          </label>
          <label class="field wide">说明（选填）
            <textarea v-model.trim="createForm.description" rows="2" maxlength="4000" data-testid="eval-create-description" />
          </label>
        </div>
        <div class="evaluation-actions">
          <button class="primary" type="submit" :disabled="loading || !allowed || !createForm.name" data-testid="eval-create-submit">
            创建样本集
          </button>
        </div>
      </form>

      <div v-if="setsLoaded && sets.length > 0" class="table-scroll">
        <table data-testid="eval-sets-table" aria-label="样本集">
          <thead><tr><th scope="col">样本集</th><th scope="col">总标注</th><th scope="col">正例</th><th scope="col">负例</th><th scope="col">说明</th><th scope="col">创建时间</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="item in sets" :key="item.id" data-testid="eval-set-row" :data-set-id="item.id"
              :data-set-name="item.name" :data-label-count="item.labelCount"
              :data-positive-count="item.positiveCount" :data-negative-count="item.negativeCount">
              <th scope="row">{{ item.name }} <span class="flag">v{{ item.version }}</span></th>
              <td>{{ item.labelCount }}</td><td>{{ item.positiveCount }}</td><td>{{ item.negativeCount }}</td>
              <td>{{ item.description || '—' }}</td><td>{{ time(item.createdAt) }}</td>
              <td>
                <div class="evaluation-actions">
                  <button type="button" class="small-button" :disabled="loading || !allowed" :aria-expanded="labelSetId === item.id"
                    data-testid="eval-open-label-btn" @click="openLabel(item.id)">打标</button>
                  <button type="button" class="small-button" :disabled="loading || !allowed"
                    data-testid="eval-go-report-btn" @click="goToReport(item.id)">查看报告</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="setsLoaded && !loading && !errorText" class="muted">暂无样本集。</p>

      <form v-if="labelSet" class="panel pad stack" data-testid="eval-label-form" @submit.prevent="submitLabel">
        <h3>为「{{ labelSet.name }}」v{{ labelSet.version }} 打标</h3>
        <p class="muted">域名和公司名至少填写一项。再次标注同一候选可覆盖原结论。</p>
        <div class="fields">
          <label class="field">域名
            <input v-model.trim="labelForm.domain" maxlength="253" data-testid="eval-label-domain" />
          </label>
          <label class="field">公司名
            <input v-model.trim="labelForm.name" maxlength="400" data-testid="eval-label-name" />
          </label>
          <label class="field">国家（选填）
            <input v-model.trim="labelForm.country" maxlength="64" data-testid="eval-label-country" />
          </label>
          <label class="field">标注结论
            <select v-model="labelForm.label" data-testid="eval-label-verdict">
              <option value="POSITIVE">正例</option>
              <option value="NEGATIVE">负例</option>
            </select>
          </label>
          <label class="field wide">备注（选填）
            <textarea v-model.trim="labelForm.note" rows="2" maxlength="2000" data-testid="eval-label-note" />
          </label>
        </div>
        <div class="evaluation-actions">
          <button type="submit" class="primary" :disabled="loading || !allowed || (!labelForm.domain && !labelForm.name)"
            data-testid="eval-label-submit">保存标注</button>
          <button type="button" class="small-button" :disabled="loading" data-testid="eval-label-cancel" @click="openLabel('')">取消</button>
        </div>
      </form>
    </div>

    <div v-else-if="tab === 'report'" class="stack" data-testid="eval-report-view">
      <h2>Precision@K 报告</h2>
      <form class="stack" novalidate @submit.prevent="submitReport">
        <div class="fields">
          <label class="field">样本集
            <select v-if="sets.length" v-model="selectedSetId" required data-testid="eval-report-set">
              <option value="" disabled>选择样本集</option>
              <option v-for="item in sets" :key="item.id" :value="item.id">{{ item.name }} v{{ item.version }}</option>
            </select>
            <input v-else v-model.trim="selectedSetId" required maxlength="36" placeholder="输入样本集编号" data-testid="eval-report-set" />
          </label>
          <label class="field">近期运行
            <select v-model="selectedRunId" data-testid="eval-report-run">
              <option value="">{{ recentRuns.length ? '选择近期运行' : '暂无近期运行' }}</option>
              <option v-for="run in recentRuns" :key="run.runId" :value="run.runId">
                {{ time(run.createdAt) }} · {{ run.status }} · {{ run.runId }}
              </option>
            </select>
          </label>
          <label class="field">运行编号（选填，优先使用）
            <input v-model.trim="manualRunId" maxlength="36" data-testid="eval-report-run-input" />
          </label>
          <label class="field">来源键（选填）
            <input v-model.trim="providerKey" maxlength="128" data-testid="eval-report-provider" />
          </label>
          <label class="field">截断深度 K
            <input v-model.number="reportK" type="number" required min="1" max="50" data-testid="eval-report-k" />
          </label>
        </div>
        <div class="evaluation-actions">
          <button type="submit" class="primary" :disabled="loading || !allowed" data-testid="eval-report-submit">生成报告</button>
        </div>
      </form>

      <template v-if="reportData">
        <div class="panel pad stack" data-testid="eval-report-summary">
          <div>
            <h3>{{ reportData.set.name }} v{{ reportData.set.version }}</h3>
            <p class="muted">运行 {{ reportData.runId }} · K = {{ reportData.k }} · 来源 {{ reportData.providerKey ?? '全部' }}</p>
          </div>
          <dl class="meta metrics">
            <div data-testid="eval-precision-at-k" :data-value="reportData.precisionAtK === null ? 'null' : String(reportData.precisionAtK)">
              <dt>Precision@K · 全部评估候选</dt>
              <dd>{{ reportData.precisionAtK === null ? '—（无候选）' : percentage(reportData.precisionAtK) + '（' + reportData.hits + ' / ' + reportData.evaluated + '）' }}</dd>
            </div>
            <div data-testid="eval-precision-at-labeled" :data-value="reportData.precisionAtLabeledK === null ? 'null' : String(reportData.precisionAtLabeledK)">
              <dt>Precision@K · 已标注候选</dt>
              <dd>{{ reportData.precisionAtLabeledK === null ? '—（无已标注候选）' : percentage(reportData.precisionAtLabeledK) + '（' + reportData.hits + ' / ' + (reportData.hits + reportData.negatives) + '）' }}</dd>
            </div>
            <div data-testid="eval-breakdown" :data-candidates="reportData.candidateCount" :data-evaluated="reportData.evaluated"
              :data-hits="reportData.hits" :data-negatives="reportData.negatives" :data-unlabeled="reportData.unlabeled">
              <dt>候选明细</dt>
              <dd>候选 {{ reportData.candidateCount }} · 已评估 {{ reportData.evaluated }} · 命中 {{ reportData.hits }} · 负例 {{ reportData.negatives }} · 未标注 {{ reportData.unlabeled }}</dd>
            </div>
          </dl>
        </div>
        <div class="table-scroll">
          <table data-testid="eval-report-table" aria-label="Top-K 候选">
            <thead><tr><th scope="col">排名</th><th scope="col">公司</th><th scope="col">国家</th><th scope="col">系统判定</th><th scope="col">分数</th><th scope="col">人工标注</th></tr></thead>
            <tbody>
              <tr v-if="reportData.top.length === 0">
                <td colspan="6" class="muted">本次报告暂无 Top-K 候选。</td>
              </tr>
              <tr v-for="(row, index) in reportData.top" :key="row.canonicalCompanyId" data-testid="eval-report-row"
                :data-company-id="row.canonicalCompanyId" :data-label="row.label ?? 'UNLABELED'">
                <td>{{ index + 1 }}</td>
                <th scope="row">{{ row.name }}<div v-if="row.domain" class="muted">{{ row.domain }}</div></th>
                <td>{{ row.country || '—' }}</td><td><span class="flag">{{ row.verdict }}</span></td>
                <td>{{ row.score.toFixed(3) }}</td>
                <td><span class="flag" :class="{ verified: row.label === 'POSITIVE', blocked: row.label === 'NEGATIVE' }">
                  {{ row.label ? verdictLabels[row.label] : '未标注' }}
                </span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>

    <div v-else class="stack" data-testid="eval-coverage-view">
      <h2>双源覆盖率估计</h2>
      <p class="muted">计算覆盖率会发起 POST 请求，并将结果记入当前工作空间的覆盖历史。打开页面或刷新历史只执行读取。</p>
      <form class="stack" @submit.prevent="submitCoverage">
        <div class="fields">
          <label class="field">来源 A
            <input v-model.trim="coverageForm.sourceA" required maxlength="128" data-testid="eval-cov-source-a" />
          </label>
          <label class="field">来源 B
            <input v-model.trim="coverageForm.sourceB" required maxlength="128" data-testid="eval-cov-source-b" />
          </label>
          <label class="field">地区
            <input v-model.trim="coverageForm.region" required maxlength="80" data-testid="eval-cov-region" />
          </label>
          <label class="field">类别
            <input v-model.trim="coverageForm.category" required maxlength="200" data-testid="eval-cov-category" />
          </label>
        </div>
        <div class="evaluation-actions">
          <button type="submit" class="primary"
            :disabled="loading || !allowed || !coverageForm.sourceA || !coverageForm.sourceB || !coverageForm.region || !coverageForm.category"
            data-testid="eval-cov-submit">计算并记录</button>
        </div>
      </form>

      <div v-if="covResult" class="panel pad stack" data-testid="eval-cov-result">
        <h3>{{ covResult.region }} · {{ covResult.category }} · {{ covResult.sourceA }} / {{ covResult.sourceB }}</h3>
        <dl class="meta metrics">
          <div data-testid="eval-cov-estimate" :data-estimable="String(covResult.estimable)"
            :data-estimate="covResult.estimate === null ? 'null' : String(covResult.estimate)">
            <dt>估计总量</dt>
            <dd>{{ covResult.estimable ? estimate(covResult.estimate) : '不可估计（空源）' }}</dd>
          </div>
          <div data-testid="eval-cov-union" :data-union="String(covResult.observedUnion)">
            <dt>观测计数</dt>
            <dd>A {{ covResult.countA }} · B {{ covResult.countB }} · 重叠 {{ covResult.overlap }} · 并集 {{ covResult.observedUnion }}</dd>
          </div>
          <div data-testid="eval-cov-ci"><dt>95% 置信区间</dt><dd>{{ interval(covResult.ciLow, covResult.ciHigh) }}</dd></div>
          <div data-testid="eval-cov-recall"><dt>估计召回率</dt><dd>{{ covResult.recallEstimate === null ? '—' : percentage(covResult.recallEstimate) }}</dd></div>
        </dl>
        <p v-if="!covResult.estimable || covResult.reason === 'EMPTY_SOURCE' || covResult.warning === 'ZERO_OVERLAP'"
          class="message warning" role="status" data-testid="eval-cov-warning">
          {{ !covResult.estimable || covResult.reason === 'EMPTY_SOURCE' ? '至少一个来源没有候选，当前无法估计覆盖率。' : '两个来源没有重叠候选，估计不确定性较高。' }}
        </p>
      </div>

      <div v-if="setsLoaded && coverageHistory.length" class="stack">
        <h3>覆盖历史</h3>
        <div class="table-scroll">
          <table data-testid="eval-cov-history-table" aria-label="覆盖历史">
            <thead><tr><th scope="col">地区</th><th scope="col">类别</th><th scope="col">来源与计数</th><th scope="col">估计总量</th><th scope="col">95% 置信区间</th><th scope="col">计算时间</th></tr></thead>
            <tbody>
              <tr v-for="row in coverageHistory" :key="row.id" data-testid="eval-cov-history-row">
                <td>{{ row.region }}</td><td>{{ row.category }}</td>
                <td>{{ row.sourceA }} {{ row.countA }} · {{ row.sourceB }} {{ row.countB }} · 重叠 {{ row.overlap }}</td>
                <td>{{ estimate(row.estimate) }}</td><td>{{ interval(row.ciLow, row.ciHigh) }}</td><td>{{ time(row.computedAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.evaluation { overflow-wrap: anywhere; }
.toolbar, .evaluation-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.toolbar { justify-content: space-between; }
.small-button[aria-pressed="true"] { background: var(--wash); border-color: var(--accent); color: var(--accent); }
.message { padding: 10px 14px; border: 1px solid var(--edge); border-radius: 7px; background: var(--wash); color: var(--accent); }
.error { border-color: var(--alert); background: var(--sheet); color: var(--alert); }
.error svg { flex: none; }
.warning { background: var(--canvas); color: var(--warn); }
.fields, .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 14px; }
.wide { grid-column: 1 / -1; }
.field select { width: 100%; min-width: 0; padding: 10px 12px; border: 1px solid var(--edge); border-radius: 7px; background: var(--sheet); color: var(--ink); font: inherit; }
.field textarea { resize: vertical; }
.table-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { padding: 10px 12px; border-bottom: 1px solid var(--edge); text-align: start; vertical-align: top; }
thead { background: var(--canvas); }
td .evaluation-actions button { white-space: nowrap; }
</style>
