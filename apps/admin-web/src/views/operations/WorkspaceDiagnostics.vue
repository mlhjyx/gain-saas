<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { ApiError, time } from '../../api/desk';
import {
  canManageFollowupClass,
  classificationTarget,
  operationsError,
  useOperationsApi,
  useOperationsRead,
} from '../../api/operations';
const props = defineProps<{ workspaceId: string }>();
type Counter = { code: string; count: number };
type SourceLoss = {
  source: string | null;
  abandoned: Counter[];
  skipped: Counter[];
  empty: Counter[];
  requeued: Counter[];
  recovered: number | null;
  dropped: number | null;
};
type Job = {
  id: string;
  plan_id: string;
  icp_id: string;
  status: string;
  created_at: string;
  completed_at: string | null;
  queryLoss: { abandoned: number | null; sources: SourceLoss[] } | null;
};
type Lead = {
  id: string;
  status: string;
  queue: string | null;
  fit_verdict: string | null;
  total_score: number | null;
  scored_at: string | null;
  created_at: string;
  company_name: string;
  company_domain: string | null;
  company_country: string | null;
};
type Delivery = {
  id: string;
  event_id: string;
  event_type: string;
  occurred_at: string;
  published_at: string | null;
  parked_at: string | null;
};
type Trace = {
  id: string;
  task: string;
  op: string;
  provider: string;
  model: string;
  status: string;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  hasError: boolean;
  created_at: string;
};
type Followup = {
  workspaceId: string;
  dataClass: string;
  version: number;
  basisCode?: string;
  classifiedAt?: string;
};
const groups = { live: '实际业务', test: '测试', demo: '演示', unclassified: '未分类' };
const reasonLabels = {
  verified_business: '已核实为实际业务',
  verified_test: '已核实为测试',
  verified_demo: '已核实为演示',
  insufficient_evidence: '证据不足',
  correction: '纠正原分类',
};
type FollowupClass = keyof typeof groups;
type Reason = keyof typeof reasonLabels;
type ClassificationChange = {
  next: FollowupClass;
  expectedClass: FollowupClass;
  expectedVersion: number;
  reasonCode: Reason;
  target: ReturnType<typeof classificationTarget>;
};
type ClassificationReceipt = {
  workspaceId: string;
  dataClass: FollowupClass;
  version: number;
  auditId: string;
};
const workspaceId = props.workspaceId;
const path = '/workspaces/' + encodeURIComponent(workspaceId);
const classPath = path + '/followup-class';
const {
  data: followup,
  error: classError,
  busy: classBusy,
  load: loadClass,
} = useOperationsRead<Followup>(classPath);
const { data: runs, error: runError, busy: runBusy, load: loadRuns } = useOperationsRead<Job[]>(path + '/runs');
const { data: leads, error: leadError, busy: leadBusy, load: loadLeads } = useOperationsRead<Lead[]>(path + '/leads');
const {
  data: outbox,
  error: boxError,
  busy: boxBusy,
  load: loadBox,
} = useOperationsRead<Delivery[]>(path + '/outbox');
const {
  data: traces,
  error: traceError,
  busy: traceBusy,
  load: loadTraces,
} = useOperationsRead<Trace[]>(path + '/traces');
const status = ref('');
const api = useOperationsApi();
const nextClass = ref<FollowupClass | ''>('');
const reasonCode = ref<Reason | ''>('');
const preview = shallowRef<ClassificationChange>();
const receipt = shallowRef<ClassificationReceipt>();
const actionError = ref('');
const writing = ref(false);
const needsReadback = ref(false);
const confirmationPanel = ref<HTMLElement>();
const previewButton = ref<HTMLButtonElement>();
const currentClass = computed(() => {
  const record = followup.value;
  if (record?.workspaceId === workspaceId && Object.hasOwn(groups, record.dataClass)) {
    return record.dataClass as FollowupClass;
  }
});
const formLocked = computed(() => classBusy.value || writing.value || needsReadback.value || Boolean(preview.value));

watch(canManageFollowupClass, (allowed) => {
  if (allowed) return;
  preview.value = undefined;
  nextClass.value = reasonCode.value = '';
});

function currentWorkspace() {
  return props.workspaceId === workspaceId && api.active();
}

function choose() {
  const record = followup.value;
  const expectedClass = currentClass.value;
  const next = nextClass.value;
  const reason = reasonCode.value;
  if (!currentWorkspace() || !canManageFollowupClass.value || formLocked.value ||
      !record || !expectedClass || !next || !reason) return;
  preview.value = {
    next,
    reasonCode: reason,
    expectedClass,
    expectedVersion: record.version,
    target: classificationTarget(workspaceId, next),
  };
  receipt.value = undefined;
  actionError.value = '';
  void nextTick(() => confirmationPanel.value?.focus());
}

function cancel() {
  preview.value = undefined;
  void nextTick(() => previewButton.value?.focus());
}

async function readClass() {
  if (!currentWorkspace() || classBusy.value) return;
  await loadClass();
  if (!currentWorkspace()) return;
  if (currentClass.value) {
    needsReadback.value = false;
    actionError.value = '';
  } else if (followup.value) {
    actionError.value = '无法核对这家企业的跟进分类，请核对企业编号和当前分类。';
  }
}

async function confirm() {
  const selected = preview.value;
  if (!selected || !currentWorkspace() || !canManageFollowupClass.value ||
      writing.value || classBusy.value || needsReadback.value) return;
  const { next, expectedClass, expectedVersion, reasonCode: reason, target } = selected;
  writing.value = true;
  needsReadback.value = true;
  preview.value = undefined;
  nextClass.value = reasonCode.value = '';
  try {
    const result = await api.manage<ClassificationReceipt>(classPath, {
      class: next,
      expectedClass,
      expectedVersion,
      reasonCode: reason,
      confirmation: { ...target, confirmed: true },
    });
    if (!currentWorkspace()) return;
    if (result.workspaceId !== workspaceId || result.dataClass !== next ||
        result.version !== expectedVersion + 1 || !result.auditId) throw new ApiError(502);
    receipt.value = result;
    await readClass();
  } catch (error) {
    if (currentWorkspace()) {
      actionError.value = operationsError(
        error instanceof ApiError && error.status < 500 ? error : new ApiError(502, false, 'OPERATIONS_UNCONFIRMED'),
      );
    }
  } finally {
    writing.value = false;
  }
}

function trace() {
  void loadTraces({ status: status.value });
}
function readAll() {
  if (writing.value || preview.value) return;
  nextClass.value = reasonCode.value = '';
  void readClass();
  void loadRuns();
  void loadLeads();
  void loadBox();
  trace();
}
function reasons(counts: Counter[]) {
  return counts.map((x) => x.code + ' × ' + x.count).join('、');
}
onMounted(readAll);
</script>

<template>
  <div class="stack" data-testid="operations-diagnostics-view" :data-workspace-id="workspaceId">
    <section class="panel pad stack">
      <div class="inline spread">
        <h2>企业跟进分类</h2>
        <button
          class="small-button"
          type="button"
          @click="readAll"
          :disabled="classBusy || runBusy || leadBusy || boxBusy || traceBusy || writing || Boolean(preview)"
        >
          刷新诊断
        </button>
      </div>
      <p v-if="classBusy" role="status">正在查询…</p>
      <p v-else-if="classError" role="alert">{{ classError }}</p>
      <div v-else-if="followup" data-testid="diagnostics-class">
        <strong>{{ currentClass ? groups[currentClass] : followup.dataClass }}</strong> · 版本 {{ followup.version }}
        <p v-if="followup.classifiedAt">
          分类时间 {{ time(followup.classifiedAt) }} · 依据 {{ followup.basisCode ?? '未知' }}
        </p>
        <p>企业编号 {{ workspaceId }}。分类影响这家企业后续的跟进资格。</p>
      </div>
      <p v-if="writing" role="status">正在更新跟进分类…</p>
      <p v-if="receipt" role="status" data-testid="diagnostics-class-receipt">
        企业 {{ receipt.workspaceId }} 已保存为{{ groups[receipt.dataClass] }} · 版本 {{ receipt.version }} ·
        审计编号 {{ receipt.auditId }}
      </p>
      <p v-if="actionError" role="alert" data-testid="diagnostics-class-action-error">{{ actionError }}</p>
      <div v-if="needsReadback && !writing" class="classification-actions">
        <p>请核对企业 {{ workspaceId }} 的当前分类与版本。</p>
        <button type="button" class="small-button" :disabled="classBusy" data-testid="diagnostics-class-readback" @click="readClass">
          重新读取原分类
        </button>
      </div>
      <form v-if="canManageFollowupClass && currentClass" class="classification-actions" @submit.prevent="choose">
        <label class="field">
          目标分类
          <select v-model="nextClass" required :disabled="formLocked" data-testid="diagnostics-class-next">
            <option value="">请选择分类</option>
            <option v-for="(label, value) in groups" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <label class="field">
          分类原因
          <select v-model="reasonCode" required :disabled="formLocked" data-testid="diagnostics-class-reason">
            <option value="">请选择原因</option>
            <option v-for="(label, value) in reasonLabels" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <button ref="previewButton" type="submit" class="small-button" :disabled="formLocked || !nextClass || !reasonCode" data-testid="diagnostics-class-preview">
          核对并继续
        </button>
      </form>
      <section
        v-if="canManageFollowupClass && preview"
        ref="confirmationPanel"
        tabindex="-1"
        class="panel pad stack classification-confirmation"
        aria-labelledby="diagnostics-class-confirm-title"
        data-testid="diagnostics-class-confirmation" @keydown.esc.prevent="cancel"
      >
        <h3 id="diagnostics-class-confirm-title">确认保存企业跟进分类</h3>
        <p>作用范围 · 仅企业 {{ workspaceId }}</p>
        <p>当前分类 · {{ groups[preview.expectedClass] }} · 版本 {{ preview.expectedVersion }}</p>
        <p>目标分类 · {{ groups[preview.next] }} · 原因 {{ reasonLabels[preview.reasonCode] }}</p>
        <p>{{ preview.target.consequence }}</p>
        <div class="classification-actions">
          <button type="button" class="small-button" data-testid="diagnostics-class-cancel" @click="cancel">取消</button>
          <button type="button" class="primary" data-testid="diagnostics-class-confirm" @click="confirm">确认保存分类</button>
        </div>
      </section>
    </section>
    <section class="panel pad stack">
      <div class="inline spread">
        <h2>模型调用</h2>
        <label class="field"
          >调用状态<select v-model="status" data-testid="diagnostics-trace-status" @change="trace">
            <option value="">全部状态</option>
            <option value="ERROR">失败</option>
            <option value="OK">成功</option>
            <option value="RUNNING">执行中</option>
          </select></label
        >
      </div>
      <p v-if="traceBusy" role="status">正在查询…</p>
      <p v-else-if="traceError" role="alert">{{ traceError }}</p>
      <p v-else-if="!traces?.length" data-testid="diagnostics-no-traces">没有符合条件的调用。</p>
      <p v-else>最近 100 条，原始请求、回复和报错内容已隐藏。</p>
      <article v-for="row of traces" :key="row.id" class="ops-item" data-testid="diagnostics-trace">
        <strong>{{ row.task }} / {{ row.op }} · {{ row.status }} {{ row.hasError ? '· 有错误记录' : '' }}</strong>
        <p>{{ row.provider }} / {{ row.model }} · {{ time(row.created_at) }} · {{ row.id }}</p>
        <p>
          耗时 {{ row.latency_ms ?? '—' }} 毫秒 · 输入 / 输出词元 {{ row.input_tokens ?? '—' }} /
          {{ row.output_tokens ?? '—' }} · 费用（美元） {{ row.cost_usd ?? '—' }}
        </p>
      </article>
    </section>
    <section class="panel pad stack">
      <h2>寻源任务 · 最近 50 条</h2>
      <p v-if="runBusy" role="status">正在查询…</p>
      <p v-else-if="runError" role="alert">{{ runError }}</p>
      <p v-else-if="!runs?.length">暂无任务。</p>
      <article v-for="row of runs" :key="row.id" class="ops-item" data-testid="diagnostics-run">
        <strong>{{ row.status }} · {{ row.id }}</strong>
        <p>创建 {{ time(row.created_at) }} · 完成 {{ row.completed_at ? time(row.completed_at) : '—' }}</p>
        <p>计划 {{ row.plan_id || '—' }} · 目标客户画像 {{ row.icp_id || '—' }}</p>
        <details v-if="row.queryLoss">
          <summary>放弃查询 {{ row.queryLoss.abandoned ?? '未知' }} 次 · 查看来源</summary>
          <div v-for="(item, index) in row.queryLoss.sources" :key="index" class="ops-item">
            <strong>{{ item.source ?? '未标记来源' }}</strong>
            <p v-if="item.abandoned.length">放弃 · {{ reasons(item.abandoned) }}</p>
            <p v-if="item.skipped.length">跳过 · {{ reasons(item.skipped) }}</p>
            <p v-if="item.empty.length">无结果 · {{ reasons(item.empty) }}</p>
            <p v-if="item.requeued.length">重新排队 · {{ reasons(item.requeued) }}</p>
            <p v-if="item.recovered !== null || item.dropped !== null">
              限流后恢复 {{ item.recovered ?? '—' }} · 丢弃 {{ item.dropped ?? '—' }}
            </p>
          </div>
        </details>
      </article>
    </section>
    <section class="panel pad stack">
      <div class="inline spread">
        <h2>线索 · 最近 100 条</h2>
        <RouterLink :to="{ path: '/operations/reports', query: { workspace: workspaceId } }">前往导出</RouterLink>
      </div>
      <p v-if="leadBusy" role="status">正在查询…</p>
      <p v-else-if="leadError" role="alert">{{ leadError }}</p>
      <p v-else-if="!leads?.length">暂无线索。</p>
      <article v-for="row of leads" :key="row.id" class="ops-item" data-testid="diagnostics-lead">
        <strong>{{ row.company_name }} · {{ row.company_country ?? '—' }} · {{ row.company_domain ?? '—' }}</strong>
        <p>
          {{ row.status }} · 队列 {{ row.queue ?? '—' }} · 匹配判定 {{ row.fit_verdict ?? '—' }} · 评分
          {{ row.total_score ?? '—' }}
        </p>
        <p>{{ time(row.created_at) }} · {{ row.id }}</p>
      </article>
    </section>
    <section class="panel pad stack">
      <h2>事件投递 · 最近 100 条</h2>
      <p v-if="boxBusy" role="status">正在查询…</p>
      <p v-else-if="boxError" role="alert">{{ boxError }}</p>
      <p v-else-if="!outbox?.length">暂无事件。</p>
      <article v-for="row of outbox" :key="row.id" class="ops-item" data-testid="diagnostics-delivery">
        <strong>{{ row.event_type }} · {{ row.event_id }}</strong>
        <p>
          发生 {{ time(row.occurred_at) }} · 发布 {{ row.published_at ? time(row.published_at) : '—' }} · 暂存
          {{ row.parked_at ? time(row.parked_at) : '—' }}
        </p>
      </article>
    </section>
  </div>
</template>
<style scoped>
select {
  padding: 8px;
  border-radius: 6px;
  border: 1px solid #b4c4ce;
  background: var(--sheet);
}
.classification-actions {
  display: flex;
  align-items: end;
  flex-wrap: wrap;
  gap: 8px;
}
.classification-confirmation {
  min-width: 0;
  overflow-wrap: anywhere;
}
.classification-confirmation h3 {
  margin: 0;
}
</style>
