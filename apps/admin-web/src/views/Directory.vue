<script setup lang="ts">
import { ArrowUpRight, Building2, ChevronRight, Folders, Search, Users } from '@lucide/vue';
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { time } from '../api/desk';
import { directoryTitles, useDirectory, type Item } from '../api/directory';

const route = useRoute();
const { kind, availableScopes, submitted, result, pending, error, term, workspaceId, submit, page, batch, open } = useDirectory();
const home = computed(() => route.meta.platform && !submitted.value.q);
const summary = computed(() => result.value?.overview);
const labels = { ...directoryTitles, user: '授权用户', case: '工单' };
const hints = {
  all: '名称、完整邮箱或编号', workspace: '空间名称或编号', company: '企业名称或建档编号',
  user: '完整邮箱或用户编号', task: '任务、运行或计划编号', request: '请求编号', case: '工单、任务运行或请求编号',
  cost: '凭证名称或编号', source: '来源名称或编号', database: '数据库名称或编号', backup: '备份名称或编号',
};
const directoryLinks = computed(() => [
  { key: 'workspace', icon: Folders, count: summary.value?.workspaces },
  { key: 'company', icon: Building2, count: summary.value?.companies },
  { key: 'user', icon: Users, count: summary.value?.users },
] as const);
const multipleBatches = computed(() => result.value && (result.value.batch > 1 || result.value.nextBatch !== null));
const roleLabels: Record<string, string> = {
  admin: '管理员', member: '成员', super_admin: '超级管理员',
  operator: '运营与客服 · 运营', support: '运营与客服 · 客服', reviewer: '运营与客服 · 原复核', finance: '只读财务/审计',
};
const statusLabels: Record<string, string> = {
  active: '正常', left: '已退出', removed: '已移除', disabled: '已停用', archived: '已归档', waiting: '跟进中', reviewed: '已复核', closed: '已关闭',
  healthy: '正常', degraded: '降级', failed: '失败', verified: '已验证', observed: '已观测', unknown: '未知',
};
function category(item: Item) {
  if (item.kind === 'request' && item.origin) return item.origin === 'document' ? '资料上传请求' : '获客请求';
  return labels[item.kind];
}
function reset() {
  term.value = '';
  workspaceId.value = '';
  submit();
}
</script>

<template>
  <section class="directory stack" data-testid="directory">
    <header class="title">
      <div>
        <h1>{{ home ? '平台概览' : directoryTitles[kind] }}</h1>
        <p v-if="kind === 'company'">仅列出工作空间在注册引导中关联的企业档案。合同主体需另行核实。</p>
        <p v-else-if="kind === 'user'">按用户查看所属工作空间、账号状态和成员权限。</p>
        <p v-else-if="kind === 'request'">展示近期上传和获客请求，历史记录可按完整请求编号查询。</p>
        <p v-else-if="home">查看授权范围内的客户和用户，或进入工作空间处理业务。</p>
        <p v-else>仅显示当前授权范围内的记录。</p>
      </div>
      <small v-if="!pending && result">{{ time(result.observedAt) }} 读取</small>
    </header>

    <section v-if="home && !pending && summary" class="stack overview" data-testid="directory-overview" aria-label="授权范围统计">
      <div class="metrics">
        <template v-for="entry in directoryLinks" :key="entry.key">
          <RouterLink v-if="entry.count != null" :to="'/directory/' + entry.key" class="panel metric">
            <component :is="entry.icon" :size="22" aria-hidden="true" />
            <div><span>{{ labels[entry.key] }}</span><strong>{{ entry.count.toLocaleString('zh-CN') }}</strong></div>
            <ArrowUpRight :size="16" aria-hidden="true" />
          </RouterLink>
        </template>
      </div>
      <p class="actions">
        <span v-if="multipleBatches">本批空间</span>
        <span>可诊断 {{ summary.diagnoseWorkspaces }} 个空间</span>
        <span>可查费用 {{ summary.costWorkspaces }} 个空间</span>
        <span v-if="summary.openCases != null">未关闭工单 {{ summary.openCases }} 件</span>
      </p>
    </section>

    <section class="panel" :aria-busy="pending">
      <form class="query" role="search" @submit.prevent="submit()">
        <input v-model="term" type="search" :placeholder="hints[kind]" :aria-label="hints[kind]"
          maxlength="254" autocomplete="off" data-testid="directory-query" />
        <select v-model="workspaceId" aria-label="按工作空间筛选" data-testid="directory-filter">
          <option value="">全部授权空间</option>
          <option v-for="space in availableScopes" :key="space.id" :value="space.id">{{ space.name }} · {{ space.id }}</option>
        </select>
        <button class="primary inline" :disabled="pending" data-testid="directory-submit"><Search :size="16" />查询</button>
        <button type="button" class="small-button" :disabled="pending" data-testid="directory-reset" @click="reset">清空</button>
      </form>
      <p v-if="pending" class="blank" role="status">正在查询授权范围内的记录…</p>
      <template v-else>
        <p v-if="error" class="notice warning" role="alert">{{ error }}</p>
        <template v-if="result">
          <p v-if="term.trim() !== submitted.q || workspaceId !== submitted.workspaceId" class="notice" role="status">
            仍在显示上次查询的结果。点击“查询”应用新的筛选条件。
          </p>
          <p v-if="result.truncated" class="notice warning" data-testid="directory-partial" role="status">
            结果可能未覆盖全部空间或资料，相关服务也可能暂时不可用。可指定工作空间重新查询。
          </p>
          <div class="list-heading">
            <h2>{{ home ? '工作空间' : kind === 'all' ? '搜索结果' : labels[kind] + '列表' }}</h2>
            <span class="muted" role="status">{{ multipleBatches ? '本批' : '' }}{{ result.truncated ? '已查到' : '共' }} {{ result.total }} 条</span>
          </div>
          <p v-if="!result.items.length" class="blank" role="status" data-testid="directory-empty">
            {{ multipleBatches ? '本批空间' : '当前范围' }}未查到匹配记录。可更换查询条件或清空筛选。
          </p>
          <article v-for="item in result.items" :key="[item.kind, item.origin, item.id, item.workspaces[0]?.id].join(':')"
            class="entry" data-testid="directory-item" :data-kind="item.kind" :data-id="item.id">
            <div>
              <div class="actions">
                <span v-if="((kind === 'all' && !home) || kind === 'request') && category(item) !== item.label" class="flag">{{ category(item) }}</span>
                <b>{{ item.label }}</b>
                <small v-if="item.isolated" class="flag unknown">隔离演练</small>
                <small v-if="item.status">{{ item.kind === 'user' ? '账号' : '' }}{{ statusLabels[item.status.toLowerCase()] ?? item.status }}</small>
              </div>
              <small v-if="item.label !== item.id" class="code">{{ item.id }}</small>
            </div>
            <div>
              <p v-if="item.ambiguous" class="notice warning" role="status">存在多条有效空间归属，请先核实。</p>
              <div v-for="space in item.workspaces" :key="space.id" class="target">
                <div>
                  <template v-if="item.kind !== 'workspace' || item.workspaces.length > 1">
                    <b>{{ space.name }}</b>
                    <small class="code">{{ space.id }}</small>
                  </template>
                  <span v-if="space.role" class="muted">{{ roleLabels[space.role] ?? space.role }}</span>
                  <span v-if="space.status" class="muted"> {{ statusLabels[space.status.toLowerCase()] ?? space.status }}</span>
                </div>
                <button v-if="!item.ambiguous" type="button" class="inline small-button" data-testid="directory-open" :data-workspace="space.id"
                  :aria-label="(item.kind === 'workspace' ? '进入空间' : '查看详情') + ' · ' + space.name + ' ' + space.id + ' · ' + item.label" @click="open(item,space.id)">
                  {{ item.kind === 'workspace' ? '进入空间' : '查看详情' }}<ChevronRight :size="15" />
                </button>
              </div>
            </div>
          </article>
          <footer v-if="result.page > 1 || result.hasMore || multipleBatches">
            <nav v-if="multipleBatches" class="actions" aria-label="切换空间批次">
              <button class="small-button" data-testid="directory-prev-batch" :disabled="result.batch <= 1" @click="batch(result.batch-1)">上一批空间</button>
              <span>第 {{ result.batch }} 批</span>
              <button class="small-button" data-testid="directory-next-batch" :disabled="result.nextBatch === null" @click="result.nextBatch !== null && batch(result.nextBatch)">下一批空间</button>
            </nav>
            <nav v-if="result.page > 1 || result.hasMore" class="actions" aria-label="切换结果页">
              <button class="small-button" data-testid="directory-prev" :disabled="result.page <= 1" @click="page(result.page-1)">上一页</button>
              <span>第 {{ result.page }} 页</span>
              <button class="small-button" data-testid="directory-next" :disabled="!result.hasMore" @click="page(result.page+1)">下一页</button>
            </nav>
          </footer>
        </template>
      </template>
    </section>
  </section>
</template>

<style scoped>
.directory{overflow-wrap:anywhere;--gutter:22px}
.title{margin:0}
.overview{gap:10px}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:14px}
.metric{display:flex;align-items:center;gap:16px;padding:16px var(--gutter);color:var(--muted)}
.metric:hover{color:var(--accent);text-decoration:none;border-color:var(--accent)}
.metric svg:first-child{flex:none;color:var(--accent);background:var(--wash);padding:10px;width:42px;height:42px;border-radius:10px}
.metric svg:last-child{margin-left:auto;align-self:flex-start}
.metric strong{display:block;font-size:26px;color:var(--ink);line-height:1.25;margin-top:3px}
.overview p{font-size:13px;column-gap:20px}
.query{display:grid;grid-template-columns:minmax(0,1fr) minmax(145px,26%) auto auto;gap:10px;padding:18px var(--gutter)}
select{min-width:0;border:1px solid #b4c4ce;background:var(--sheet);border-radius:7px;padding:9px;text-overflow:ellipsis}
button.inline{gap:6px;justify-content:center;white-space:nowrap}
.notice{margin:0 var(--gutter) 16px}
.warning{background:#fff5df;color:var(--warn);border-color:var(--warn)}
.entry,.list-heading,footer{padding:14px var(--gutter);border-top:1px solid var(--edge)}
.list-heading,footer{display:flex;align-items:center;flex-wrap:wrap;gap:12px}
.list-heading{background:#f8fafb;padding-block:10px}
.list-heading span,footer{font-size:13px}
.entry{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr);gap:16px;align-items:center}
.entry:hover,.entry:focus-within{background:#f5fbfa}
.code{display:block;margin-top:3px;font-size:12px}
.target{display:flex;align-items:center;justify-content:space-between;gap:12px}
.target+.target,.target:not(:first-child){padding-top:10px}
.target+.target{margin-top:10px;border-top:1px dashed var(--edge)}
.target .muted{font-size:13px}
.target button{color:var(--accent)}
footer{justify-content:space-between}
@container (max-width:720px){
  .directory{--gutter:15px}
  .query{grid-template-columns:minmax(0,1fr) auto auto}
  .query input{grid-column:1/-1}
  .entry{grid-template-columns:minmax(0,1fr);gap:10px}
}
@container (max-width:610px){
  .metrics{grid-template-columns:repeat(auto-fit,minmax(80px,1fr));gap:7px}
  .metric{padding:12px;display:block;font-size:13px}
  .metric strong{font-size:22px}
  .metric svg{display:none}
}
@container (max-width:430px){
  .query{grid-template-columns:1fr 1fr}
  .query select{grid-column:1/-1}
  footer .actions{justify-content:space-between;width:100%;gap:4px}
  footer button{padding-inline:7px}
}
</style>
