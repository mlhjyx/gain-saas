<script setup lang="ts">
import { ChevronRight } from '@lucide/vue';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { activeUserId, canManagePlatformWorkspaces, endWorkspaceOpsSession } from '../api/admin';
import { ApiError } from '../api/desk';
import { listPlatformWorkspaces, workspaceStatusLabels, type WorkspaceListEntry, type WorkspaceStatus } from '../api/workspace-ops';

const rows = shallowRef<WorkspaceListEntry[]>([]);
const pending = ref(false);
const error = ref('');
const search = ref('');
const status = ref<WorkspaceStatus | ''>('');
const visible = computed(() => {
  const query = search.value.trim().toLowerCase();
  return rows.value.filter(row => (!status.value || row.status === status.value)
    && (!query || row.id.includes(query) || row.name.toLowerCase().includes(query)));
});

let request: AbortController | undefined;
function cancel() {
  request?.abort();
  request = undefined;
  pending.value = false;
  rows.value = [];
}

async function load() {
  cancel();
  error.value = '';
  if (!canManagePlatformWorkspaces.value) return;
  const controller = new AbortController();
  request = controller;
  pending.value = true;
  try {
    const result = await listPlatformWorkspaces(AbortSignal.any([controller.signal, AbortSignal.timeout(17_000)]));
    if (request === controller) rows.value = result;
  } catch (err) {
    if (request !== controller) return;
    if (err instanceof ApiError && err.status === 401) return endWorkspaceOpsSession();
    error.value = err instanceof ApiError && err.status === 403
      ? '当前账号没有查看平台工作空间的权限，请刷新核对授权。'
      : '暂时无法读取工作空间，请刷新重试。';
  } finally {
    if (request === controller) {
      request = undefined;
      pending.value = false;
    }
  }
}

watch([activeUserId, canManagePlatformWorkspaces], () => { void load(); }, { immediate: true, flush: 'sync' });
onBeforeUnmount(cancel);
</script>

<template>
  <section v-if="canManagePlatformWorkspaces" class="stack" data-testid="platform-workspaces">
    <header class="title">
      <div>
        <h1>空间状态与排查</h1>
        <p>从客户工作空间中查找已停用或已归档的空间，核对状态并恢复。</p>
      </div>
    </header>

    <section class="panel pad stack" aria-label="客户工作空间" :aria-busy="pending">
      <div class="filters">
        <label class="field">工作空间
          <input v-model="search" type="search" placeholder="空间名称或编号" maxlength="254"
            autocomplete="off" data-testid="platform-workspaces-search" />
        </label>
        <label class="field">状态
          <select v-model="status" data-testid="platform-workspaces-status">
            <option value="">全部状态</option>
            <option v-for="(label, key) in workspaceStatusLabels" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>
        <button type="button" class="small-button" data-testid="platform-workspaces-refresh" :disabled="pending" @click="load">刷新列表</button>
      </div>

      <p v-if="pending" role="status" data-testid="platform-workspaces-loading">正在读取客户工作空间…</p>
      <p v-else-if="error" role="alert" data-testid="platform-workspaces-error">{{ error }}</p>
      <p v-else-if="!visible.length" class="blank" role="status" data-testid="platform-workspaces-empty">
        {{ rows.length ? '没有符合筛选条件的空间。' : '当前没有可查看的工作空间。' }}
      </p>
      <template v-else>
        <p role="status">共 {{ visible.length }} 个工作空间</p>
        <ul class="spaces">
          <li v-for="row in visible" :key="row.id" class="entry" data-testid="platform-workspace-row" :data-workspace="row.id">
            <div class="identity">
              <b>{{ row.name }}</b>
              <small class="code">{{ row.id }}</small>
            </div>
            <span class="flag" :class="{ verified: row.status === 'ACTIVE', unknown: row.status !== 'ACTIVE' }">
              {{ workspaceStatusLabels[row.status] }}
            </span>
            <RouterLink class="inline small-button" :to="'/customers/' + row.id + '/workspace'"
              :aria-label="'查看状态 · ' + row.name + ' ' + row.id" data-testid="platform-workspace-open">
              查看状态<ChevronRight :size="15" aria-hidden="true" />
            </RouterLink>
          </li>
        </ul>
      </template>
    </section>
  </section>
</template>

<style scoped>
.title{margin-bottom:0}
.filters,.entry{display:grid;gap:12px;align-items:end}
.filters{grid-template-columns:minmax(0,1fr) minmax(105px,24%) auto}
.filters select{border:1px solid #b4c4ce;border-radius:7px;padding:10px 12px;background:var(--sheet);font:inherit}
.filters button{min-height:42px}
.spaces{list-style:none;padding:0;margin:0}
.entry{grid-template-columns:minmax(0,1fr) auto auto;align-items:center;border-top:1px solid var(--edge);padding:12px 0}
.identity{display:grid;gap:4px;overflow-wrap:anywhere}
[role=alert]{color:var(--alert)}
@container (max-width:480px){
  .filters{grid-template-columns:minmax(0,1fr) auto}
  .filters label:first-child{grid-column:1/-1}
  .entry{grid-template-columns:minmax(0,1fr) auto}
  .entry .small-button{grid-column:1/-1;justify-self:start}
}
</style>
