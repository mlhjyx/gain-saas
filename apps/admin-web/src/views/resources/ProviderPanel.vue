<script setup lang="ts">
import { nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { providerConsequence } from '../../api/resource-sources';
import { canManageResources, resourceError, withResourceRequestId } from '../../api/resources';
import {
  providerRetired, providerStatuses, useSourceApi, writeOutcomeUnknown,
  type ProviderStatus, type ResourceProvider,
} from '../../api/resource-sources';

const props = defineProps<{ emergency?: boolean }>();
const emit = defineEmits<{ 'writing-change': [writing: boolean] }>();
const api = useSourceApi();
const rows = shallowRef<ResourceProvider[]>([]);
const choice = shallowRef<{ provider: ResourceProvider; status: ProviderStatus }>();
const loading = ref(false);
const writing = ref(false);
const needsRefresh = ref(false);
const loaded = ref(false);
const error = ref('');
const feedback = ref('');
const confirmationPanel = ref<HTMLElement>();
let statusButton: HTMLButtonElement | undefined;

watch(writing, value => emit('writing-change', value), { flush: 'sync' });
const enableLabel = () => props.emergency ? '恢复' : '启用';

watch(canManageResources, canManage => {
  if (!canManage) choice.value = undefined;
});

async function load() {
  if (!api.active() || loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api.providers();
    if (!api.active()) return;
    rows.value = result;
    loaded.value = true;
    needsRefresh.value = false;
  } catch (reason) {
    if (api.active()) {
      if (props.emergency) needsRefresh.value = true;
      error.value = '读取数据源失败。' + resourceError(reason);
    }
  } finally {
    loading.value = false;
  }
}

function choose(provider: ResourceProvider, event: MouseEvent) {
  if (!api.active() || !canManageResources.value || providerRetired(provider) ||
      !loaded.value || needsRefresh.value || loading.value || writing.value || choice.value) return;
  if (provider.status !== 'ENABLED' && provider.status !== 'DISABLED') return;
  statusButton = event.currentTarget as HTMLButtonElement;
  choice.value = { provider, status: provider.status === 'ENABLED' ? 'DISABLED' : 'ENABLED' };
  feedback.value = error.value = '';
  void nextTick(() => confirmationPanel.value?.focus());
}

function cancel() {
  choice.value = undefined;
  void nextTick(() => statusButton?.focus());
}

async function confirm() {
  const selected = choice.value;
  if (!selected || !api.active() || !canManageResources.value || writing.value ||
      loading.value || needsRefresh.value || providerRetired(selected.provider)) return;
  writing.value = true;
  choice.value = undefined;
  try {
    await api.setProviderStatus(selected.provider.key, selected.status);
    if (!api.active()) return;
    feedback.value = props.emergency
      ? '数据源“' + selected.provider.key + '”已' + (selected.status === 'ENABLED' ? '恢复' : '停用') + '。'
      : '已更新 ' + selected.provider.key + ' 的平台开关。';
    needsRefresh.value = true;
    await load();
  } catch (reason) {
    if (!api.active()) return;
    needsRefresh.value = true;
    error.value = writeOutcomeUnknown(reason)
      ? withResourceRequestId('状态更新结果待核对，请先重新读取列表。' + resourceError(reason), reason)
      : '状态更新失败，请先重新读取列表。' + resourceError(reason);
  } finally {
    writing.value = false;
  }
}

onMounted(load);
</script>

<template>
  <section class="stack provider-panel" data-testid="provider-panel">
    <header class="panel pad stack">
      <div class="provider-toolbar">
        <h2>平台数据源</h2>
        <button
          type="button" class="small-button" data-testid="provider-refresh"
          :disabled="loading || writing || Boolean(choice)" @click="load"
        >{{ loading ? '读取中…' : '重新读取' }}</button>
      </div>
      <p v-if="emergency">停用后，所有企业依赖该数据源的后续调用会受限。恢复后，后续调用可再次使用该源。开关只作用于选中的数据源。</p>
      <p v-else>这里的开关影响全平台使用该数据源的业务。服务商健康和单家企业的诊断记录可在各自页面查看。</p>
      <p v-if="!canManageResources" class="muted">当前岗位可查看状态。只有平台超管可以修改。</p>
    </header>

    <p v-if="feedback" role="status" data-testid="provider-status-feedback">{{ feedback }}</p>
    <p v-if="error" class="provider-error" role="alert">{{ error }}</p>

    <section
      v-if="choice && canManageResources" ref="confirmationPanel" tabindex="-1" class="panel pad stack"
      aria-labelledby="provider-confirm-title" data-testid="provider-confirmation"
    >
      <h3 id="provider-confirm-title">确认{{ choice.status === 'ENABLED' ? enableLabel() : '停用' }}数据源</h3>
      <p v-if="emergency">{{ choice.status === 'ENABLED' ? '恢复' : '停用' }}全平台数据源“{{ choice.provider.key }}”，影响后续使用该数据源的所有企业。</p>
      <p v-else>{{ providerConsequence(choice.provider.key, choice.status) }}</p>
      <div class="provider-actions">
        <button type="button" class="small-button" data-testid="provider-cancel" @click="cancel">取消</button>
        <button type="button" class="primary" data-testid="provider-confirm" @click="confirm">确认{{ choice.status === 'ENABLED' ? enableLabel() : '停用' }}</button>
      </div>
    </section>

    <section class="panel pad stack" :aria-busy="loading || writing" aria-label="平台数据源列表" data-testid="provider-list">
      <p v-if="loading && !loaded" role="status">正在读取数据源…</p>
      <p v-else-if="loaded && !rows.length">暂无数据源。</p>
      <article v-for="row in rows" :key="row.key" class="provider-row" :data-provider-key="row.key" data-testid="provider-row">
        <div>
          <h3>{{ row.key }}</h3>
          <p class="muted">{{ row.class }} · 每次调用成本 {{ row.cost_per_call_cents == null ? '—' : row.cost_per_call_cents + ' 分' }}</p>
        </div>
        <div class="provider-actions">
          <span class="flag" :class="{ verified: row.status === 'ENABLED' && !providerRetired(row) }">
            {{ providerRetired(row) ? providerStatuses.RETIRED : providerStatuses[row.status] ?? row.status }}
          </span>
          <button
            v-if="canManageResources && !providerRetired(row) && (row.status === 'ENABLED' || row.status === 'DISABLED')"
            type="button" class="small-button" data-testid="provider-status"
            :aria-label="(row.status === 'ENABLED' ? '停用 ' : enableLabel() + ' ') + row.key"
            :disabled="loading || writing || needsRefresh || Boolean(choice)" @click="choose(row, $event)"
          >{{ row.status === 'ENABLED' ? '停用' : enableLabel() }}</button>
        </div>
      </article>
    </section>
  </section>
</template>

<style scoped>
.provider-panel { overflow-wrap: anywhere; }
.provider-toolbar, .provider-actions, .provider-row { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.provider-toolbar, .provider-row { justify-content: space-between; }
.provider-row + .provider-row { border-top: 1px solid var(--edge); padding-top: 14px; }
.provider-row h3 { margin-bottom: 4px; }
.muted { color: var(--muted); }
.provider-error { color: var(--alert); }
</style>
