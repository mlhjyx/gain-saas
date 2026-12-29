<script setup lang="ts">
import { nextTick, onMounted, ref, shallowReactive, shallowRef, watch } from 'vue';
import { isId, time } from '../../api/desk';
import { canExportOperations, operationsError, useOperationsApi, type ExportKind } from '../../api/operations';
import { sourceFetchStatus, sourceStatuses } from '../../api/resource-sources';

const props = defineProps<{ workspaceId: string }>();
const api = useOperationsApi();

type FetchReport = {
  id: string;
  source_id: string;
  source_key: string;
  source_label: string | null;
  status: string;
  total: number | null;
  added: number | null;
  updated: number | null;
  removed: number | null;
  unchanged: number | null;
  cost_cents: number | null;
  hasError: boolean;
  started_at: string | null;
  finished_at: string | null;
};
type ChangeReport = {
  id: string;
  source_key: string;
  external_id: string;
  entity_name: string | null;
  change_type: string;
  created_at: string;
};
type ReportState<T> = { rows: T[]; loading: boolean; loaded: boolean; error: string; sequence: number };
type Confirmation = {
  kind: ExportKind;
  scope: string;
  filters: string[];
  query: Record<string, string>;
};

const fetchStatuses = ['RUNNING', 'DONE', 'PARTIAL', 'FAILED'];
const exportLabels: Record<ExportKind, string> = {
  sources: '来源清单',
  fetches: '抓取记录',
  entities: '来源实体',
  leads: '企业线索',
};
const leadQueues: Record<string, string> = {
  recommended: '推荐',
  needs_review: '待复核',
  rejected: '未通过',
  suppressed: '已抑制',
  sanctions_hold: '合规暂缓',
};
const changeTypes: Record<string, string> = {
  NEW: '新增',
  CHANGED: '更新',
  REMOVED: '移除',
  WITHDRAWN: '退出',
  REAPPEARED: '重新出现',
};
const rowLimits = [25, 50, 100, 200];
const fetchStatus = ref<(typeof fetchStatuses)[number] | ''>('');
const changeType = ref('');
const fetchLimit = ref('50');
const changeLimit = ref('50');
const sourceStatus = ref<keyof typeof sourceStatuses | ''>('');
const sourceId = ref('');
const entitySearch = ref('');
const leadQueue = ref('');
const pending = shallowRef<Confirmation>();
const downloading = ref(false);
const exportError = ref('');
const exportFeedback = ref('');
const confirmationPanel = ref<HTMLElement>();
let downloadButton: HTMLElement | undefined;
let scopeSequence = 0;

function report<T>() {
  return shallowReactive<ReportState<T>>({ rows: [], loading: false, loaded: false, error: '', sequence: 0 });
}
const fetches = report<FetchReport>();
const changes = report<ChangeReport>();

function fetchStatusLabel(status: string) {
  return status === 'DONE' ? '已完成' : sourceFetchStatus(status);
}

function formatTime(value: string | null) {
  return value ? time(value) : '—';
}

async function loadReport<T>(target: ReportState<T>, suffix: '/fetches' | '/changes', query: Record<string, string>) {
  if (!api.active()) return;
  const sequence = ++target.sequence;
  target.loading = true;
  target.loaded = false;
  target.rows = [];
  target.error = '';
  try {
    const rows = await api.read<T[]>(suffix, query);
    if (!api.active() || sequence !== target.sequence) return;
    target.rows = rows;
    target.loaded = true;
  } catch (reason) {
    if (api.active() && sequence === target.sequence) target.error = operationsError(reason);
  } finally {
    if (sequence === target.sequence) target.loading = false;
  }
}

function loadFetches() {
  const query = { limit: fetchLimit.value, ...(fetchStatus.value && { status: fetchStatus.value }) };
  return loadReport(fetches, '/fetches', query);
}

function loadChanges() {
  const type = changeType.value.trim();
  const query = { limit: changeLimit.value, ...(type && { type }) };
  return loadReport(changes, '/changes', query);
}

function beginDownload(kind: ExportKind, event: MouseEvent) {
  if (!canExportOperations.value || !api.active() || pending.value || downloading.value) return;
  exportError.value = exportFeedback.value = '';
  const confirmation: Confirmation = { kind, scope: '平台数据', filters: [], query: {} };
  if (kind === 'sources') {
    if (sourceStatus.value) confirmation.query.status = sourceStatus.value;
    confirmation.filters.push(`来源状态：${sourceStatus.value ? sourceStatuses[sourceStatus.value] : '全部'}`);
  } else if (kind === 'fetches') {
    if (fetchStatus.value) confirmation.query.status = fetchStatus.value;
    confirmation.filters.push(`抓取状态：${fetchStatus.value ? fetchStatusLabel(fetchStatus.value) : '全部'}`);
  } else if (kind === 'entities') {
    const id = sourceId.value.trim().toLowerCase();
    const search = entitySearch.value.trim();
    // Preserve the two special UUIDs also accepted by the export contract.
    const special = id === '00000000-0000-0000-0000-000000000000' || id === 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    if (id && !special && !isId(id)) {
      exportError.value = '请填写有效的来源编号（UUID），或留空以选择全部来源。';
      return;
    }
    if (id) confirmation.query.sourceId = id;
    if (search) confirmation.query.search = search;
    confirmation.filters.push(`来源编号：${id || '全部来源'}`, `名称或域名：${search || '不限'}`);
  } else {
    if (!props.workspaceId) return;
    confirmation.scope = `企业工作空间 ${props.workspaceId}`;
    confirmation.query.workspaceId = props.workspaceId;
    if (leadQueue.value) confirmation.query.queue = leadQueue.value;
    confirmation.filters.push(`线索队列：${leadQueues[leadQueue.value] ?? '全部'}`);
  }
  downloadButton = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
  pending.value = confirmation;
  void nextTick(() => confirmationPanel.value?.focus());
}

function closeConfirmation() {
  pending.value = undefined;
  const origin = downloadButton;
  downloadButton = undefined;
  void nextTick(() => origin?.focus());
}

function cancelDownload() {
  if (!downloading.value) closeConfirmation();
}

async function confirmDownload() {
  const confirmation = pending.value;
  if (!confirmation || !canExportOperations.value || !api.active() || downloading.value) return;
  if (confirmation.kind === 'leads' && confirmation.query.workspaceId !== props.workspaceId) return;
  const sequence = scopeSequence;
  downloading.value = true;
  try {
    const { filename, atRowLimit } = await api.download(confirmation.kind, confirmation.query);
    if (api.active() && sequence === scopeSequence) {
      exportFeedback.value =
        `已启动下载 ${filename}。` + (atRowLimit ? '已达 5,000 条上限，可能还有更多记录。请缩小范围后再导出。' : '');
    }
  } catch (reason) {
    if (api.active() && sequence === scopeSequence) exportError.value = `下载失败。${operationsError(reason)}`;
  } finally {
    downloading.value = false;
    if (pending.value === confirmation) closeConfirmation();
  }
}

watch(
  () => props.workspaceId,
  () => {
    scopeSequence++;
    leadQueue.value = '';
    exportError.value = exportFeedback.value = '';
    if (pending.value) closeConfirmation();
  },
  { flush: 'sync' },
);
watch(
  canExportOperations,
  (allowed) => {
    if (!allowed && pending.value) closeConfirmation();
  },
  { flush: 'sync' },
);
onMounted(() => {
  void loadFetches();
  void loadChanges();
});
</script>

<template>
  <section class="stack source-reports" data-testid="source-reports">
    <section
      v-if="canExportOperations"
      class="panel pad stack"
      aria-labelledby="source-export-heading"
      :aria-busy="downloading"
      data-testid="source-reports-exports"
    >
      <header>
        <h2 id="source-export-heading">下载报表</h2>
        <p>每次生成一个 CSV 文件，最多包含 5,000 条符合条件的记录。</p>
      </header>
      <p v-if="exportError" role="alert" data-testid="source-reports-export-error">{{ exportError }}</p>
      <p v-if="exportFeedback" class="notice" role="status" data-testid="source-reports-export-result">
        {{ exportFeedback }}
      </p>
      <section
        v-if="pending"
        ref="confirmationPanel"
        class="notice stack confirmation"
        tabindex="-1"
        aria-labelledby="source-export-confirm-heading"
        data-testid="source-reports-export-confirmation"
        @keydown.esc.prevent="cancelDownload"
      >
        <h3 id="source-export-confirm-heading">确认下载{{ exportLabels[pending.kind] }}</h3>
        <p>范围：{{ pending.scope }}</p>
        <ul>
          <li v-for="filter in pending.filters" :key="filter">{{ filter }}</li>
        </ul>
        <p v-if="pending.kind === 'fetches'">文件只标记抓取失败，不包含原始报错。</p>
        <p>导出操作会记入审计。</p>
        <div class="actions">
          <button
            type="button"
            class="small-button"
            :disabled="downloading"
            data-testid="source-reports-export-cancel"
            @click="cancelDownload"
          >
            取消
          </button>
          <button
            type="button"
            class="primary"
            :disabled="downloading"
            data-testid="source-reports-export-confirm"
            @click="confirmDownload"
          >
            {{ downloading ? '正在准备下载…' : '确认下载 CSV' }}
          </button>
        </div>
      </section>
      <div class="export-options">
        <section class="export-option">
          <h3>来源清单</h3>
          <p>平台数据</p>
          <label class="field"
            >来源状态
            <select
              v-model="sourceStatus"
              :disabled="!!pending || downloading"
              data-testid="source-reports-source-status"
            >
              <option value="">全部</option>
              <option v-for="(label, status) in sourceStatuses" :key="status" :value="status">{{ label }}</option>
            </select>
          </label>
          <button
            type="button"
            class="small-button"
            :disabled="!!pending || downloading"
            data-testid="source-reports-export-sources"
            @click="beginDownload('sources', $event)"
          >
            下载来源清单
          </button>
        </section>
        <section class="export-option">
          <h3>抓取记录</h3>
          <p>平台数据</p>
          <p>沿用抓取状态：{{ fetchStatus ? fetchStatusLabel(fetchStatus) : '全部' }}</p>
          <button
            type="button"
            class="small-button"
            :disabled="!!pending || downloading"
            data-testid="source-reports-export-fetches"
            @click="beginDownload('fetches', $event)"
          >
            下载抓取记录
          </button>
        </section>
        <section class="export-option">
          <h3>来源实体</h3>
          <p>平台数据</p>
          <label class="field"
            >来源编号
            <input
              v-model="sourceId"
              :disabled="!!pending || downloading"
              placeholder="留空表示全部来源"
              data-testid="source-reports-source-id"
            />
          </label>
          <label class="field"
            >名称或域名
            <input
              v-model="entitySearch"
              maxlength="200"
              :disabled="!!pending || downloading"
              placeholder="留空表示不限"
              data-testid="source-reports-entity-search"
            />
          </label>
          <button
            type="button"
            class="small-button"
            :disabled="!!pending || downloading"
            data-testid="source-reports-export-entities"
            @click="beginDownload('entities', $event)"
          >
            下载来源实体
          </button>
        </section>
        <section class="export-option">
          <h3>企业线索</h3>
          <p v-if="workspaceId" data-testid="source-reports-export-workspace">
            企业工作空间 <span class="code">{{ workspaceId }}</span>
          </p>
          <p v-else>请先选择企业工作空间。</p>
          <label class="field"
            >线索队列
            <select
              v-model="leadQueue"
              :disabled="!workspaceId || !!pending || downloading"
              data-testid="source-reports-lead-queue"
            >
              <option value="">全部</option>
              <option v-for="(label, queue) in leadQueues" :key="queue" :value="queue">{{ label }}</option>
            </select>
          </label>
          <button
            type="button"
            class="small-button"
            :disabled="!workspaceId || !!pending || downloading"
            data-testid="source-reports-export-leads"
            @click="beginDownload('leads', $event)"
          >
            下载企业线索
          </button>
        </section>
      </div>
    </section>

    <section
      class="panel pad stack"
      aria-labelledby="source-fetch-heading"
      :aria-busy="fetches.loading"
      data-testid="source-reports-fetches"
    >
      <header>
        <h2 id="source-fetch-heading">抓取记录</h2>
        <p>查看平台来源最近的抓取结果。</p>
      </header>
      <div class="actions filters">
        <label class="field"
          >抓取状态
          <select
            v-model="fetchStatus"
            :disabled="pending?.kind === 'fetches'"
            data-testid="source-reports-fetch-status"
            @change="loadFetches"
          >
            <option value="">全部</option>
            <option v-for="status in fetchStatuses" :key="status" :value="status">
              {{ fetchStatusLabel(status) }}（{{ status }}）
            </option>
          </select>
        </label>
        <label class="field"
          >显示条数
          <select v-model="fetchLimit" data-testid="source-reports-fetch-limit" @change="loadFetches">
            <option v-for="limit in rowLimits" :key="limit" :value="String(limit)">{{ limit }}</option>
          </select>
        </label>
        <button
          type="button"
          class="small-button"
          :disabled="fetches.loading"
          data-testid="source-reports-fetch-refresh"
          @click="loadFetches"
        >
          刷新抓取记录
        </button>
      </div>
      <p v-if="fetches.loading" role="status">正在读取抓取记录…</p>
      <p v-else-if="fetches.error" role="alert" data-testid="source-reports-fetch-error">
        读取抓取记录失败。{{ fetches.error }}
      </p>
      <p v-else-if="fetches.loaded && !fetches.rows.length" data-testid="source-reports-fetch-empty">
        当前筛选下没有抓取记录。
      </p>
      <ul v-else-if="fetches.rows.length" class="report-rows" tabindex="0" aria-label="抓取结果">
        <li v-for="row in fetches.rows" :key="row.id" class="report-row" data-testid="source-reports-fetch-row">
          <div class="row-heading">
            <strong>{{ row.source_label || row.source_key }}</strong>
            <span class="flag" :class="{ blocked: row.status === 'FAILED', unknown: row.status === 'PARTIAL' }">{{
              fetchStatusLabel(row.status)
            }}</span>
          </div>
          <dl class="row-fields">
            <div>
              <dt>来源标识</dt>
              <dd>{{ row.source_key }}</dd>
            </div>
            <div>
              <dt>来源编号</dt>
              <dd class="code">{{ row.source_id }}</dd>
            </div>
            <div>
              <dt>抓取总数</dt>
              <dd>{{ row.total ?? '—' }}</dd>
            </div>
            <div>
              <dt>新增／更新／移除</dt>
              <dd>{{ row.added ?? '—' }} / {{ row.updated ?? '—' }} / {{ row.removed ?? '—' }}</dd>
            </div>
            <div>
              <dt>未变化</dt>
              <dd>{{ row.unchanged ?? '—' }}</dd>
            </div>
            <div>
              <dt>成本（分）</dt>
              <dd>{{ row.cost_cents ?? '—' }}</dd>
            </div>
            <div>
              <dt>错误记录</dt>
              <dd>{{ row.hasError ? '有' : '无' }}</dd>
            </div>
            <div>
              <dt>开始时间</dt>
              <dd>{{ formatTime(row.started_at) }}</dd>
            </div>
            <div>
              <dt>结束时间</dt>
              <dd>{{ formatTime(row.finished_at) }}</dd>
            </div>
          </dl>
        </li>
      </ul>
    </section>

    <section
      class="panel pad stack"
      aria-labelledby="source-change-heading"
      :aria-busy="changes.loading"
      data-testid="source-reports-changes"
    >
      <header>
        <h2 id="source-change-heading">来源变更</h2>
        <p>查看平台来源最近的实体变化。</p>
      </header>
      <form class="actions filters" @submit.prevent="loadChanges">
        <label class="field"
          >变更类型
          <input
            v-model="changeType"
            maxlength="64"
            placeholder="例如 NEW 或 CHANGED"
            data-testid="source-reports-change-type"
          />
        </label>
        <label class="field"
          >显示条数
          <select v-model="changeLimit" data-testid="source-reports-change-limit">
            <option v-for="limit in rowLimits" :key="limit" :value="String(limit)">{{ limit }}</option>
          </select>
        </label>
        <button type="submit" class="small-button" data-testid="source-reports-change-refresh">查询变更</button>
      </form>
      <p v-if="changes.loading" role="status">正在读取来源变更…</p>
      <p v-else-if="changes.error" role="alert" data-testid="source-reports-change-error">
        读取来源变更失败。{{ changes.error }}
      </p>
      <p v-else-if="changes.loaded && !changes.rows.length" data-testid="source-reports-change-empty">
        当前筛选下没有来源变更。
      </p>
      <ul v-else-if="changes.rows.length" class="report-rows" tabindex="0" aria-label="来源变更结果">
        <li v-for="row in changes.rows" :key="row.id" class="report-row" data-testid="source-reports-change-row">
          <div class="row-heading">
            <strong>{{ row.entity_name || row.external_id }}</strong>
            <span class="flag">{{ changeTypes[row.change_type] ?? row.change_type }}</span>
          </div>
          <dl class="row-fields">
            <div>
              <dt>来源标识</dt>
              <dd>{{ row.source_key }}</dd>
            </div>
            <div>
              <dt>外部编号</dt>
              <dd class="code">{{ row.external_id }}</dd>
            </div>
            <div>
              <dt>变更时间</dt>
              <dd>{{ formatTime(row.created_at) }}</dd>
            </div>
          </dl>
        </li>
      </ul>
    </section>
  </section>
</template>

<style scoped>
.source-reports {
  overflow-wrap: anywhere;
}
.filters {
  align-items: end;
}
.field select {
  width: 100%;
  min-width: 0;
  padding: 9px 12px;
  border: 1px solid #b4c4ce;
  border-radius: 7px;
  background: var(--sheet);
}
.report-rows {
  max-block-size: 34rem;
  overflow: auto;
  margin: 0;
  padding: 0;
  list-style: none;
}
.report-row {
  display: grid;
  gap: 10px;
  border-top: 1px solid var(--edge);
  padding: 14px 0;
}
.row-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.row-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr));
  gap: 8px 14px;
  margin: 0;
}
.row-fields dt {
  font-size: 13px;
}
.row-fields dd {
  margin: 2px 0 0;
}
.export-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
.export-option {
  display: grid;
  justify-items: start;
  align-content: start;
  gap: 10px;
  min-width: 0;
  padding: 14px;
  border: 1px solid var(--edge);
  border-radius: 8px;
}
.export-option .field {
  width: 100%;
}
.confirmation {
  gap: 8px;
}
.confirmation ul {
  margin: 0;
  padding-inline-start: 20px;
}
[role='alert'] {
  color: var(--alert);
}
@container (max-width: 540px) {
  .export-options {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
