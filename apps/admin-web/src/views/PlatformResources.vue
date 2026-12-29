<script setup lang="ts">
import { canReadOperations } from '../api/operations';
import { Activity, Database, Radio, CalendarClock, ListChecks } from '@lucide/vue';
import { onMounted, ref, shallowRef } from 'vue';
import { useRoute } from 'vue-router';
import { canManageResources, canReadResources, resourceError, useResourceApi } from '../api/resources';
import { time } from '../api/desk';
import ChannelPanel from './resources/ChannelPanel.vue';
import MonitoredSources from './resources/MonitoredSources.vue';
import ProviderPanel from './resources/ProviderPanel.vue';
import SchedulePanel from './resources/SchedulePanel.vue';

const section = String(useRoute().params.section);
const sections = [
  { id:'providers', title:'数据源', icon:Database },
  { id:'channels', title:'渠道与复核', icon:ListChecks },
  { id:'sources', title:'监控源', icon:Radio },
  { id:'schedules', title:'定时任务', icon:CalendarClock },
  { id:'runtime', title:'渠道运行状态', icon:Activity },
];
interface Health { enabled: boolean; ready: boolean; degradedReasons: string[] }
interface Runtime {
  checkedAt: string;
  ready: boolean;
  worker: { state: string; liveProcesses: number; lastHeartbeatAt: string|null };
  schema: { state: string };
  publishing: Health;
  personalWhatsApp: Health;
  overallOldestPendingAt: string|null;
  degradedReasons: string[];
}
const api = useResourceApi();
const summary = shallowRef<Runtime>();
const busy = ref(false);
const failure = ref('');
const condition = (health: Health) => health.ready ? '正常' : health.enabled === false ? '未启用' : '需核对';
async function inspectRuntime() {
  if (!api.active() || busy.value) return;
  failure.value = '';
  summary.value = undefined;
  busy.value = true;
  try {
    const data = await api.request<Runtime>('/channel-runtime/summary');
    if (!data?.worker || !data.schema || !data.publishing || !data.personalWhatsApp ||
        !Array.isArray(data.degradedReasons) || typeof data.ready !== 'boolean') throw new Error('Invalid runtime');
    if (api.active()) summary.value = data;
  } catch (error) {
    if (api.active()) failure.value = resourceError(error);
  } finally {
    busy.value = false;
  }
}
onMounted(() => { if (section === 'runtime') void inspectRuntime(); });
</script>

<template>
  <section v-if="canReadResources" class="stack resource-hub" data-testid="resource-hub">
    <header class="stack resource-heading">
      <div class="resource-title"><h1>数据源与渠道运维</h1><span class="flag unknown">平台全局</span></div>
      <p>{{ canManageResources ? '设置变更影响使用该资源的所有企业。' : '可查看平台运行状态，只有平台超级管理员能更改全局设置。' }}单家企业的任务请到对应企业的“任务与渠道诊断”复核。</p>
      <nav aria-label="平台来源与渠道">
        <RouterLink v-for="entry in sections" :key="entry.id" :to="'/resources/' + entry.id"
          :aria-current="entry.id === section ? 'page' : undefined" :data-testid="'resources-' + entry.id">
          <component :is="entry.icon" :size="16" aria-hidden="true" />{{ entry.title }}
        </RouterLink>
        <RouterLink v-if="canReadOperations" to="/operations/reports" data-testid="resources-reports">来源记录与导出</RouterLink>
      </nav>
    </header>
    <ProviderPanel v-if="section === 'providers'" />
    <MonitoredSources v-else-if="section === 'sources'" />
    <ChannelPanel v-else-if="section === 'channels'" />
    <SchedulePanel v-else-if="section === 'schedules'" />
    <section v-else-if="section === 'runtime'" class="panel pad stack" data-testid="channel-runtime">
      <div class="resource-title">
        <h2>平台渠道运行状态</h2>
        <button class="small-button" type="button" :disabled="busy" @click="inspectRuntime">重新读取</button>
      </div>
      <p v-if="busy" role="status">正在核对运行记录…</p>
      <p v-if="failure" role="alert">{{ failure }}</p>
      <template v-if="summary">
        <p>核对时间 {{ time(summary.checkedAt) }} · {{ summary.ready ? '运行条件齐备' : '部分运行条件需核对' }}</p>
        <dl class="runtime-fields">
          <div><dt>内容发布</dt><dd>{{ condition(summary.publishing) }}</dd></div>
          <div><dt>个人 WhatsApp</dt><dd>{{ condition(summary.personalWhatsApp) }}</dd></div>
          <div><dt>在线处理进程</dt><dd>{{ summary.worker.liveProcesses ?? '未知' }}</dd></div>
          <div><dt>最近心跳</dt><dd>{{ summary.worker.lastHeartbeatAt ? time(summary.worker.lastHeartbeatAt) : '暂无记录' }}</dd></div>
          <div><dt>最早待处理时间</dt><dd>{{ summary.overallOldestPendingAt ? time(summary.overallOldestPendingAt) : '暂无记录' }}</dd></div>
        </dl>
        <details v-if="summary.degradedReasons.length">
          <summary>查看异常原因编号（{{ summary.degradedReasons.length }}）</summary>
          <p v-for="reason in summary.degradedReasons" :key="reason" class="code">{{ reason }}</p>
        </details>
        <p>运行条件只反映服务状态。确认某笔任务是否成功，请到对应企业核对任务编号。</p>
      </template>
    </section>
  </section>
</template>

<style scoped>
.resource-hub { min-width:0; overflow-wrap:anywhere; }
.resource-heading { gap:12px; }
.resource-heading p, dt { color:var(--muted, #566477); }
.resource-title, nav, nav a { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
nav { gap:6px; border-bottom:1px solid var(--line, #dde4ea); padding-bottom:8px; }
nav a { padding:9px 12px; border-radius:6px; color:inherit; text-decoration:none; font-weight:600; gap:6px; }
nav a:hover, nav a[aria-current="page"] { color:#184f56; background:#e0f1f0; }
.runtime-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr)); gap:18px; }
dd { margin:5px 0 0; font-weight:600; }
</style>
