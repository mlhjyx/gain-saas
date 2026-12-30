<script setup lang="ts">
import { canReadOperations } from '../../api/operations';
import { canReadGovernance } from '../../api/governance';
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { canManagePlatformWorkspaces, canReadCooperation, canReadProviderHealth, grant, roleLabel, scope } from '../../api/admin';
import { isId } from '../../api/desk';
import { platformWorkspaceListPath } from '../../api/workspace-ops';
import {
  allowed, canDiagnose, canReadAudit, canReadCosts, consoleForDomain, domains, link, useSupport,
  type Domain, type Results,
} from '../../api/support';
import { canReadResources, resourcePath } from '../../api/resources';
import WorkspaceResources from '../resources/WorkspaceResources.vue';
import ProviderHealth from '../ProviderHealth.vue';
import Acquisition from './Acquisition.vue';
import AuditGovernance from './AuditGovernance.vue';
import Cases from './Cases.vue';
import Reconciliation from './Reconciliation.vue';
import QualityReport from './QualityReport.vue';
import EvaluationPanel from './EvaluationPanel.vue';
import Evidence from './Evidence.vue';
import People from './People.vue';

const evaluation = ref<InstanceType<typeof EvaluationPanel>>();
const route = useRoute();
const domain = String(route.params.domain) as Domain;
const start = String(route.params.id ?? '');
const resourceDomains = ['ops', 'sources', 'storage', 'quality', 'finance', 'model', 'governance'];
const authorized = computed(() => route.params.workspace === scope.value && Object.hasOwn(domains, domain)
  && allowed(domain) && (!start || isId(start) ||
    (resourceDomains.includes(domain) && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(start))));

const term = ref(start);
const query = ref('');
const submitted = ref(false);
const invalid = ref('');
const acquisition = useSupport<Results['acquisition']>();
const cases = useSupport<Results['cases']>();
const evidence = useSupport<Results['evidence']>();
const people = useSupport<Results['people']>();
const audit = useSupport<Results['audit']>();
const reads = [acquisition, cases, evidence, people, audit];
const loading = computed(() => reads.some(r => r.pending.value));
const warnings = computed(() => [...new Set(reads.map(r => r.error.value).filter(Boolean))]);
const activeConsole = computed(() => consoleForDomain(domain));

const hint = computed(() => {
  switch (domain) {
    case 'acquisition': return '任务、运行、计划、成员或请求编号';
    case 'cases':
    case 'billing': return canDiagnose.value ? '工单号、任务运行号或请求号' : '费用编号或凭证名称';
    case 'customers':
    case 'people': return '成员编号、完整邮箱、空间名称或编号';
    case 'governance': return '动作名称、操作人或关联单号（UUID）';
    case 'search': return canDiagnose.value ? '编号、用户邮箱、空间或资源名称' : '费用编号或凭证名称';
    default: return '编号、资源名称或凭证引用';
  }
});

const issue = computed(() => query.value && isId(query.value) && canDiagnose.value && domain === 'search');
const gap = domain === 'subscription' || domain === 'payment';
const retiredRules = domain === 'rules';
const showSearchForm = computed(() => !gap && !retiredRules && domain !== 'provider_health' && domain !== 'channel' && !(domain === 'quality' && !canReadCosts.value));

function search() {
  if (!authorized.value || gap || retiredRules || domain === 'provider_health' || domain === 'channel' || loading.value) return;
  const q = term.value.trim();
  if (q && (['cases', 'acquisition'].includes(domain) || (domain === 'billing' && canDiagnose.value)) && !isId(q)) {
    invalid.value = '请核对完整的 UUID 编号。';
    return;
  }
  if (q.includes('@') && !canDiagnose.value) {
    invalid.value = '请输入编号、动作名或凭证名称。';
    return;
  }
  if (!q && domain === 'search') {
    invalid.value = '请输入查询条件。';
    return;
  }
  invalid.value = '';
  submitted.value = true;
  query.value = q;
  for (const read of reads) { read.result.value = undefined; read.error.value = ''; }
  const all = domain === 'search';

  if (domain === 'governance') {
    if (canReadAudit.value) void audit.load('audit', q);
    return;
  }
  if (domain === 'customers') {
    if (canDiagnose.value) void people.load('people', q);
    return;
  }
  if (domain === 'ops') {
    if (canDiagnose.value) void evidence.load('evidence', q, undefined, { scope: 'ops' });
    return;
  }
  if (domain === 'quality') {
    if (canReadCosts.value) void evidence.load('evidence', q, undefined, { scope: 'cost' });
    return;
  }
  if (domain === 'billing') {
    if (canDiagnose.value) void cases.load('cases', q);
    else if (canReadCosts.value) void evidence.load('evidence', q, undefined, { scope: 'cost' });
    return;
  }
  if (canDiagnose.value) {
    if (domain === 'acquisition' || (all && isId(q))) void acquisition.load('acquisition', q);
    if (domain === 'cases' || (all && isId(q))) void cases.load('cases', q);
    if (all || domain === 'people') void people.load('people', q);
  }
  if (['finance', 'model'].includes(domain)) {
    void evidence.load('evidence', q, undefined, { scope: 'cost' });
  } else if (domain === 'sources') {
    void evidence.load('evidence', q, undefined, { scope: 'sources' });
  } else if (domain === 'storage') {
    void evidence.load('evidence', q, undefined, { scope: 'storage' });
  } else if (all && !q.includes('@')) {
    void evidence.load('evidence', q, undefined, { scope: 'all' });
  }
}

function reloadCase(id: string) {
  term.value = id;
  search();
}

if (domain !== 'search' && domain !== 'provider_health' || start) search();
</script>

<template>
  <section v-if="!authorized" class="panel blank" data-testid="denied">
    <h2>当前岗位或范围无法查看该模块</h2>
    <p>请联系超级管理员核对空间授权，或返回平台概览切换范围。</p>
    <RouterLink to="/platform">返回平台概览</RouterLink>
  </section>
  <section v-else class="stack support" :data-console="activeConsole">
    <div class="title">
      <div>
        <h1>{{ domains[domain] }}</h1>
        <p>{{ grant?.name }} · {{ grant ? roleLabel(grant) : '' }} · 仅查询当前授权空间</p>
      </div>
      <form v-if="showSearchForm" class="lookup" role="search" @submit.prevent="search">
        <input type="search" :aria-label="hint" :placeholder="hint" v-model="term" maxlength="128" data-testid="lookup" />
        <button class="primary" :disabled="loading">查询</button>
      </form>
    </div>

    <nav v-if="activeConsole === 'customers' && canDiagnose" class="subnav actions" aria-label="客户与开通子入口">
      <RouterLink class="small-button" :to="link('customers')" :aria-current="domain === 'customers' || domain === 'people' ? 'page' : undefined">成员与空间策略</RouterLink>
      <RouterLink class="small-button" :to="'/customers/' + scope">资料与额度</RouterLink>
      <RouterLink v-if="canManagePlatformWorkspaces" class="small-button" :to="platformWorkspaceListPath"
        data-testid="customer-platform-workspaces">空间状态与排查</RouterLink>
      <RouterLink class="small-button" to="/">上传拒绝队列</RouterLink>
      <RouterLink class="small-button" :to="link('acquisition')" :aria-current="domain === 'acquisition' ? 'page' : undefined">获客问题诊断</RouterLink>
      <RouterLink v-if="canReadCooperation" class="small-button" to="/cooperation-intents" data-testid="customer-cooperation-link">合作意向</RouterLink>
    </nav>

    <nav v-if="activeConsole === 'ops' && canDiagnose" class="subnav actions" aria-label="数据源与渠道运维子入口">
      <RouterLink class="small-button" :to="link('ops')" :aria-current="domain === 'ops' ? 'page' : undefined">全部运维凭证</RouterLink>
      <RouterLink class="small-button" :to="link('provider_health')" :aria-current="domain === 'provider_health' ? 'page' : undefined" data-testid="ops-provider-health-link">服务商健康</RouterLink>
      <RouterLink class="small-button" :to="link('sources')" :aria-current="domain === 'sources' ? 'page' : undefined">来源健康</RouterLink>
      <RouterLink class="small-button" :to="link('storage')" :aria-current="domain === 'storage' ? 'page' : undefined">数据库与备份</RouterLink>
      <RouterLink v-if="canReadProviderHealth" class="small-button" to="/provider-health" data-testid="ops-platform-health-link">平台全局健康</RouterLink>
      <RouterLink class="small-button" :to="link('channel')" :aria-current="domain === 'channel' ? 'page' : undefined"
        data-testid="workspace-resources">企业任务与渠道诊断</RouterLink>
      <RouterLink v-if="canReadOperations" class="small-button" :to="{path:'/operations/diagnostics',query:{workspace:scope}}" data-testid="ops-diagnostics">企业诊断与投递</RouterLink>
      <RouterLink v-if="canReadResources" class="small-button" :to="resourcePath" data-testid="ops-platform-resources">平台来源与渠道</RouterLink>
    </nav>

    <div v-if="activeConsole === 'quality'" class="subnav actions">
      <RouterLink v-if="canReadOperations" class="small-button" :to="{path:'/operations/campaigns',query:{workspace:scope}}" data-testid="quality-campaigns">战役归因与指标</RouterLink>
      <RouterLink v-if="canReadGovernance" to="/governance/agents" class="small-button" data-testid="quality-emergency-link">查看平台应急开关</RouterLink>
      <span v-if="canReadCosts" class="flag verified">费用凭证可读</span>
      <span v-else class="flag">运营与客服视图（不含费用与财务写入）</span>
      <span v-if="canDiagnose" class="flag verified">评估样本与覆盖率已接入</span>
    </div>

    <div v-if="activeConsole === 'billing'" class="subnav actions">
      <RouterLink class="small-button" :to="link('billing')" :aria-current="domain !== 'payment' ? 'page' : undefined">
        {{ canDiagnose ? '工单跟进' : '费用凭证' }}
      </RouterLink>
      <RouterLink v-if="canDiagnose || canReadAudit" class="small-button" :to="link('payment')"
        :aria-current="domain === 'payment' ? 'page' : undefined" data-testid="billing-reconcile">
        {{ canDiagnose ? '原单查账' : '原单审计' }}
      </RouterLink>
      <RouterLink v-if="canDiagnose && canReadCosts" class="small-button" :to="link('finance')">费用凭证</RouterLink>
      <p v-if="!canDiagnose" class="notice" data-testid="billing-readonly">
        财务与审计岗位只读，可核对当前企业的费用凭证与审计记录。
      </p>
    </div>

    <section v-if="retiredRules" class="panel pad stack" data-testid="rules-retired-notice">
      <h2>个人保留量试算已下线</h2>
      <p>请在客户详情的「资料与额度」统一核对并调整每空间总份数与总字节上限。</p>
      <RouterLink :to="'/customers/' + scope">前往客户详情 · 资料与额度 →</RouterLink>
    </section>

    <section v-else-if="domain === 'subscription'" class="panel pad stack">
      <h2>客户空间与资料权益</h2>
      <p>在客户详情的「资料与额度」核对份数和字节上限，在「空间状态与排查」查看运行状态。</p>
      <RouterLink v-if="canDiagnose" :to="'/customers/' + scope">前往客户详情 →</RouterLink>
      <RouterLink v-if="canReadCosts" :to="link('quality')">查看费用凭证 →</RouterLink>
    </section>
    <Reconciliation v-else-if="domain === 'payment'" :initial="start" />
    <p v-else-if="!submitted && domain === 'search'" class="notice">
      {{ canDiagnose ? '可按完整编号查找成员、获客任务、工单、上传判定和资源凭证。使用邮箱时只查询成员。' : '按执行编号或凭证名称查询费用。' }}
    </p>
    <p v-if="submitted && showSearchForm && term.trim() !== query" class="notice">当前展示上次查询结果，请重新查询以应用更改。</p>
    <p v-if="invalid" role="alert">{{ invalid }}</p>
    <p v-if="loading" role="status">正在核对授权范围内的记录…</p>
    <p v-for="warning in warnings" :key="warning" role="alert">{{ warning }}</p>
    <RouterLink v-if="issue" :to="'/issues/' + query">按此编号核对资料上传判定 →</RouterLink>
    <WorkspaceResources v-if="domain === 'channel' && canDiagnose" :key="scope" :workspace-id="scope" />
    <ProviderHealth v-if="domain === 'provider_health'" :locked-workspace-id="scope" />
    <QualityReport v-if="domain === 'quality' && canReadCosts" :key="scope"
      :evaluation-busy="evaluation?.loading ?? true" @evaluate="evaluation?.useRun($event)" />
    <EvaluationPanel ref="evaluation" v-if="domain === 'quality' && canDiagnose" :workspace-id="scope" />
    <Acquisition v-if="acquisition.result.value" :data="acquisition.result.value" :detail="!!query" />
    <People v-if="people.result.value" :data="people.result.value" />
    <Cases v-if="cases.result.value && canDiagnose" :data="cases.result.value" :query="query" @reload="reloadCase" />
    <Evidence v-if="evidence.result.value" :data="evidence.result.value" :domain="domain" />
    <AuditGovernance v-if="audit.result.value" :data="audit.result.value" :query="query" />
  </section>
</template>

<style>
.support{overflow-wrap:anywhere}
.support .title{margin:0}
.support .spread{justify-content:space-between;flex-wrap:wrap}
.support .subnav{gap:10px}
.support .subnav a[aria-current=page]{background:var(--wash);border-color:var(--accent);color:var(--accent)}
.support .lookup{width:min(100%,460px);display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px}
.support .lookup input,.support select{min-width:0;width:100%;border:1px solid #b4c4ce;border-radius:7px;padding:10px 12px;background:white}
.support fieldset{padding:0;border:0;min-width:0;margin:0}
.support .meta{row-gap:14px}
.support .evidence-line{border-top:1px solid var(--edge);padding-top:14px;margin-top:6px}
.support summary{cursor:pointer;font-weight:600;color:var(--accent)}
.support details[open]>summary{margin-bottom:12px}
.support .warn,.support [role=alert]{color:var(--alert)}
.support :is(a,.inline,dd,.field,.actions,.panel,details){min-width:0}
.support .actions{gap:16px}
@media(max-width:600px){.support .meta{grid-template-columns:minmax(0,1fr)}.support .title{display:grid;grid-template-columns:minmax(0,1fr);width:100%}}
</style>
