<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ArrowLeft, Building2, ChevronRight } from '@lucide/vue';
import LimitsPanel from './LimitsPanel.vue';
import WorkspaceOpsPanel from './WorkspaceOpsPanel.vue';
import CustomerActivity from './CustomerActivity.vue';
import { company, grant, inspection, issues, rehearsal, saving, statusLabels } from '../api/admin';
import { returnPath } from '../api/directory';
import { isId } from '../api/desk';
import { allowed, canDiagnose, canReadCosts } from '../api/support';

const route = useRoute();
const current = computed(() => company(route.params.id));
const history = computed(() => issues.value.filter(i => i.workspace === current.value?.id));
const workspace = computed(() => {
  if (rehearsal) return current.value;
  const selected = grant.value;
  if (!selected || selected.id !== route.params.id) return;
  if (canDiagnose.value) return inspection.value?.current.workspaceId === selected.id ? selected : undefined;
  if (canReadCosts.value) return selected;
});
const target = computed(() => {
  const id = route.query.company;
  if (!isId(id) || !workspace.value || !canDiagnose.value) return;
  return inspection.value?.current.companies.find(c => c.companyId.toLowerCase() === id.toLowerCase());
});
const sections = [
  { key: 'limits', label: '资料与额度' }, { key: 'workspace', label: '空间状态与排查' },
  { key: 'people', label: '成员与权限' },
  { key: 'issues', label: '近期问题' }, { key: 'acquisition', label: '获客任务' },
  { key: 'cases', label: '工单' }, { key: 'sources', label: '数据来源' },
  { key: 'finance', label: '费用凭证' },
] as const;
const available = computed(() => sections.filter(({key}) =>
  key === 'limits' || key === 'workspace' || key === 'issues' ? canDiagnose.value : allowed(key)));
const active = ref<typeof sections[number]['key']>(canDiagnose.value ? 'limits' : 'finance');
</script>

<template>
  <RouterLink v-if="!returnPath && (rehearsal || canDiagnose)" class="back" to="/"><ArrowLeft :size="16" />工作台</RouterLink>
  <section v-if="!workspace" class="panel blank" data-testid="denied"><h2>当前范围无法查看该空间</h2><RouterLink to="/">返回工作台</RouterLink></section>
  <template v-else>
    <div class="title">
      <div class="inline identity">
        <span class="symbol"><Building2 :size="23" /></span>
        <div>
          <h1>{{ workspace.name }}</h1>
          <p><template v-if="rehearsal">{{ current?.customer }} · </template>工作空间 <span class="code">{{ workspace.id }}</span></p>
        </div>
      </div>
      <small v-if="inspection">空间内 {{ inspection.current.companies.length }} 家公司 · 签约主体待核实</small>
    </div>
    <template v-if="!rehearsal">
      <section v-if="target && inspection" class="panel selected-company" data-testid="selected-company">
        <div><small>选中的企业资料</small><h2>{{ target.name }}</h2><span class="code">{{ target.companyId }}</span></div>
        <div>
          <b>占用 {{ target.count }} / {{ inspection.current.maxPerCompany }} 份 · 含在途 {{ target.pendingCount }} 份</b>
          <p>该公司与其他公司共享空间额度。下方各项均按整个工作空间展示。</p>
        </div>
      </section>
      <p v-else-if="canDiagnose && route.query.company !== undefined" class="notice" role="status">
        当前空间清单中未找到指定公司。下方展示整个工作空间的记录。
      </p>
      <div v-if="available.length > 1" class="sections" role="group" aria-label="客户详情">
        <button v-for="item in available" :key="item.key" type="button" :aria-pressed="item.key === active"
          :data-testid="'customer-'+item.key" :disabled="saving" @click="active=item.key">
          {{ item.label }}<span v-if="item.key === 'issues'">{{ history.length }}</span>
        </button>
      </div>
      <!-- Keep the adjustment form and its frozen preview mounted during local navigation. -->
      <LimitsPanel v-if="inspection && canDiagnose" v-show="active === 'limits'" :desk="inspection" />
      <WorkspaceOpsPanel v-if="active === 'workspace' && canDiagnose" :workspace-id="workspace.id" :workspace-name="workspace.name" />
      <section v-if="active === 'issues' && canDiagnose" class="panel pad">
        <h2>近期上传失败</h2>
        <p v-if="!history.length">当前空间没有返回近期上传拒绝记录。</p>
        <RouterLink v-for="row in history" :key="row.id" class="rowlink" :to="'/issues/'+row.id">
          <span><b>{{ row.title }}</b><small class="code">{{ row.id }}</small><small>{{ row.time }}</small></span>
          <span class="grow"></span>
          <span :class="['flag',row.state]">{{ statusLabels[row.state] }}</span><ChevronRight :size="16" />
        </RouterLink>
      </section>
      <CustomerActivity v-if="active !== 'limits' && active !== 'workspace' && active !== 'issues' && allowed(active)" :key="active" :domain="active" />
    </template>
    <div v-else-if="current" class="columns">
      <div class="stack">
        <section class="panel pad stack" data-testid="limits">
          <h2>资料使用情况</h2>
          <div v-for="item in [
            {name:'空间总份数',used:current.spaceUsed,max:current.spaceLimit},
            {name:'单家公司份数',used:current.companyUsed!,max:current.companyLimit}
          ]" :key="item.name" class="meter">
            <div class="inline">
              <b>{{ item.name }}</b><span class="grow"></span>
              <span v-if="item.used >= item.max" class="flag blocked">已达上限</span>
              <span>{{ item.used }} / {{ item.max }} 份</span>
            </div>
            <progress v-if="item.max>0" :value="item.used" :max="item.max" :aria-label="item.name" :class="{full:item.used>=item.max}"></progress>
          </div>
          <p>计入已登记的资料和待上传占位。空间与单家公司须同时有余量。</p>
        </section>
        <section class="panel pad">
          <h2>近期问题</h2>
          <RouterLink v-for="row in history" :key="row.id" class="rowlink" :to="'/issues/'+row.id">
            <span>{{ row.title }}</span><span class="grow"></span>
            <span :class="['flag',row.state]">{{ statusLabels[row.state] }}</span><ChevronRight :size="16" />
          </RouterLink>
        </section>
      </div>
      <div class="stack">
        <section class="panel pad stack">
          <h2>成员与权限</h2>
          <dl class="meta"><div><dt>发起成员</dt><dd>{{ current.owner }}</dd></div>
            <div><dt>空间角色</dt><dd>{{ current.role }}</dd></div></dl>
        </section>
        <section class="panel pad stack">
          <h2>单家公司上限</h2>
          <dl class="meta"><div><dt>后台设置</dt><dd>{{ current.configured }} 份</dd></div>
            <div><dt>引擎当前执行</dt><dd>{{ current.companyLimit }} 份 · v{{ current.version }}</dd></div></dl>
          <p v-if="current.configured!==current.companyLimit" class="notice">设置与执行值不同。先核对原变更的应用回执，再请客户复验。</p>
          <p v-else>两侧数值一致。历史请求的判定请在对应问题中核对。</p>
        </section>
      </div>
    </div>
  </template>
</template>

<style scoped>
.identity{gap:14px}
.identity p{margin-top:3px}
.symbol{display:grid;place-items:center;color:var(--accent);background:var(--wash);width:48px;height:48px;flex:none;border-radius:12px}
.selected-company{display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:14px;padding:16px 22px;overflow-wrap:anywhere}
.selected-company .code{color:var(--muted)}
.selected-company,.notice{margin-bottom:18px}
.sections{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px;border-bottom:1px solid var(--edge);margin:0 0 20px}
.sections button{display:inline-flex;align-items:center;gap:6px;color:var(--muted);padding:10px 8px;border-bottom:2px solid transparent}
.sections button:hover,.sections button[aria-pressed=true]{color:var(--accent)}
.sections button[aria-pressed=true]{border-color:currentColor;font-weight:600}
.sections button span{background:var(--sheet);padding:0 6px;border-radius:6px;font-size:12px}
.rowlink small{display:block;margin-top:4px}
.rowlink svg{flex:none}
@container(max-width:660px){
  .sections{gap:2px 6px}
  .sections button{font-size:13px;padding:8px 5px}
  .symbol{display:none}
  .selected-company{padding:14px}
}
progress{display:block;width:100%;border:0;border-radius:5px;overflow:hidden;height:8px;margin-top:11px;background:#e7eef2;accent-color:var(--accent)}
progress::-webkit-progress-bar{background:#e7eef2}progress::-webkit-progress-value{background:var(--accent);border-radius:5px}
.full::-webkit-progress-value{background:#cd6637}
h2+.rowlink{margin-top:15px}.rowlink:last-child{padding-bottom:0}
</style>
