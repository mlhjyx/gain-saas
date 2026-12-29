<script setup lang="ts">
import { computed, onMounted, reactive, ref, shallowRef } from 'vue';
import { useRoute } from 'vue-router';
import { isId, time } from '../../api/desk';
import { governanceError, useGovernanceApi } from '../../api/governance';

interface AuditRow {
  id: string;
  at: string;
  realm: string;
  actorId: string | null;
  workspaceId: string | null;
  action: string;
  operation: string | null;
  target: string | null;
  reference: string;
  outcome: string;
  before: string | null;
  after: string | null;
  requested: string | null;
}
type Cursor = { asOf: string; before: string; beforeId: string };
type Result = { items: AuditRow[]; next: Cursor | null };
const api = useGovernanceApi();
const route = useRoute();
const filters = reactive({
  realm: 'ops',
  actorId: '',
  workspaceId: isId(route.query.workspace) ? route.query.workspace : '',
  reference: isId(route.query.reference) ? route.query.reference : '',
  action: '',
});
const realms: Record<string, string> = { ops: '平台操作', tenant: '企业操作', service: '服务操作' };
const outcomes: Record<string, string> = {
  requested: '已登记请求，须查结果',
  applied: '已生效',
  rejected: '已拒绝',
  unconfirmed: '待核对',
  failed: '处理失败',
  'local-complete': '本地清理已提交，另查引擎回执',
  submitted: '处理中',
  accepted: '引擎已受理',
  recorded: '已有记录',
};
const actions: Record<string, string> = {
  'admin.agent.requested': '申请切换运营代理',
  'admin.agent.completed': '运营代理切换结果',
  'admin.resources.requested': '提交平台运维操作',
  'admin.resources.completed': '平台运维操作结果',
  'admin.platform.audit.read': '查看平台记录',
  'workspace.purge': '本地清理完成',
  'workspace.purge.started': '发起企业清理',
  'workspace.purge.failed': '企业清理未完成',
  'workspace.purge.retried': '按原单继续清理',
  'workspace.purge.approval_requested': '申请提前清理',
  'workspace.purge.approval_granted': '批准提前清理',
  'workspace.status': '变更企业状态',
  'provider.status': '切换平台数据源',
  'source.status': '切换监控源',
  'source.update': '更新监控源',
  'ops_agent.status': '引擎代理变更请求',
  'channel.records.review': '复核采集记录',
  'channel.probe': '渠道试跑',
};
const labels: Record<string, string> = {
  ACTIVE: '启用',
  ENABLED: '启用',
  DISABLED: '停用',
  ARCHIVED: '归档',
  PAUSED: '暂停',
  RUNNING: '运行中',
  AUTO_DISABLED: '自动停用',
  RETIRED: '已退役',
  APPROVED: '通过',
  REJECTED: '拒绝',
  FAILED: '失败',
  PENDING: '等待中',
  IN_PROGRESS: '处理中',
  COMPLETED: '完成',
};
const busy = ref(false);
const failure = ref('');
const result = shallowRef<Result>();
const page = ref(1);
const applied = ref('');
function criteria() {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value.trim()) q.set(key, value.trim());
  return q.toString();
}
const changed = computed(() => applied.value !== criteria());
async function search(next = false) {
  if (busy.value || !api.active()) return;
  const cursor = next ? result.value?.next : null;
  if (next && (!cursor || changed.value)) return;
  const query = criteria();
  failure.value = '';
  if (filters.workspaceId.trim() && !isId(filters.workspaceId.trim())) {
    failure.value = '请输入完整的企业空间编号。';
    return;
  }
  busy.value = true;
  const params = new URLSearchParams(query);
  if (cursor) {
    params.set('asOf', cursor.asOf);
    params.set('before', cursor.before);
    params.set('beforeId', cursor.beforeId);
  }
  if (!next) result.value = undefined;
  try {
    const { data } = await api.request<Result>('/audit?' + params);
    if (!api.active()) return;
    result.value = data;
    page.value = next ? page.value + 1 : 1;
    applied.value = query;
  } catch (error) {
    if (api.active()) failure.value = governanceError(error);
  } finally {
    busy.value = false;
  }
}
function byReference(value: string, realm: string) {
  Object.assign(filters, { realm, reference: value, actorId: '', workspaceId: '', action: '' });
  void search();
}
onMounted(() => void search());
</script>

<template>
  <section class="stack" data-testid="platform-audit">
    <form class="panel pad stack" @submit.prevent="search()">
      <h2>查平台记录</h2>
      <p>按企业空间、操作人和原单号组合查询。输入核对编号可以查到同一请求的办理记录。</p>
      <fieldset class="filters" :disabled="busy">
        <label class="field"
          >记录来源<select v-model="filters.realm" data-testid="audit-realm">
            <option v-for="(title, key) in realms" :key="key" :value="key">{{ title }}</option>
          </select></label
        >
        <label class="field"
          >企业空间编号<input
            v-model="filters.workspaceId"
            data-testid="platform-audit-workspace"
            maxlength="36"
            placeholder="全部企业"
        /></label>
        <label class="field"
          >操作人编号<input v-model="filters.actorId" data-testid="platform-audit-actor" maxlength="200"
        /></label>
        <label class="field"
          >原单号或核对编号<input v-model="filters.reference" data-testid="platform-audit-reference" maxlength="200"
        /></label>
        <label class="field"
          >动作代码<input
            v-model="filters.action"
            data-testid="platform-audit-action"
            maxlength="200"
            placeholder="如 workspace.status"
        /></label>
        <button type="submit" class="primary" data-testid="platform-audit-search">
          {{ busy ? '正在查询…' : '查询记录' }}
        </button>
      </fieldset>
      <p v-if="failure" role="alert" class="warn">{{ failure }}</p>
    </form>
    <section v-if="result" class="panel pad stack" :aria-busy="busy">
      <div class="inline spread">
        <h2>第 {{ page }} 页 · {{ result.items.length }} 条记录</h2>
        <small>按时间从新到旧，每页最多 50 条</small>
      </div>
      <p v-if="changed" role="status">筛选条件已修改，请重新查询。</p>
      <p v-if="!result.items.length" data-testid="platform-audit-empty">未找到匹配的记录。</p>
      <article
        v-for="row in result.items"
        :key="row.id"
        class="stack audit-item"
        data-testid="platform-audit-row"
        :data-event-id="row.id"
      >
        <div class="inline spread">
          <strong>{{ actions[row.action] || row.action }}</strong>
          <span
            class="flag"
            :class="{ unknown: row.outcome === 'unconfirmed', verified: row.outcome === 'applied' }"
            >{{ outcomes[row.outcome] }}</span
          >
        </div>
        <small>{{ time(row.at) }} · {{ realms[row.realm] }} · {{ row.action }} {{ row.operation || '' }}</small>
        <dl class="audit-grid">
          <div>
            <dt>操作人编号</dt>
            <dd class="code">{{ row.actorId || '未记录人员编号' }}</dd>
          </div>
          <div>
            <dt>企业空间</dt>
            <dd class="code">{{ row.workspaceId || '未指定单家企业' }}</dd>
          </div>
          <div>
            <dt>原单或核对编号</dt>
            <dd class="code">{{ row.reference }}</dd>
          </div>
          <div v-if="row.target">
            <dt>操作对象</dt>
            <dd class="code">{{ row.target }}</dd>
          </div>
          <div v-if="row.before || row.after || row.requested" data-testid="audit-state">
            <dt>变更前 → 变更后</dt>
            <dd>
              {{ labels[row.before || ''] || '未知' }} → {{ labels[row.after || ''] || '未知' }}
              <small v-if="row.requested && !row.after">（申请{{ labels[row.requested] }}）</small>
            </dd>
          </div>
        </dl>
        <div class="actions">
          <button
            type="button"
            class="small-button"
            data-testid="platform-audit-related"
            :disabled="busy"
            @click="byReference(row.reference, row.realm)"
          >
            查同一编号
          </button>
          <RouterLink
            v-if="row.workspaceId && row.action.startsWith('workspace.purge')"
            class="small-button"
            :to="{ path: '/governance/purge', query: { workspace: row.workspaceId } }"
            >查看清理回执</RouterLink
          >
        </div>
      </article>
      <div class="actions">
        <button v-if="page > 1" type="button" class="small-button" :disabled="busy || changed" @click="search()">
          返回第一页
        </button>
        <button
          v-if="result.next"
          type="button"
          class="small-button"
          data-testid="platform-audit-next"
          :disabled="busy || changed"
          @click="search(true)"
        >
          下一页
        </button>
      </div>
    </section>
  </section>
</template>

<style scoped>
.filters,
.audit-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 250px), 1fr));
  gap: 12px;
  min-width: 0;
  border: 0;
  padding: 0;
  margin: 0;
  align-items: end;
}
.filters input,
.filters select,
.filters label {
  width: 100%;
  min-width: 0;
}
.audit-item {
  border-top: 1px solid #e0e6ee;
  padding: 16px 0 8px;
  overflow-wrap: anywhere;
}
.audit-grid dt {
  font-size: 12px;
  color: #536276;
}
.audit-grid dd {
  margin: 4px 0 0;
}
</style>
