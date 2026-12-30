<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { canDiagnose, canReadCosts, money, when, type Domain, type Results } from '../../api/support';

const props = defineProps<{data: Results['evidence']; domain: Domain}>();
const groups = computed(() => [
  {title:'来源健康与数据日期', rows:props.data.sources, show:props.domain !== 'storage'},
  {title:'数据库清单', rows:props.data.databases, show:props.domain !== 'sources'},
  {title:'备份与恢复清单', rows:props.data.backups, show:props.domain !== 'sources'},
].filter(g=>g.show));
// An open finance panel must stop presenting a receipt as current when it expires.
const now = ref(Date.now());
const timer = window.setInterval(() => { now.value = Date.now(); }, 1000);
onUnmounted(() => window.clearInterval(timer));
const costs = computed(() => props.data.costs.map(row => {
  const { report } = row;
  const expiry = Date.parse(row.validUntil ?? '');
  const dated = Number.isFinite(expiry);
  const expired = dated && expiry <= Math.max(now.value, Date.parse(props.data.asOf));
  const estimated = report.estimatedCount ?? report.attempts.filter(item => item.status === 'estimated').length;
  const verified = row.status === 'verified' && dated && !expired && !!row.reference && !!row.observedAt &&
    estimated === 0 && report.unknownCount === 0 && report.pendingCount === 0 && !!report.receivable &&
    report.attemptCount === report.attempts.length &&
    report.attempts.every(item => item.status === 'settled' || item.status === 'free');
  const status = expired ? '已过期，待核' : !dated ? '有效期未知，待核' : verified ? '已核验' : '待核';
  return { row, status, verified, estimated, dated };
}));
const labels = {healthy:'检测正常',degraded:'部分受限',failed:'失败',unknown:'待核实',verified:'已核验'};
const charges = {free:'已核免费',estimated:'仅估算',settled:'已结算',unknown:'未知'};
const seconds = (v:number|null) => v == null ? '未知' : v + ' 秒';
</script>

<template>
  <section class="stack" data-testid="evidence-list">
    <small>读取于 {{ when(data.asOf) }}{{ data.truncated ? ' · 仅显示部分记录，请缩小查询范围' : '' }}</small>
    <template v-if="canDiagnose && !['finance','model','quality','billing'].includes(domain)">
      <section v-for="group in groups" :key="group.title" class="panel pad stack">
        <h2>{{ group.title }}</h2>
        <p v-if="!group.rows.length">当前范围未取得匹配记录，健康状态与覆盖范围待核。</p>
        <article v-for="row in group.rows" :key="row.id" class="evidence-line stack">
          <div class="inline spread">
            <b>{{ row.label }}</b>
            <span v-if="row.isolated" class="flag unknown">隔离演练</span>
            <span :class="['flag',row.status==='failed'?'blocked':row.status==='verified'?'verified':'unknown']">
              {{ row.reference && row.observedAt ? labels[row.status] ?? '待核实' : '缺少凭证' }}
            </span>
          </div>
          <dl class="meta">
            <div><dt>末次检查</dt><dd>{{ when(row.observedAt) }}</dd></div>
            <div><dt>数据或产物日期</dt><dd>{{ when(row.dataAt) }}</dd></div>
            <div><dt>负责人</dt><dd>{{ row.owner ?? '待核实' }}</dd></div>
            <div><dt>凭证有效期至</dt><dd>{{ when(row.validUntil) }}</dd></div>
            <div><dt>已覆盖</dt><dd>{{ row.coverage ?? '未知' }}</dd></div>
            <div><dt>未覆盖</dt><dd>{{ row.excluded ?? '未知' }}</dd></div>
          </dl>
          <p v-if="row.validUntil && Date.parse(row.validUntil)<=Date.now()" class="warn">凭证已过期，当前状态待复核。</p>
          <p v-if="!row.dataAt">缺少数据日期，无法确认新鲜度。</p>
          <details>
            <summary>凭证与恢复演练</summary>
            <dl class="meta">
              <div><dt>资源编号</dt><dd class="code">{{ row.id }}</dd></div>
              <div><dt>凭证引用</dt><dd class="code">{{ row.reference ?? '未取得' }}</dd></div>
              <div><dt>恢复结果</dt><dd>{{ row.recovery ?? '未知' }}</dd></div>
              <div><dt>演练时间</dt><dd>{{ when(row.drillAt) }}</dd></div>
              <div><dt>目标 / 实际耗时</dt><dd>{{ seconds(row.targetSeconds) }} / {{ seconds(row.actualSeconds) }}</dd></div>
              <div><dt>数据丢失窗口</dt><dd>{{ seconds(row.lossSeconds) }}</dd></div>
            </dl>
          </details>
        </article>
      </section>
    </template>
    <section v-if="canReadCosts && ['finance','model','quality','billing','search'].includes(domain)" class="panel pad stack" data-testid="charge-list">
      <h2>任务与费用凭证</h2>
      <p>供应成本是服务商费用。客户应收按合同计算，实际收款和退款需另查交易原单。</p>
      <p v-if="data.incomplete" class="warn">另有 {{ data.incomplete }} 份凭证未能核算，金额待核。</p>
      <p v-if="!data.costs.length">未取得可核算的费用凭证，无法判断是否收费。</p>
      <article v-for="{row,status,verified,estimated,dated} in costs" :key="row.id" class="stack evidence-line">
        <div class="inline spread">
          <b>{{ row.label }}</b>
          <span v-if="row.isolated" class="flag unknown">隔离演练</span>
          <span :class="['flag',verified ? 'verified' : 'unknown']" data-testid="cost-status">{{ status }}</span>
        </div>
        <p>读取于 {{ when(row.observedAt) }} · 凭证有效期至 {{ dated ? when(row.validUntil) : '未知' }}</p>
        <p>{{ row.reference ?? '未取得凭证引用' }}</p>
        <dl class="meta">
          <div><dt>{{ verified ? '已核供应成本' : '已记录的结算金额（待核）' }}</dt><dd>{{ row.report.settled.map(money).join(' + ') || '未知' }}</dd></div>
          <div><dt>{{ verified ? '客户应收' : '客户应收（待核）' }}</dt><dd>{{ money(row.report.receivable) }}</dd></div>
          <div><dt>实际尝试 / 去重交付编号</dt><dd>{{ row.report.attemptCount }} / {{ row.report.deliveryCount }}</dd></div>
          <div><dt>费用缺口</dt><dd>仅估算 {{ estimated }} 次 · 未知 {{ row.report.unknownCount }} 次 · 待核凭证 {{ row.report.pendingCount }} 份</dd></div>
        </dl>
        <details>
          <summary>尝试明细 · {{ row.id }}</summary>
          <div v-for="entry in row.report.attempts" :key="entry.attemptId" class="evidence-line">
            <b>{{ entry.provider }} · {{ charges[entry.status] }}</b>
            <p>结算记录 {{ entry.settled.map(money).join(' + ') || '未知' }} · 估算 {{ money(entry.estimate) }}</p>
            <small class="code">{{ entry.attemptId }}</small>
          </div>
        </details>
      </article>
    </section>
  </section>
</template>
