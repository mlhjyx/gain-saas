<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { canReadOperations, operationsError, useOperationsApi } from '../api/operations';
import { ApiError, isId } from '../api/desk';
import { endSession, loginNotice } from '../api/admin';
import { listPlatformWorkspaces, workspaceStatusLabels, type WorkspaceListEntry } from '../api/workspace-ops';
import CampaignResults from './operations/CampaignResults.vue';
import RecoveryQueue from './operations/RecoveryQueue.vue';
import SourceReports from './operations/SourceReports.vue';
import OperationsOverview from './operations/OperationsOverview.vue';
import PlatformDirectory from './operations/PlatformDirectory.vue';
import WorkspaceDiagnostics from './operations/WorkspaceDiagnostics.vue';

const route = useRoute(),
  router = useRouter();
const api = useOperationsApi();
const section = String(route.params.section);
const sections = [
  { id: 'overview', title: '概览与告警' },
  { id: 'directory', title: '平台账号与对账' },
  { id: 'campaigns', title: '战役归因与指标' },
  { id: 'reports', title: '来源记录与导出' },
  { id: 'diagnostics', title: '企业诊断' },
  { id: 'recovery', title: '失败与隔离记录' },
];
const needsWorkspace = ['diagnostics', 'recovery'].includes(section);
const supportsWorkspace = needsWorkspace || ['reports', 'campaigns'].includes(section);
const chosen = route.query.workspace;
const workspaceId = isId(chosen) ? chosen.toLowerCase() : '';
const badId = chosen !== undefined && !workspaceId;
const options = shallowRef<WorkspaceListEntry[]>([]);
const input = ref(workspaceId);
const filter = ref('');
const error = ref('');
const loading = ref(false);
const controller = new AbortController();
onScopeDispose(() => controller.abort());
const selected = computed(() => options.value.find((row) => row.id === workspaceId));
const candidates = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return options.value.filter(
    (row) => row.id === input.value || !q || row.name.toLowerCase().includes(q) || row.id.includes(q),
  );
});
function select() {
  if (needsWorkspace && !input.value) return;
  if (input.value && !options.value.some((row) => row.id === input.value)) return;
  void router.push({ path: route.path, query: input.value ? { workspace: input.value } : {} });
}
function link(id: string) {
  return { path: '/operations/' + id, query: workspaceId ? { workspace: workspaceId } : {} };
}
async function load() {
  if (!api.active() || loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const rows = await listPlatformWorkspaces(controller.signal);
    if (api.active()) options.value = rows;
  } catch (e) {
    if (!api.active()) return;
    if (e instanceof ApiError && e.status === 401) {
      endSession();
      loginNotice.value = '会话或授权已变化，请重新登录。';
    } else error.value = operationsError(e);
  } finally {
    loading.value = false;
  }
}
// Resolve the enterprise selection before mounting a report or starting its requests.
if (supportsWorkspace) void load();
</script>

<template>
  <section v-if="canReadOperations" class="stack operations" data-testid="operations">
    <header class="panel pad stack">
      <div class="inline spread">
        <h1>平台运维与报表</h1>
        <span class="flag">平台超管</span>
      </div>
      <nav class="actions" aria-label="运维与报表">
        <RouterLink
          v-for="item of sections"
          :key="item.id"
          :to="link(item.id)"
          :aria-current="section === item.id ? 'page' : undefined"
          class="small-button"
          :data-testid="'operations-' + item.id"
          >{{ item.title }}</RouterLink
        >
      </nav>
    </header>
    <form v-if="supportsWorkspace" class="panel pad stack" @submit.prevent="select">
      <div class="inline spread">
        <div>
          <h2>企业范围</h2>
          <p v-if="selected" data-testid="operations-current-workspace">
            当前企业 · {{ selected.name }} · {{ selected.id }}
          </p>
          <p v-else-if="!workspaceId && !badId">
            {{
              needsWorkspace
                ? '请先选择一家企业。'
                : section === 'reports'
                  ? '当前仅展示平台来源，选择企业后才能导出线索。'
                  : '当前为全平台指标，选择企业后可查看归因。'
            }}
          </p>
        </div>
        <button type="button" class="small-button" :disabled="loading" @click="load">刷新企业列表</button>
      </div>
      <div class="query">
        <label class="field"
          >按名称或编号筛选<input
            v-model="filter"
            type="search"
            data-testid="operations-filter"
            placeholder="企业名称或空间编号"
        /></label>
        <label class="field"
          >企业空间<select v-model="input" :disabled="loading" data-testid="operations-workspace">
            <option value="">{{ needsWorkspace ? '请选择企业' : '全平台' }}</option>
            <option v-for="item in candidates" :key="item.id" :value="item.id">
              {{ item.name }} · {{ workspaceStatusLabels[item.status] }} · {{ item.id }}
            </option>
          </select></label
        >
        <button
          class="primary"
          type="submit"
          data-testid="operations-apply"
          :disabled="loading || (!input && needsWorkspace)"
        >
          应用范围
        </button>
      </div>
      <p v-if="loading" role="status">正在读取企业列表…</p>
      <p v-else-if="error" role="alert" class="warn">{{ error }}</p>
      <p v-else-if="badId || (workspaceId && !selected)" role="alert" class="warn">
        当前企业不在可用清单中。请重新选择。
      </p>
      <p v-else-if="input !== workspaceId" role="status">范围尚未应用，原页面已暂时收起。</p>
    </form>
    <OperationsOverview v-if="section === 'overview'" />
    <PlatformDirectory v-else-if="section === 'directory'" />
    <template v-else-if="!error && !loading && !badId && input === workspaceId && (!workspaceId || selected)">
      <CampaignResults v-if="section === 'campaigns'" :workspace-id="workspaceId" :key="workspaceId" />
      <SourceReports v-if="section === 'reports'" :workspace-id="workspaceId" :key="workspaceId" />
      <WorkspaceDiagnostics
        v-if="workspaceId && section === 'diagnostics'"
        :workspace-id="workspaceId"
        :key="workspaceId"
      />
      <RecoveryQueue v-if="workspaceId && section === 'recovery'" :workspace-id="workspaceId" :key="workspaceId" />
    </template>
  </section>
</template>
<style scoped>
.operations {
  min-width: 0;
  overflow-wrap: anywhere;
}
.operations :deep(.ops-item) {
  min-width: 0;
  border-top: 1px solid #dfe7ec;
  padding-top: 12px;
  display: grid;
  gap: 5px;
}
.operations :deep(.ops-item p) {
  margin: 0;
  line-height: 1.65;
}
.operations :deep(.ops-grid) {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 166px), 1fr));
  gap: 10px;
  margin: 0;
}
.operations :deep(.ops-grid div) {
  background: #f5f8fa;
  padding: 12px;
  border-radius: 8px;
}
.operations :deep(.ops-grid dt) {
  color: #526777;
  font-size: 13px;
  margin-bottom: 6px;
}
.operations :deep(.ops-grid dd) {
  margin: 0;
  font-weight: 600;
}
.operations :deep(.warn),
.operations :deep([role='alert']) {
  color: #9b390d;
}
.operations h1 {
  font-size: 21px;
  margin: 0;
}
.operations h2 {
  margin: 0;
}
.operations nav {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.operations nav a {
  display: inline-flex;
  text-decoration: none;
}
.operations [aria-current='page'] {
  color: var(--primary, #254bac);
  border-color: currentColor;
  background: #eff5ff;
}
.query {
  display: grid;
  grid-template-columns: minmax(140px, 1fr) minmax(170px, 2fr) auto;
  gap: 12px;
  align-items: end;
}
.query label,
.query select,
.query input {
  width: 100%;
  min-width: 0;
}
.query select {
  background: var(--sheet);
  border: 1px solid #b4c4ce;
  border-radius: 7px;
  padding: 10px;
}
@media (max-width: 760px) {
  .query {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
