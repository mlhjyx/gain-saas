<script setup lang="ts">
import { computed } from 'vue';
import { canDiagnose, canReadCosts, money, when, type Domain, type Results } from '../../api/support';

const props = defineProps<{data: Results['evidence']; domain: Domain}>();
const groups = computed(() => [
  {title:'来源健康与数据日期', rows:props.data.sources, show:props.domain !== 'storage'},
  {title:'数据库清单', rows:props.data.databases, show:props.domain !== 'sources'},
  {title:'备份与恢复清单', rows:props.data.backups, show:props.domain !== 'sources'},
].filter(g=>g.show));
const labels = {healthy:'检测正常',degraded:'部分受限',failed:'失败',unknown:'待核实',verified:'已核验'};
const charges = {free:'已核免费',estimated:'仅估算',settled:'已结算',unknown:'未知'};
const seconds = (v:number|null) => v == null ? '未知' : v + ' 秒';
</script>

<template>
  <section class="stack" data-testid="evidence-list">
    <small>读取于 {{ when(data.asOf) }}{{ data.truncated ? ' · 仅显示部分记录，请缩小查询范围' : '' }}</small>
    <template v-if="canDiagnose && !['finance','model'].includes(domain)">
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
    <section v-if="canReadCosts && ['finance','model','search'].includes(domain)" class="panel pad stack" data-testid="charge-list">
      <h2>任务与费用凭证</h2>
      <p v-if="data.incomplete" class="warn">另有 {{ data.incomplete }} 份凭证未能核算，金额待核。</p>
      <p v-if="!data.costs.length">未取得可核算的费用凭证，无法判断是否收费。</p>
      <article v-for="row in data.costs" :key="row.id" class="stack evidence-line">
        <div><b>{{ row.label }}</b> <span v-if="row.isolated" class="flag unknown">隔离演练</span></div>
        <p>{{ when(row.observedAt) }} · {{ row.reference ?? '未取得凭证引用' }}</p>
        <dl class="meta">
          <div><dt>已核供应成本</dt><dd>{{ row.report.settled.map(money).join(' + ') || '未知' }}</dd></div>
          <div><dt>客户应收</dt><dd>{{ money(row.report.receivable) }}</dd></div>
          <div><dt>实际尝试 / 有效交付</dt><dd>{{ row.report.attemptCount }} / {{ row.report.deliveryCount }}</dd></div>
          <div><dt>未知费用次数 / 待核凭证</dt><dd>{{ row.report.unknownCount }} / {{ row.report.pendingCount }}</dd></div>
        </dl>
        <details>
          <summary>尝试明细 · {{ row.id }}</summary>
          <div v-for="entry in row.report.attempts" :key="entry.attemptId" class="evidence-line">
            <b>{{ entry.provider }} · {{ charges[entry.status] }}</b>
            <p>已核 {{ entry.settled.map(money).join(' + ') || '未知' }} · 估算 {{ money(entry.estimate) }}</p>
            <small class="code">{{ entry.attemptId }}</small>
          </div>
        </details>
      </article>
    </section>
  </section>
</template>
