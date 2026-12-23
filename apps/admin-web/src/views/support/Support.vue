<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { grant, scope } from '../../api/admin';
import { isId } from '../../api/desk';
import { allowed, canDiagnose, domains, link, useSupport, type Domain, type Results } from '../../api/support';
import Acquisition from './Acquisition.vue';
import Cases from './Cases.vue';
import Evidence from './Evidence.vue';
import People from './People.vue';

const route = useRoute();
const domain = String(route.params.domain) as Domain;
const start = String(route.params.id ?? '');
const authorized = computed(() => route.params.workspace === scope.value && Object.hasOwn(domains, domain)
  && allowed(domain) && (!start || isId(start) ||
    (['sources','storage','finance','model'].includes(domain) && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(start))));
const term = ref(start);
const query = ref('');
const submitted = ref(false);
const invalid = ref('');
const acquisition = useSupport<Results['acquisition']>();
const cases = useSupport<Results['cases']>();
const evidence = useSupport<Results['evidence']>();
const people = useSupport<Results['people']>();
const reads = [acquisition,cases,evidence,people];
const loading = computed(()=>reads.some(r=>r.pending.value));
const warnings = computed(()=>[...new Set(reads.map(r=>r.error.value).filter(Boolean))]);
const hint = computed(()=> {
  switch(domain) {
    case 'acquisition': return '任务、运行、计划、成员或请求编号';
    case 'cases': return '工单号、任务运行号或请求号';
    case 'rules': case 'people': return '成员编号、完整邮箱、空间名称或编号';
    case 'search': return canDiagnose.value ? '编号、用户邮箱、空间或资源名称' : '费用编号或凭证名称';
    default: return '编号、资源名称或凭证引用';
  }
});
const issue = computed(()=>query.value && isId(query.value) && canDiagnose.value && domain === 'search');
const gap = ['subscription','payment','channel'].includes(domain);

function search() {
  if (!authorized.value || gap || loading.value) return;
  const q = term.value.trim();
  if (q && ['cases','acquisition'].includes(domain) && !isId(q)) {
    invalid.value = '请核对完整的 UUID 编号。';return;
  }
  if (q.includes('@') && !canDiagnose.value) { invalid.value='请输入费用编号或凭证名称。';return; }
  if (!q && domain === 'search') { invalid.value='请输入查询条件。';return; }
  invalid.value = '';
  submitted.value = true;
  query.value = q;
  for (const read of reads) { read.result.value = undefined; read.error.value = ''; }
  const all = domain === 'search';
  if (canDiagnose.value) {
    if (domain==='acquisition' || (all && isId(q))) void acquisition.load('acquisition',q);
    if (domain==='cases' || (all && isId(q))) void cases.load('cases',q);
    if (all || domain==='people' || domain==='rules') void people.load('people',q);
  }
  if (['finance','model','sources','storage'].includes(domain) || (all && !q.includes('@'))) {
    void evidence.load('evidence',q);
  }
}
function reloadCase(id:string) {
  term.value=id;
  search();
}
if (domain !== 'search' || start) search();
</script>

<template>
  <section v-if="!authorized" class="panel blank" data-testid="denied">
    <h2>当前范围无法查看该记录</h2><RouterLink to="/">返回工作台</RouterLink>
  </section>
  <section v-else class="stack support">
    <div class="title">
      <div>
        <h1>{{ domain==='cases' ? '工单与审计' : domain==='acquisition' ? '获客问题诊断' : domains[domain] }}</h1>
        <p>{{ grant?.name }} · 仅查询当前授权空间</p>
      </div>
      <form v-if="!gap" class="lookup" role="search" @submit.prevent="search">
        <input type="search" :aria-label="hint" :placeholder="hint" v-model="term" maxlength="128" data-testid="lookup" />
        <button class="primary" :disabled="loading">查询</button>
      </form>
    </div>
    <section v-if="gap" class="panel pad stack">
      <template v-if="domain==='channel'">
        <h2>渠道执行凭证待接入</h2><p>现有销售汇总只能核对入站与归因，无法证明渠道已经发布或送达。</p>
        <RouterLink :to="link('acquisition')">查看空间销售汇总 →</RouterLink>
      </template>
      <template v-else>
        <h2>{{ domain==='subscription'?'合同与订阅凭证待接入':'交易与付款记录待接入' }}</h2>
        <p>从原任务可核对当时的权益或费用判定。客户付款及退款结果需要独立凭证。</p>
        <RouterLink :to="link('acquisition')">查看获客任务 →</RouterLink>
        <RouterLink v-if="domain==='subscription'" :to="'/customers/'+scope">核对空间资料权益 →</RouterLink>
      </template>
    </section>
    <p v-else-if="!submitted && domain==='search'" class="notice">
      {{ canDiagnose ? '可按完整编号查找成员、获客任务、工单、上传判定和资源凭证。使用邮箱时只查询成员。' : '按执行编号或凭证名称查询费用。' }}
    </p>
    <p v-if="submitted && term.trim() !== query" class="notice">当前展示上次查询结果，请重新查询以应用更改。</p>
    <p v-if="invalid"  role="alert">{{ invalid }}</p>
    <p v-if="loading" role="status">正在核对授权范围内的记录…</p>
    <p v-for="warning in warnings" :key="warning" role="alert">{{ warning }}</p>
    <RouterLink v-if="issue" :to="'/issues/'+query">按此编号核对资料上传判定 →</RouterLink>
    <Acquisition v-if="acquisition.result.value" :data="acquisition.result.value" :detail="!!query" />
    <People v-if="people.result.value" :data="people.result.value" :rules="domain==='rules'" />
    <Cases v-if="cases.result.value" :data="cases.result.value" :query="query" @reload="reloadCase" />
    <Evidence v-if="evidence.result.value" :data="evidence.result.value" :domain="domain" />
  </section>
</template>

<style>
.support{overflow-wrap:anywhere}
.support .title{margin:0}
.support .spread{justify-content:space-between;flex-wrap:wrap}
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
