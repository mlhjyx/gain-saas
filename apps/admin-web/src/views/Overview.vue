<script setup lang="ts">
import { computed, ref } from 'vue';
import { Input as AInput } from 'ant-design-vue';
import { ArrowUpRight, CircleAlert, CircleCheck, Clock3, FileStack, Search, Wallet } from '@lucide/vue';
import { useRouter } from 'vue-router';
import { isId, time } from '../api/desk';
import { inspection, grant, companies, company, issues, scope, statusLabels, type Issue } from '../api/admin';

const router = useRouter();
const search = ref('');
const invalid = ref(false);
function findRequest() {
  const id = search.value.trim().toLowerCase();
  invalid.value = !isId(id);
  if (!invalid.value) void router.push('/issues/' + id);
}
const filter = ref<'all' | Issue['state']>('all');
const tabs = [
  { key: 'all', label: '全部' }, { key: 'blocked', label: '受阻' },
  { key: 'unknown', label: '待核实' }, { key: 'delayed', label: '同步延迟' },
  { key: 'verified', label: '已验证' },
] as const;
const matches = computed(() => {
  const keyword = search.value.trim().toLowerCase();
  return issues.value.filter(item => {
    if (inspection.value) return true;
    const c = company(item.workspace);
    return c && [item.id,item.title,item.source,c.name,c.customer,c.owner,c.id].some(x=>x.toLowerCase().includes(keyword));
  });
});
const filtered = computed(() => matches.value.filter(item => filter.value === 'all' || item.state === filter.value));
const unresolved = computed(() => issues.value.filter(x => x.state !== 'verified'));
const pendingCount = computed(() => new Set(unresolved.value.map(x => x.workspace)).size);
</script>

<template>
  <div class="title">
    <div>
      <h1>工作台</h1>
      <p v-if="inspection">{{ grant?.name }} · 最近 {{ issues.length }} 条资料上传拒绝记录 · {{ time(inspection.current.observedAt) }} 读取</p>
      <p v-else>当前有 <b>{{ unresolved.length }}</b> 个问题待处理，涉及 <b>{{ pendingCount }}</b> 个空间</p>
    </div>
    <form v-if="inspection" class="query" @submit.prevent="findRequest">
      <input v-model="search" data-testid="search" aria-label="上传请求号" placeholder="粘贴完整上传请求号" @input="invalid=false" />
      <button class="primary">查找原请求</button>
      <small v-if="invalid" role="alert">请粘贴完整的请求号，格式为 UUID。</small>
    </form>
    <AInput v-else v-model:value="search" data-testid="search" class="finder" allow-clear
      aria-label="搜索客户、空间或请求编号" placeholder="搜索客户、空间或请求编号">
      <template #prefix><Search :size="17" /></template>
    </AInput>
  </div>
  <div class="panel ledger">
    <header>
      <h2>{{ inspection ? '近期上传失败' : '问题队列' }}</h2>
      <RouterLink v-if="inspection" :to="'/customers/'+scope" data-testid="limits-link">查看空间用量与额度 →</RouterLink>
      <div v-else class="tabs" role="group" aria-label="按问题状态筛选">
        <button v-for="tab in tabs" :key="tab.key" :aria-pressed="filter === tab.key" @click="filter=tab.key">
          {{ tab.label }}<span>{{ tab.key === 'all' ? matches.length : matches.filter(x => x.state === tab.key).length }}</span>
        </button>
      </div>
    </header>
    <div v-if="!filtered.length" data-testid="empty" class="blank" role="status">
      <h2>当前范围没有匹配的问题</h2>
      <button v-if="!inspection" class="reset" @click="search='';filter='all'">清除筛选</button>
    </div>
    <template v-else>
      <div class="line caption" aria-hidden="true"><span>问题与请求</span><span>工作空间</span><span>业务来源</span><span>{{ inspection ? '当时判定' : '当前状态' }}</span><span>发生时间</span></div>
      <div v-for="item in filtered" :key="item.id" class="line entry">
        <RouterLink :to="'/issues/'+item.id" :data-testid="item.id" class="inline subject">
          <span class="glyph">
            <Wallet v-if="item.kind==='cost'" :size="18" />
            <CircleCheck v-else-if="item.state==='verified'" :size="18" />
            <Clock3 v-else-if="item.state==='delayed'" :size="18" />
            <CircleAlert v-else-if="item.kind==='missing'" :size="18" />
            <FileStack v-else :size="18" />
          </span>
          <span><strong>{{ item.title }}</strong><small class="code">{{ item.id }}</small></span>
        </RouterLink>
        <RouterLink class="workspace" :to="'/customers/'+item.workspace">{{ company(item.workspace)?.name }}</RouterLink>
        <span class="muted source">{{ item.source }}</span>
        <span class="flag" :class="item.state">{{ statusLabels[item.state] }}</span>
        <span class="muted time">{{ item.time }}</span>
        <ArrowUpRight class="open" :size="16" aria-hidden="true" />
      </div>
    </template>
    <footer>共 {{ filtered.length }} 条 · 仅展示当前授权范围内的记录</footer>
  </div>
  <section class="space-list" aria-label="客户与空间">
    <h2>客户与空间</h2>
    <div>
      <RouterLink v-for="c in companies.filter(x=>!scope || x.id===scope)" :key="c.id"
        class="panel workspace-card" :to="'/customers/'+c.id">
        <b>{{ c.name.slice(0,1) }}</b>
        <span><strong>{{ c.name }}</strong><small>{{ c.id }}</small></span>
        <span class="grow"></span>
        <span class="muted">{{ c.spaceUsed }} / {{ c.spaceLimit }} 份</span>
        <ArrowUpRight :size="16" />
      </RouterLink>
    </div>
  </section>
</template>

<style scoped>
.query{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;width:min(100%,440px)}
.query small{grid-column:1/-1;color:var(--alert)}
.subject span,.workspace-card span,.workspace-card strong,.workspace-card small{min-width:0;overflow-wrap:anywhere}
.workspace-card .muted{flex-shrink:0}
.finder{width:min(100%,360px);height:42px;border-radius:8px}
.finder :deep(.ant-input-prefix){margin-right:10px;color:var(--muted)}
header,.tabs,.tabs button,.workspace-card{display:flex;align-items:center}
header{padding:18px 24px;justify-content:space-between;gap:12px;flex-wrap:wrap}
.tabs{gap:3px;flex-wrap:wrap}.tabs button{gap:6px;font-size:13px;color:var(--muted);border-radius:6px;padding:6px 10px}
.tabs button:hover{background:var(--canvas)}
.tabs button[aria-pressed=true]{color:var(--accent);background:var(--wash);font-weight:600}
.tabs span{font-size:12px}
.line{display:grid;align-items:center;grid-template-columns:minmax(260px,2.2fr) minmax(140px,1.3fr) 1fr 1fr 109px 18px;gap:12px;padding:15px 24px;border-top:1px solid #e9eef2}
.caption{background:#f8fafb;color:var(--muted);font-size:12px;padding-block:10px}
.entry{position:relative}
.entry:hover,.entry:focus-within{background:#f5fbfa}
.subject{color:var(--ink);gap:14px}
.subject:hover{color:var(--accent);text-decoration:none}
.subject:after{content:'';position:absolute;inset:0}
.glyph,.workspace-card b{height:36px;width:36px;flex:none;display:grid;place-items:center;border-radius:9px;color:#3b6372;background:#edf3f6}
small{display:block;margin-top:2px;font-size:12px}.workspace{color:#365167;position:relative;justify-self:start}
.flag{justify-self:start}.open{color:#718498}
footer{border-top:1px solid var(--edge);color:var(--muted);font-size:12px;padding:12px 24px}
.reset{color:var(--accent);margin-top:12px}
.space-list{margin-top:28px}
.space-list>div{margin-top:12px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.workspace-card{padding:16px 20px;gap:12px;color:var(--ink)}
.workspace-card b{background:var(--wash);color:var(--accent)}
.workspace-card:hover{border-color:var(--accent);text-decoration:none}
@media(max-width:980px){.line{grid-template-columns:minmax(220px,2fr) 1.3fr 110px 60px 16px;padding-inline:16px}.source,.caption span:nth-child(3){display:none}.space-list>div{grid-template-columns:1fr}}
@media(max-width:700px){
  .query{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;width:min(100%,440px)}
.query small{grid-column:1/-1;color:var(--alert)}
.subject span,.workspace-card span,.workspace-card strong,.workspace-card small{min-width:0;overflow-wrap:anywhere}
.workspace-card .muted{flex-shrink:0}
.finder{width:100%}header{padding:14px}.tabs{gap:2px}.tabs button{padding:4px;gap:3px;font-size:12px}
  .caption,.open,.glyph{display:none}
  .entry{grid-template-columns:1fr auto;gap:8px;padding:15px}
  .flag{grid-area:1/2;justify-self:end}.workspace,.time{font-size:12px}.time{text-align:right}
  .workspace-card{padding:14px;gap:8px}.workspace-card .muted{font-size:12px}
}
</style>
