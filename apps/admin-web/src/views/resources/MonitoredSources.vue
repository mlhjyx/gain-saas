<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import { ApiError, time } from '../../api/desk';
import { canManageResources, resourceError, sourceDeleteConsequence, withResourceRequestId } from '../../api/resources';
import {
  sourceFetchStatus, sourceRetired, sourceStatuses, sourceWriteError, useSourceApi, writeOutcomeUnknown,
  type MonitoredSource, type SourceCadence, type SourceCreate, type SourceDetail, type SourcePatch, type SourceStatus,
} from '../../api/resource-sources';

type Filter = MonitoredSource['status'] | '';
type DetailSource = SourceDetail['source'];
type Confirmation = { source: DetailSource; status: SourceStatus | 'delete' };
type Form = {
  providerKey: string;
  sourceKey: string;
  label: string;
  region: string;
  seriesKey: string;
  sectorTags: string;
  cadenceKind: '' | SourceCadence['kind'];
  cadenceMinutes: number | '';
  nextFetchAt: string;
  configText: string;
};
type Editor = { source?: DetailSource; original: Form; configEditable: boolean };

const props = defineProps<{ emergency?: boolean }>();
const emit = defineEmits<{ 'writing-change': [writing: boolean] }>();
const pageLimit = 100;
const api = useSourceApi();
const rows = shallowRef<MonitoredSource[]>([]);
const detail = shallowRef<SourceDetail>();
const selectedId = ref('');
const historyBlocked = reactive(new Set<string>());
const statusFilter = ref<Filter>('');
const searchFilter = ref('');
let appliedFilters: { status: Filter; search: string } = { status: '', search: '' };
let detailSequence = 0;

const listLoading = ref(false);
const listLoaded = ref(false);
const detailLoading = ref(false);
const writing = ref(false);
watch(writing, value => emit('writing-change', value), { flush: 'sync' });
const needsRefresh = ref(false);
const listError = ref('');
const detailError = ref('');
const writeError = ref('');
const feedback = ref('');
const editor = shallowRef<Editor>();
const confirmation = shallowRef<Confirmation>();
const form = ref<Form>(sourceForm());
const detailPanel = ref<HTMLElement>();
const editorPanel = ref<HTMLElement>();
const confirmPanel = ref<HTMLElement>();

const source = computed(() => detail.value?.source);
const actionOpen = computed(() => Boolean(editor.value || confirmation.value));
const actionsLocked = computed(() => listLoading.value || writing.value || actionOpen.value);
const canWrite = computed(() => canManageResources.value && !needsRefresh.value && !listLoading.value && !writing.value);
const hasHistory = computed(() => {
  const current = source.value;
  return current && (Number(current.fetch_count) > 0 || Number(current.entity_count) > 0 ||
    historyBlocked.has(current.id));
});

watch(canManageResources, canManage => {
  if (!canManage) {
    editor.value = undefined;
    confirmation.value = undefined;
    form.value = sourceForm();
  }
});

function sourceForm(current?: DetailSource): Form {
  return {
    providerKey: current?.provider_key ?? '',
    sourceKey: current?.source_key ?? '',
    label: current?.label ?? '',
    region: current?.region ?? '',
    seriesKey: current?.series_key ?? '',
    sectorTags: current?.sector_tags?.join(', ') ?? '',
    cadenceKind: current?.cadence?.kind ?? '',
    cadenceMinutes: current?.cadence?.kind === 'fixed' ? current.cadence.everyMs / 60_000 : '',
    nextFetchAt: '',
    configText: current ? JSON.stringify(current.config ?? {}, null, 2) : '{}',
  };
}

function formatTime(value?: string | null) {
  return value ? time(value) : '—';
}

function clearDetail() {
  detailSequence++;
  detail.value = undefined;
  selectedId.value = '';
  detailError.value = '';
  detailLoading.value = false;
}

async function loadDetail(id: string, focus = false) {
  const sequence = ++detailSequence;
  selectedId.value = id;
  detail.value = undefined;
  detailError.value = '';
  detailLoading.value = true;
  try {
    const result = await api.detail(id);
    if (!api.active() || sequence !== detailSequence) return;
    if (result.source.id !== id) {
      detailError.value = '读取到的监控源与选定记录不一致，请重新读取。';
      return;
    }
    detail.value = result;
  } catch (reason) {
    if (api.active() && sequence === detailSequence) detailError.value = '读取详情失败。' + resourceError(reason);
  } finally {
    if (sequence === detailSequence) detailLoading.value = false;
  }
  if (focus && api.active() && sequence === detailSequence) {
    await nextTick();
    detailPanel.value?.focus();
  }
}

async function loadList() {
  listLoading.value = true;
  listError.value = '';
  try {
    const result = await api.sources(appliedFilters.status, appliedFilters.search, pageLimit);
    if (!api.active()) return false;
    rows.value = result;
    listLoaded.value = true;
    return true;
  } catch (reason) {
    if (api.active()) {
      rows.value = [];
      listLoaded.value = false;
      listError.value = '读取监控源列表失败。' + resourceError(reason);
    }
    return false;
  } finally {
    listLoading.value = false;
  }
}

async function refresh() {
  if (!api.active() || actionsLocked.value) return;
  const id = selectedId.value;
  const [listOk] = await Promise.all([loadList(), id ? loadDetail(id) : undefined]);
  if (api.active() && listOk) needsRefresh.value = false;
}

function applyFilters() {
  if (!api.active() || actionsLocked.value) return;
  appliedFilters = { status: statusFilter.value, search: searchFilter.value.trim() };
  clearDetail();
  void refresh();
}

function selectSource(id: string) {
  if (!api.active() || actionsLocked.value) return;
  writeError.value = feedback.value = '';
  void loadDetail(id, true);
}

function openEditor(current?: DetailSource) {
  if (props.emergency || !api.active() || !canWrite.value || actionOpen.value || detailLoading.value) return;
  if (current && current !== source.value) return;
  const configEditable = !current || (!current.configHidden && current.config != null);
  const original = sourceForm(current);
  if (!configEditable) original.configText = '';
  form.value = { ...original };
  editor.value = { source: current, original, configEditable };
  writeError.value = feedback.value = '';
  void nextTick(() => editorPanel.value?.focus());
}

function closeEditor() {
  editor.value = undefined;
  form.value = sourceForm();
  writeError.value = '';
}

function parseConfig(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A blank or malformed editor cannot replace a saved configuration.
  }
  throw new Error('配置须填写合法的 JSON 对象，例如 {}。');
}

function parseCadence(draft: Form): SourceCadence | null {
  if (draft.cadenceKind === '') return null;
  if (draft.cadenceKind === 'adaptive') return { kind: 'adaptive' };
  const everyMs = Math.round(Number(draft.cadenceMinutes) * 60_000);
  if (!Number.isSafeInteger(everyMs) || everyMs < 1) throw new Error('固定间隔须大于 0 分钟。');
  return { kind: 'fixed', everyMs };
}

function parseTags(text: string) {
  const tags = text.split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
  if (tags.length > 20 || tags.some(tag => tag.length > 80)) {
    throw new Error('最多输入 20 个行业标签，每个标签最多 80 个字符。');
  }
  return tags;
}

function createBody(draft: Form): SourceCreate {
  const providerKey = draft.providerKey.trim();
  const sourceKey = draft.sourceKey.trim();
  const label = draft.label.trim();
  if (providerKey.toLowerCase() === 'web_watch') throw new Error('官网监测已退役，不能新建。');
  if (!providerKey || !label || !/^[a-z0-9][a-z0-9_.:-]*$/i.test(sourceKey)) {
    throw new Error('请输入数据源标识、有效的监控源标识和名称。');
  }
  const nextFetchAt = draft.nextFetchAt ? new Date(draft.nextFetchAt) : undefined;
  if (nextFetchAt && Number.isNaN(nextFetchAt.valueOf())) throw new Error('请填写有效的计划首次抓取时间。');
  return {
    providerKey,
    sourceKey,
    label,
    config: parseConfig(draft.configText),
    region: draft.region.trim() || undefined,
    seriesKey: draft.seriesKey.trim() || undefined,
    sectorTags: parseTags(draft.sectorTags),
    cadence: parseCadence(draft) ?? undefined,
    nextFetchAt: nextFetchAt?.toISOString(),
  };
}

function patchBody(draft: Form, current: Editor): SourcePatch {
  const previous = current.original;
  const patch: SourcePatch = {};
  const label = draft.label.trim();
  if (!label) throw new Error('请输入监控源名称。');
  if (label !== previous.label.trim()) patch.label = label;
  if (draft.region.trim() !== previous.region.trim()) patch.region = draft.region.trim() || null;
  if (draft.seriesKey.trim() !== previous.seriesKey.trim()) patch.seriesKey = draft.seriesKey.trim() || null;
  if (draft.sectorTags !== previous.sectorTags) patch.sectorTags = parseTags(draft.sectorTags);
  if (draft.cadenceKind !== previous.cadenceKind ||
      (draft.cadenceKind === 'fixed' && draft.cadenceMinutes !== previous.cadenceMinutes)) {
    patch.cadence = parseCadence(draft);
  }
  if (current.configEditable && draft.configText !== previous.configText) {
    patch.config = parseConfig(draft.configText);
  }
  return patch;
}

async function write(operation: () => Promise<{ id?: string; message: string }>) {
  if (!api.active() || !canWrite.value) return;
  writing.value = true;
  writeError.value = feedback.value = '';
  try {
    const result = await operation();
    if (!api.active()) return;
    closeEditor();
    confirmation.value = undefined;
    feedback.value = result.message;
    needsRefresh.value = true;
    if (!result.id) clearDetail();
    const [listOk] = await Promise.all([loadList(), result.id ? loadDetail(result.id) : undefined]);
    if (api.active() && listOk) needsRefresh.value = false;
  } catch (reason) {
    if (!api.active()) return;
    if (writeOutcomeUnknown(reason)) {
      closeEditor();
      confirmation.value = undefined;
      needsRefresh.value = true;
      writeError.value = withResourceRequestId(
        '操作结果待核对，请重新读取列表或按监控源标识搜索，再决定是否继续。' + resourceError(reason),
        reason,
      );
    } else {
      writeError.value = sourceWriteError(reason);
    }
  } finally {
    writing.value = false;
  }
}

function save() {
  const current = editor.value;
  if (!current || !canWrite.value || (current.source && current.source !== source.value)) return;
  try {
    if (current.source) {
      const target = current.source;
      const patch = patchBody(form.value, current);
      if (!Object.keys(patch).length) {
        writeError.value = '没有需要保存的修改。';
        return;
      }
      void write(async () => {
        await api.update(target.id, patch);
        return { id: target.id, message: '已保存监控源 ' + target.source_key + '。' };
      });
    } else {
      const body = createBody(form.value);
      void write(async () => {
        const result = await api.create(body);
        return { id: result.source.id, message: '已新建监控源 ' + body.sourceKey + '，登记状态为启用。' };
      });
    }
  } catch (reason) {
    writeError.value = reason instanceof Error ? reason.message : '请核对输入内容。';
  }
}

function statusLabel(status: Confirmation['status']) {
  if (status === 'delete') return '删除';
  if (props.emergency && status === 'ACTIVE') return '恢复';
  return sourceStatuses[status];
}

function ask(current: DetailSource, status: Confirmation['status']) {
  if (props.emergency && !(current.status === 'ACTIVE' && status === 'PAUSED') &&
      !(current.status === 'PAUSED' && status === 'ACTIVE')) return;
  if (!api.active() || !canWrite.value || actionOpen.value || current !== source.value) return;
  if (status === 'delete' ? hasHistory.value || !current.updated_at : sourceRetired(current) || current.status === status) return;
  confirmation.value = { source: current, status };
  writeError.value = feedback.value = '';
  void nextTick(() => confirmPanel.value?.focus());
}

function confirm() {
  const pending = confirmation.value;
  if (!pending || !canWrite.value || pending.source !== source.value) return;
  const { source: target, status } = pending;
  if (status === 'delete') {
    if (hasHistory.value || !target.updated_at) return;
    void write(async () => {
      try {
        await api.remove(target);
        return { message: '已删除监控源 ' + target.source_key + '。' };
      } catch (reason) {
        if (api.active() && reason instanceof ApiError && (reason.status === 409 || reason.status === 404)) {
          confirmation.value = undefined;
          if (reason.code === 'HAS_DATA') historyBlocked.add(target.id);
          // Reconfirm only against a freshly read version.
          await loadDetail(target.id);
        }
        throw reason;
      }
    });
  } else if (!sourceRetired(target) && target.status !== status) {
    void write(async () => {
      await api.setSourceStatus(target.id, status);
      return { id: target.id, message: '监控源 ' + target.source_key + ' 已' + statusLabel(status) + '。' };
    });
  }
}

onMounted(refresh);
</script>

<template>
  <section class="stack source-panel" data-testid="monitored-sources">
    <header class="panel pad stack">
      <div class="source-toolbar">
        <h2>平台监控源</h2>
        <button
          v-if="!emergency && canManageResources" type="button" class="primary" data-testid="source-create"
          :disabled="actionsLocked || detailLoading || !canWrite" @click="openEditor()"
        >新建监控源</button>
      </div>
      <p v-if="emergency">暂停后，所有企业的后续采集会跳过该监控源，已启动的抓取可能继续。恢复后，采集按原计划运行，历史记录保留。</p>
      <p v-else>这里管理全平台共用的采集来源。单家企业的任务复核请到对应企业页面。</p>
      <p v-if="!canManageResources" class="muted">当前岗位可查看监控源{{ emergency ? '' : '和抓取历史' }}。只有平台超管可以修改。</p>
      <form class="source-filters" @submit.prevent="applyFilters">
        <label class="field">
          搜索监控源
          <input v-model="searchFilter" type="search" placeholder="名称或监控源标识" :disabled="actionsLocked" data-testid="source-search" />
        </label>
        <label class="field">
          状态
          <select v-model="statusFilter" :disabled="actionsLocked" data-testid="source-filter-status">
            <option value="">全部状态</option>
            <option v-for="(label, value) in sourceStatuses" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <button class="small-button" type="submit" :disabled="actionsLocked" data-testid="source-filter">筛选</button>
        <button class="small-button" type="button" :disabled="actionsLocked" data-testid="source-refresh" @click="refresh">重新读取</button>
      </form>
    </header>

    <p v-if="feedback" role="status" data-testid="source-status-feedback">{{ feedback }}</p>
    <p v-if="writeError && !editor" class="source-error" role="alert">{{ writeError }}</p>

    <div class="source-layout">
      <section class="panel pad stack" aria-label="监控源列表" :aria-busy="listLoading" data-testid="source-list">
        <h3>监控源列表</h3>
        <p v-if="listError" class="source-error" role="alert">{{ listError }}</p>
        <p v-else-if="listLoading" role="status">正在读取监控源…</p>
        <p v-else-if="listLoaded && !rows.length">没有符合条件的监控源。</p>
        <p v-if="rows.length === pageLimit" class="muted">最多显示 {{ pageLimit }} 条，可按标识或状态缩小范围。</p>
        <ul v-if="rows.length" class="source-rows">
          <li v-for="row in rows" :key="row.id">
            <button
              type="button" class="source-row" :aria-current="selectedId === row.id ? 'true' : undefined"
              data-testid="source-row" :data-source-id="row.id" :data-source-key="row.source_key"
              :disabled="actionsLocked" @click="selectSource(row.id)"
            >
              <strong>{{ row.label }}</strong>
              <span class="muted">{{ row.source_key }} · {{ row.provider_key }}</span>
              <span class="source-row-meta">
                <span class="flag" :class="{ verified: row.status === 'ACTIVE' && !sourceRetired(row) }">
                  {{ sourceRetired(row) ? sourceStatuses.RETIRED : sourceStatuses[row.status] ?? row.status }}
                </span>
                <span class="muted">抓取 {{ row.fetch_count }} 次 · 实体 {{ row.entity_count }} 条</span>
              </span>
              <span v-if="row.last_fetch_at" class="muted">
                最近抓取 {{ formatTime(row.last_fetch_at) }} · {{ sourceFetchStatus(row.last_fetch_status) }}
              </span>
            </button>
          </li>
        </ul>
      </section>

      <div class="stack">
        <section
          v-if="!emergency && editor && canManageResources" ref="editorPanel" tabindex="-1" class="panel pad stack"
          aria-labelledby="source-editor-title" data-testid="source-editor"
        >
          <h3 id="source-editor-title">{{ editor.source ? '编辑监控源' : '新建监控源' }}</h3>
          <p v-if="!editor.source" class="muted">新建后登记为启用，会进入平台原有的采集流程。</p>
          <form class="stack" @submit.prevent="save">
            <fieldset class="stack" :disabled="writing || !canWrite">
              <div class="source-fields">
                <label class="field">数据源标识
                  <input v-model="form.providerKey" maxlength="100" required :readonly="Boolean(editor.source)" data-testid="source-provider-key" />
                </label>
                <label class="field">监控源标识
                  <input v-model="form.sourceKey" maxlength="200" required :readonly="Boolean(editor.source)" data-testid="source-key" />
                </label>
                <label class="field">名称
                  <input v-model="form.label" maxlength="300" required data-testid="source-label" />
                </label>
                <label class="field">地区
                  <input v-model="form.region" maxlength="120" />
                </label>
                <label class="field">系列
                  <input v-model="form.seriesKey" maxlength="160" />
                </label>
                <label class="field">行业标签（用逗号分隔）
                  <input v-model="form.sectorTags" />
                </label>
                <label class="field">采集间隔类型
                  <select v-model="form.cadenceKind">
                    <option value="">未设置</option>
                    <option value="fixed">固定间隔</option>
                    <option value="adaptive">自适应</option>
                  </select>
                </label>
                <label v-if="form.cadenceKind === 'fixed'" class="field">固定间隔（分钟）
                  <input v-model="form.cadenceMinutes" type="number" min="0" step="any" required />
                </label>
                <label v-if="!editor.source" class="field">计划首次抓取时间（本机时区）
                  <input v-model="form.nextFetchAt" type="datetime-local" />
                </label>
              </div>
              <label v-if="editor.configEditable" class="field">监控源配置（JSON 对象）
                <textarea v-model="form.configText" rows="6" spellcheck="false" required data-testid="source-config" />
              </label>
              <p v-else class="muted" data-testid="source-config-hidden">此配置含隐藏内容，保存其他字段时会保留整段原配置。</p>
            </fieldset>
            <p v-if="writeError" role="alert" class="source-error">{{ writeError }}</p>
            <div class="source-actions">
              <button type="button" class="small-button" :disabled="writing" data-testid="source-edit-cancel" @click="closeEditor">取消</button>
              <button type="submit" class="primary" :disabled="!canWrite" data-testid="source-save">{{ writing ? '保存中…' : '保存' }}</button>
            </div>
          </form>
        </section>

        <section
          v-if="selectedId && !editor" ref="detailPanel" tabindex="-1" class="panel pad stack"
          aria-label="监控源详情" :aria-busy="detailLoading || writing" data-testid="source-detail"
        >
          <p v-if="detailLoading" role="status">正在读取详情…</p>
          <p v-if="detailError" role="alert" class="source-error">{{ detailError }}</p>
          <template v-if="source && detail">
            <div class="source-toolbar">
              <h3>{{ source.label }}</h3>
              <span class="flag">{{ sourceRetired(source) ? sourceStatuses.RETIRED : sourceStatuses[source.status] ?? source.status }}</span>
            </div>
            <dl class="meta">
              <div><dt>监控源标识</dt><dd>{{ source.source_key }}</dd></div>
              <div><dt>数据源标识</dt><dd>{{ source.provider_key }}</dd></div>
              <div v-if="!emergency"><dt>地区</dt><dd>{{ source.region || '—' }}</dd></div>
              <div v-if="!emergency"><dt>系列</dt><dd>{{ source.series_key || '—' }}</dd></div>
              <div v-if="!emergency"><dt>行业标签</dt><dd>{{ source.sector_tags?.join('、') || '—' }}</dd></div>
              <div v-if="!emergency"><dt>采集间隔</dt><dd>{{ source.cadence?.kind === 'fixed' ? source.cadence.everyMs / 60_000 + ' 分钟' : source.cadence?.kind === 'adaptive' ? '自适应' : '未设置' }}</dd></div>
              <div v-if="!emergency"><dt>上次抓取</dt><dd>{{ formatTime(source.last_fetch_at) }}</dd></div>
              <div><dt>下次计划时间</dt><dd>{{ formatTime(source.next_fetch_at) }}</dd></div>
              <div v-if="!emergency"><dt>所有抓取 / 失败</dt><dd>{{ source.fetch_count }} / {{ source.failed_fetch_count }}</dd></div>
              <div v-if="!emergency"><dt>实体记录</dt><dd>{{ source.entity_count }}</dd></div>
            </dl>
            <details v-if="!emergency && source.config != null">
              <summary>{{ source.configHidden ? '查看可见配置' : '查看监控源配置' }}</summary>
              <pre class="code">{{ JSON.stringify(source.config, null, 2) }}</pre>
            </details>
            <p v-if="sourceRetired(source)" class="muted">{{ emergency ? '该来源已退役。' : '该来源已退役，历史仍可查看。' }}</p>
            <p v-else-if="emergency && source.status === 'ARCHIVED'" class="muted">该来源已归档，可在监控源运维页办理启用。</p>
            <div v-if="canManageResources" class="source-actions">
              <button v-if="!emergency" type="button" class="small-button" :disabled="!canWrite || actionOpen" data-testid="source-edit" @click="openEditor(source)">编辑</button>
              <template v-if="!sourceRetired(source)">
                <button v-if="emergency ? source.status === 'PAUSED' : source.status !== 'ACTIVE'" type="button" class="small-button" :disabled="!canWrite || actionOpen" data-testid="source-activate" @click="ask(source, 'ACTIVE')">{{ statusLabel('ACTIVE') }}</button>
                <button v-if="source.status === 'ACTIVE'" type="button" class="small-button" :disabled="!canWrite || actionOpen" data-testid="source-pause" @click="ask(source, 'PAUSED')">暂停</button>
                <button v-if="!emergency && source.status !== 'ARCHIVED'" type="button" class="small-button" :disabled="!canWrite || actionOpen" data-testid="source-archive" @click="ask(source, 'ARCHIVED')">归档</button>
              </template>
              <button v-if="!emergency && !hasHistory && source.updated_at" type="button" class="small-button source-error" :disabled="!canWrite || actionOpen" data-testid="source-delete" @click="ask(source, 'delete')">删除</button>
              <span v-else-if="!emergency && hasHistory" class="muted" data-testid="source-delete-blocked">已有历史记录，不能删除。<template v-if="!sourceRetired(source) && source.status !== 'ARCHIVED'">可改为归档。</template></span>
            </div>

            <section
              v-if="confirmation && canManageResources" ref="confirmPanel" tabindex="-1" class="source-confirm stack"
              aria-labelledby="source-confirm-title" data-testid="source-confirmation"
            >
              <h4 id="source-confirm-title">确认{{ statusLabel(confirmation.status) }}监控源</h4>
              <p v-if="confirmation.status === 'delete'">{{ sourceDeleteConsequence(confirmation.source.source_key) }}</p>
              <p v-else>
                将在全平台{{ statusLabel(confirmation.status) }}监控源 <strong>{{ confirmation.source.source_key }}</strong>。
                <template v-if="confirmation.status !== 'ACTIVE'">后续采集会跳过此来源，已启动的抓取可能继续运行，历史记录会保留。</template>
                <template v-else-if="emergency">后续采集可按原计划使用此来源，历史记录会保留。</template>
              </p>
              <div class="source-actions">
                <button type="button" class="small-button" :disabled="writing" data-testid="source-action-cancel" @click="confirmation = undefined">取消</button>
                <button type="button" class="primary" :disabled="!canWrite" data-testid="source-action-confirm" @click="confirm">
                  {{ writing ? '提交中…' : '确认' + statusLabel(confirmation.status) }}
                </button>
              </div>
            </section>

            <section v-if="!emergency" class="stack" aria-label="抓取历史" data-testid="source-history">
              <h4>最近 10 次抓取</h4>
              <p v-if="!detail.recentFetches.length" class="muted">暂无抓取历史。</p>
              <article v-for="fetch in detail.recentFetches" :key="fetch.id" class="source-history-row">
                <strong>{{ sourceFetchStatus(fetch.status) }}</strong>
                <p>开始 {{ formatTime(fetch.started_at) }} · 结束 {{ formatTime(fetch.finished_at) }}</p>
                <p>总计 {{ fetch.total ?? '—' }} · 新增 {{ fetch.added ?? '—' }} · 更新 {{ fetch.updated ?? '—' }} · 移除 {{ fetch.removed ?? '—' }} · 无变化 {{ fetch.unchanged ?? '—' }}</p>
                <p v-if="fetch.parser_version || fetch.cost_cents != null" class="muted">
                  解析版本 {{ fetch.parser_version ?? '—' }} · 成本 {{ fetch.cost_cents == null ? '—' : fetch.cost_cents + ' 分' }}
                </p>
                <p v-if="fetch.error" class="source-error">{{ fetch.error }}</p>
              </article>
            </section>
          </template>
        </section>
      </div>
    </div>
  </section>
</template>

<style scoped>
.source-panel { overflow-wrap: anywhere; }
.source-toolbar, .source-actions, .source-filters, .source-row-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.source-toolbar { justify-content: space-between; }
.source-filters { align-items: end; }
.source-filters .field:first-child { flex: 1 1 12rem; }
.source-filters .field { max-width: 100%; }
.field select { width: 100%; border: 1px solid #b4c4ce; border-radius: 7px; padding: 10px 12px; font: inherit; color: var(--ink); background: var(--sheet); }
.source-layout { display: grid; grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.4fr); align-items: start; gap: 18px; }
.source-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.source-rows { margin: 0; padding: 0; list-style: none; }
.source-row { display: grid; gap: 5px; width: 100%; border-top: 1px solid var(--edge); padding: 12px 6px; text-align: start; }
.source-row:hover:not(:disabled), .source-row[aria-current="true"] { background: var(--wash); }
.source-confirm { border: 1px solid var(--edge); border-radius: 7px; padding: 14px; background: var(--canvas); }
.source-history-row { border-top: 1px solid var(--edge); padding-top: 10px; }
.source-history-row p { margin-top: 4px; }
fieldset { padding: 0; margin: 0; border: 0; min-inline-size: 0; }
summary { cursor: pointer; }
pre { white-space: pre-wrap; }
textarea { resize: vertical; }
.muted { color: var(--muted); }
.source-error { color: var(--alert); }
@container (max-width: 760px) {
  .source-layout { grid-template-columns: minmax(0, 1fr); }
  .source-layout > .stack { grid-row: 1; }
}
@media (max-width: 480px) {
  .source-fields { grid-template-columns: minmax(0, 1fr); }
}
</style>
