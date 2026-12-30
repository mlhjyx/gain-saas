<script setup lang="ts">
import { computed } from 'vue';
import { isId } from '../../api/desk';
import { link, when, type Acquisition, type Results } from '../../api/support';

const props = defineProps<{data: Results['acquisition']; detail: boolean}>();
const reasons = {
  entitlement:'缺少权益', balance:'余额不足', permission:'成员权限不足', capacity:'技术额度不足',
  source_denied:'来源不许可', source_failed:'可用来源失效', dispatch_unknown:'派发结果待核',
  other_rejection:'其他受理限制', conflict:'证据冲突', unknown:'原因待核', none:'未见阻断',
};
const admissions = {accepted:'已受理', rejected:'未受理', unknown:'受理待核'};
const costs = {charged:'已计费', not_charged:'未计费', pending:'待核对', unknown:'未知'};
const refId = (row: Acquisition) => row.taskRunId ?? row.requestId;
const visible = (value: boolean | null) => value == null ? '未知' : value ? '已可见' : '未可见';
const rows = computed(() => props.data.items);
</script>

<template>
  <section class="stack" data-testid="acquisition">
    <div class="inline spread">
      <h2>获客任务 · {{ rows.length }}</h2>
      <small>{{ data.truncated ? '仅展示部分结果，请用编号缩小范围 · ' : '' }}{{ when(data.observedAt) }} 读取</small>
    </div>
    <p v-if="!rows.length" class="notice">当前范围未取得匹配的任务记录，无法据此确定是否受理。</p>
    <article v-for="item in rows" :key="item.taskRunId ?? item.requestId ?? item.taskId" class="panel pad stack">
      <div class="inline spread">
        <h2>{{ reasons[item.reason] ?? '原因待核' }}</h2>
        <span :class="['flag',item.admission==='rejected'?'blocked':item.admission==='unknown'?'unknown':'']">{{ admissions[item.admission] }}</span>
      </div>
      <p>{{ item.explanation }}</p>
      <dl class="meta">
        <div><dt>任务编号</dt><dd class="code">{{ item.taskId }}</dd></div>
        <div><dt>发起时间</dt><dd>{{ when(item.startedAt) }}</dd></div>
        <div><dt>费用判定</dt><dd>{{ costs[item.cost] ?? '未知' }}</dd></div>
        <div><dt>销售侧结果</dt><dd>{{ visible(item.salesVisible) }}</dd></div>
        <div><dt>责任人</dt><dd>{{ item.owner ?? '待确认' }}</dd></div>
        <div><dt>复查时间</dt><dd>{{ when(item.reviewAt) }}</dd></div>
      </dl>
      <div class="notice">
        <b>下一步</b><p>{{ item.next }}</p>
        <p v-if="item.admission==='unknown'||item.reason==='dispatch_unknown'">先查原请求回执，确认前不要重新派发。</p>
      </div>
      <details :open="detail">
        <summary>执行记录与证据（{{ item.evidence.length }}）</summary>
        <dl class="meta">
          <div><dt>计划编号</dt><dd class="code">{{ item.planId ?? '未知' }}</dd></div>
          <div><dt>成员编号</dt><dd class="code">{{ item.memberId ?? '未知' }}</dd></div>
          <div><dt>请求号</dt><dd class="code">{{ item.requestId ?? '未知' }}</dd></div>
          <div><dt>任务运行号</dt><dd class="code">{{ item.taskRunId ?? '未知' }}</dd></div>
          <div><dt>引擎执行号</dt><dd class="code">{{ item.engineRunId ?? '未知' }}</dd></div>
          <div><dt>状态 / 派发 / 尝试</dt><dd>{{ item.status }} / {{ item.dispatch ?? '未知' }} / {{ item.attempt ?? '未知' }}</dd></div>
          <div><dt>提前采纳 / 交付</dt><dd>{{ item.earlyAdopted ?? '未知' }} / {{ item.deliveries ?? '未知' }}</dd></div>
          <div><dt>采购项目 / 归因纠正</dt><dd>{{ item.projects ?? '未知' }} / {{ item.corrections ?? '未知' }}</dd></div>
          <div><dt>结束时间</dt><dd>{{ when(item.finishedAt) }}</dd></div>
        </dl>
        <p v-if="!item.evidence.length">未取得关联证据，恢复情况待核实。</p>
        <div v-for="(entry,index) in item.evidence" :key="index" class="evidence-line">
          <b>{{ entry.kind }} · {{ entry.source }}</b> <span v-if="entry.isolated" class="flag unknown">隔离样本</span>
          <p>{{ entry.version }} · {{ when(entry.at) }}</p><small class="code">{{ entry.reference }}</small>
        </div>
      </details>
      <div class="actions">
        <RouterLink v-if="!detail && isId(refId(item) ?? item.taskId)" :to="link('acquisition',refId(item) ?? item.taskId)">查看问题详情</RouterLink>
        <RouterLink v-if="isId(item.memberId)" :to="link('people',item.memberId)">核对成员</RouterLink>
        <RouterLink v-if="isId(refId(item))" data-testid="acquisition-reconcile"
          :to="{ path: link('payment',refId(item)), query: { by: item.taskRunId ? 'run' : 'request' } }">核对扣费与工单</RouterLink>
        <RouterLink v-if="isId(refId(item))" :to="link('cases',refId(item)) + (item.taskRunId ? '' : '?reference=request')">查看跟进与交接</RouterLink>
      </div>
    </article>
    <section class="panel pad stack">
      <h2>空间销售汇总</h2>
      <p>以下数字覆盖当前工作空间，不能归到某一次任务。纯入站不授予营销许可。</p>
      <dl v-if="data.sales" class="meta">
        <div><dt>纯入站</dt><dd>{{ data.sales.inboundOnly ?? '未知' }}</dd></div>
        <div><dt>同一买家多项采购</dt><dd>{{ data.sales.multiProjectBuyers ?? '未知' }}</dd></div>
        <div><dt>归因纠正</dt><dd>{{ data.sales.corrections ?? '未知' }}</dd></div>
      </dl>
      <p v-else>未取得空间销售记录。</p>
    </section>
  </section>
</template>
