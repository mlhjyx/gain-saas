<script setup lang="ts">
import { ChevronRight, Search } from '@lucide/vue';
import { computed, ref, shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, isId, time } from '../../api/desk';
import { kinds, own, stages, tone, useIntake, validSummary, type Queue } from '../../api/intake';

const router = useRouter();
const route = useRoute();
const { request } = useIntake();
const applied = {
  stage: String(route.query.stage ?? ''), kind: String(route.query.kind ?? ''),
  q: String(route.query.q ?? '').trim().toLowerCase(), page: Number(route.query.page ?? 1),
};
const stage = ref(applied.stage);
const kind = ref(applied.kind);
const q = ref(applied.q);
const changed = computed(() => stage.value !== applied.stage || kind.value !== applied.kind || q.value !== applied.q);
const result = shallowRef<Queue>();
const loading = ref(false);
const error = ref('');

function submit(page = 1) {
  const query = { stage: stage.value || undefined, kind: kind.value || undefined, q: q.value.trim().toLowerCase() || undefined, page };
  if (router.resolve({ path: route.path, query }).fullPath === route.fullPath) void load();
  else void router.push({ path: route.path, query });
}
function clear() {
  stage.value = kind.value = q.value = '';
  submit();
}
async function load() {
  if (loading.value) return;
  const { stage, kind, q, page } = applied;
  if ((q && !isId(q)) || (stage && !Object.hasOwn(stages, stage)) || (kind && !Object.hasOwn(kinds, kind)) ||
    !Number.isSafeInteger(page) || page < 1 || page > 100000) {
    error.value = '筛选条件无效，请清空后重新查询。';
    return;
  }
  const params = new URLSearchParams({ page: String(page) });
  if (stage) params.set('stage', stage);
  if (kind) params.set('kind', kind);
  if (q) params.set('q', q);
  loading.value = true;
  error.value = '';
  result.value = undefined;
  try {
    const data = await request<Queue>('?' + params);
    if (!data || data.page !== page || data.pageSize !== 20 || !Number.isSafeInteger(data.total) || data.total < 0 ||
      !Array.isArray(data.items) || data.items.some(row => !validSummary(row) || (q && row.reference.toLowerCase() !== q) ||
        (stage && row.stage !== stage) || (kind && row.kind !== kind))) throw new Error();
    result.value = data;
  } catch (err) {
    error.value = err instanceof ApiError && err.status === 400 ? '请核对筛选条件和受理编号。' : '暂时无法读取核实申请，请刷新重试。';
  } finally {
    loading.value = false;
  }
}
void load();
</script>

<template>
  <section class="queue stack">
    <header>
      <h1>企业核实</h1>
      <p>按受理编号跟进申请。管理权须由两名不同的授权人员核实，通过后仍需单独办理开通。</p>
    </header>
    <section class="panel" :aria-busy="loading">
      <form class="query" @submit.prevent="submit()">
        <input v-model.trim="q" type="search" placeholder="完整受理编号" aria-label="受理编号" autocomplete="off"
          pattern="[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-4[a-fA-F0-9]{3}-[89aAbB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}" title="请填写完整受理编号" />
        <select v-model="stage" aria-label="申请状态">
          <option value="">全部状态</option>
          <option v-for="(label,key) in stages" :key="key" :value="key">{{ label }}</option>
        </select>
        <select v-model="kind" aria-label="管理权分类">
          <option value="">全部分类</option>
          <option v-for="(label,key) in kinds" :key="key" :value="key">{{ label }}</option>
        </select>
        <button class="primary inline" :disabled="loading"><Search :size="16" />查询</button>
        <button type="button" class="small-button" @click="clear">清空</button>
      </form>
      <p v-if="loading" class="blank" role="status">正在读取申请…</p>
      <p v-else-if="error" class="notice blocked" role="alert">{{ error }}</p>
      <template v-else-if="result">
        <p v-if="changed" class="notice" role="status">仍在显示上次查询结果。点击“查询”应用新条件。</p>
        <header class="actions"><h2>申请队列</h2><small role="status">共 {{ result.total }} 件</small></header>
        <p v-if="!result.items.length" class="blank" role="status">本页没有符合条件的申请。可清空筛选后重新查询。</p>
        <RouterLink v-for="item in result.items" :key="item.reference" class="rowlink" data-testid="application-row"
          :to="{ path:'/applications/' + item.reference, query:route.query }">
          <div>
            <div class="actions"><span class="flag" :class="tone(item.stage)">{{ stages[item.stage] }}</span>
              <b>{{ kinds[item.kind] }}</b><small>版本 {{ item.version }}</small></div>
            <div class="code">{{ item.reference }}</div>
            <small>经办人　{{ own(item) ? '本人' : item.handlerId || '未受理' }}</small>
          </div>
          <div class="dates"><small>提交于 {{ time(item.submittedAt) }}</small><small>更新于 {{ time(item.updatedAt) }}</small></div>
          <ChevronRight :size="16" />
        </RouterLink>
        <nav v-if="result.page > 1 || result.total > result.pageSize" class="actions" aria-label="申请分页">
          <button class="small-button" :disabled="changed || result.page <= 1" @click="submit(result.page - 1)">上一页</button>
          第 {{ result.page }} 页
          <button class="small-button" :disabled="changed || result.page >= 100000 || result.page * result.pageSize >= result.total" @click="submit(result.page + 1)">下一页</button>
        </nav>
      </template>
    </section>
  </section>
</template>

<style scoped>
.queue{overflow-wrap:anywhere;--gutter:22px}
h1,.code{margin-bottom:6px}
.code{margin-top:8px}
.query,.rowlink,.panel>header,nav{padding:16px var(--gutter)}
.query{display:grid;grid-template-columns:minmax(0,1fr) repeat(2, minmax(125px,16%)) auto auto;gap:10px}
select{border:1px solid #b4c4ce;border-radius:7px;background:white;min-width:0;padding:9px}
button{white-space:nowrap;justify-content:center}
.panel>header,nav{background:#f8fafb;border-top:1px solid var(--edge);padding-block:10px}
.rowlink{display:grid;grid-template-columns:minmax(0,1fr) auto auto}
.rowlink:hover{background:#f5fbfa;text-decoration:none}
.dates{display:grid;gap:6px}
nav{justify-content:flex-end}
@container(max-width:740px){
  .queue{--gutter:15px}.query{grid-template-columns:1fr 1fr}.query input{grid-column:1/-1}
  .rowlink{grid-template-columns:minmax(0,1fr) auto}.rowlink svg{grid-row:1/3;grid-column:2}
}
</style>
