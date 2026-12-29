<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { time } from '../../api/desk';
import { useOperationsRead } from '../../api/operations';

type Signal = boolean | null;
type Counts = { status: string; n: string }[];
interface Snapshot {
  engineReady: Signal;
  engineReachable: Signal;
  databaseReady: Signal;
  schemaReady: Signal;
  schedulerReady: Signal;
  deadDeliveries: number | null;
  providers: Counts;
  sources: Counts;
  fetches: Counts;
  failedFetches: { id: string; label: string | null; source_key: string; started_at: string }[];
  sanctions: {
    key: string;
    label: string;
    status: string;
    last_refreshed_at: string | null;
    last_fetch_status: string | null;
    record_count: number | null;
  }[];
  leases: { role: string; state: string; last_seen_at: string | null }[];
}
type Severity = 'CRITICAL' | 'WARN' | 'OK';
interface Alerts {
  checkedAt: string;
  counts: { critical: number; warn: number; ok: number };
  coverage: { successful: number; unavailable: boolean; atLimit: boolean };
  alerts: { code: string; title: string; severity: Severity; summary: string; remediation: string }[];
}
const {
  data: snapshot,
  error: summaryError,
  busy: loading,
  load: overview,
} = useOperationsRead<Snapshot>('/overview');
const { data: alerts, error: alertError, busy: checking, load: evaluate } = useOperationsRead<Alerts>('/alerts');
const signals = computed(() => [
  { title: '引擎连接', state: snapshot.value?.engineReachable },
  { title: '引擎就绪', state: snapshot.value?.engineReady },
  { title: '运营数据库', state: snapshot.value?.databaseReady },
  { title: '表结构检查', state: snapshot.value?.schemaReady },
  { title: '任务调度', state: snapshot.value?.schedulerReady },
]);
const groups = computed(() => [
  { title: '数据服务商', rows: snapshot.value?.providers },
  { title: '监控来源', rows: snapshot.value?.sources },
  { title: '近 24 小时抓取', rows: snapshot.value?.fetches },
]);
const severity = { CRITICAL: '严重', WARN: '需关注', OK: '已检查' };
function reload() {
  void overview();
  void evaluate();
}
onMounted(reload);
</script>

<template>
  <div class="stack" data-testid="operations-overview-view">
    <section class="panel pad stack">
      <div class="inline spread">
        <h2>平台运行概览</h2>
        <button
          class="small-button"
          type="button"
          :disabled="checking || loading"
          @click="reload"
          data-testid="overview-refresh"
        >
          重新检查
        </button>
      </div>
      <p v-if="loading" role="status">正在检查服务…</p>
      <p v-else-if="summaryError" role="alert">{{ summaryError }}</p>
      <template v-else-if="snapshot">
        <dl class="ops-grid" data-testid="overview-services">
          <div v-for="item of signals" :key="item.title">
            <dt>{{ item.title }}</dt>
            <dd :class="{ warn: item.state !== true }">
              {{ item.state === true ? '正常' : item.state === false ? '异常' : '暂不可知' }}
            </dd>
          </div>
          <div>
            <dt>投递失败待处理</dt>
            <dd :class="{ warn: snapshot.deadDeliveries !== 0 }">{{ snapshot.deadDeliveries ?? '暂不可知' }}</dd>
          </div>
        </dl>
        <dl class="ops-grid">
          <div v-for="group of groups" :key="group.title">
            <dt>{{ group.title }}</dt>
            <dd v-if="!group.rows?.length">没有可用统计</dd>
            <dd v-for="row of group.rows" :key="row.status">{{ row.status }} · {{ row.n }}</dd>
          </div>
        </dl>
      </template>
    </section>
    <section class="panel pad stack">
      <h2>告警与处置建议</h2>
      <p v-if="checking" role="status">正在读取告警…</p>
      <p v-else-if="alertError" role="alert">{{ alertError }}</p>
      <template v-else-if="alerts">
        <p data-testid="overview-alert-counts">
          {{ time(alerts.checkedAt) }} · 严重 {{ alerts.counts.critical }} · 需关注 {{ alerts.counts.warn }} · 已检查
          {{ alerts.counts.ok }}
        </p>
        <p>
          外发状态和积压抽样覆盖 {{ alerts.coverage.successful }} 家启用企业。<span v-if="alerts.coverage.atLimit"
            >已达抽样上限。</span
          >
        </p>
        <p v-if="alerts.coverage.unavailable || !alerts.coverage.successful" role="alert" class="warn">
          部分信号或企业样本不可用，无法判断全平台状态。
        </p>
        <article v-for="item of alerts.alerts" :key="item.code" class="ops-item" data-testid="overview-alert">
          <strong :class="{ warn: item.severity !== 'OK' }">{{ severity[item.severity] }} · {{ item.title }}</strong>
          <p>{{ item.summary }}</p>
          <p v-if="item.severity !== 'OK'">{{ item.remediation }}</p>
        </article>
      </template>
    </section>
    <template v-if="snapshot">
      <section class="panel pad stack">
        <div class="inline spread">
          <h2>最近抓取失败</h2>
          <RouterLink to="/operations/reports">查看来源记录</RouterLink>
        </div>
        <p v-if="!snapshot.failedFetches.length">没有可用的失败记录。</p>
        <p v-for="item of snapshot.failedFetches" :key="item.id" class="ops-item" data-testid="overview-failed-fetch">
          {{ item.label || item.source_key }} · {{ item.source_key }} · {{ time(item.started_at) }}
        </p>
      </section>
      <section class="panel pad stack">
        <h2>制裁名单同步</h2>
        <p v-if="!snapshot.sanctions.length">没有可用的同步记录。</p>
        <article v-for="row of snapshot.sanctions" :key="row.key" class="ops-item">
          <strong>{{ row.label || row.key }} · {{ row.status }}</strong>
          <p>
            {{ row.record_count ?? '未知' }} 条 · {{ row.last_fetch_status ?? '暂无抓取状态' }} ·
            {{ row.last_refreshed_at ? time(row.last_refreshed_at) : '暂无更新时间' }}
          </p>
        </article>
        <h2>运行进程心跳</h2>
        <p v-if="!snapshot.leases.length">没有可用的心跳记录。</p>
        <p v-for="row of snapshot.leases" :key="row.role" class="ops-item">
          {{ row.role }} · {{ row.state }} · {{ row.last_seen_at ? time(row.last_seen_at) : '未知' }}
        </p>
      </section>
    </template>
  </div>
</template>
