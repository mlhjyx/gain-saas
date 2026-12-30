<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { canReadOperations } from '../../api/operations';
import { isId } from '../../api/desk';
import { canDiagnose, link, money, useSupport, when, type Results } from '../../api/support';

defineEmits<{evaluate:[run:string]}>();
defineProps<{evaluationBusy:boolean}>();
const calls = useSupport<Results['quality']>();
const costs = useSupport<Results['cost-report']>();
const tasks = useSupport<Results['acquisition']>();
const detailed = computed(() => canDiagnose.value && canReadOperations.value);
const date = (value:Date) => value.toISOString().slice(0,10);
const today = date(new Date());
const start = ref(today.slice(0,7) + '-01');
const end = ref(today);
const lookup = ref('');
const taskRun = ref('');
const applied = ref('');
const error = ref('');
const time = ref(Date.now());
const timer = window.setInterval(() => { time.value = Date.now(); },1000);
onUnmounted(() => window.clearInterval(timer));
const report = calls.result;
const bills = costs.result;
const mail = computed(() => report.value?.email);
const run = computed(() => report.value?.run ?? bills.value?.run);
const outcomes = computed(() => report.value?.outcomes);
const engineRun = computed(() => report.value?.engine?.run);
const scopeModels = computed(() => run.value ? engineRun.value?.models : report.value?.engine?.models);
const expired = computed(() => bills.value?.validUntil && Date.parse(bills.value.validUntil) <=
  Math.max(time.value, Date.parse(bills.value.asOf)));
const perDelivery = computed(() => {
  const cost = bills.value;
  const buyerCount = report.value?.effectiveBuyers;
  if (!buyerCount || !cost?.completeRun || !report.value?.finished || !cost.run || !report.value.run || cost.truncated || cost.incomplete ||
    cost.unbound || expired.value || !cost.totals.length ||
    cost.run.taskRunId !== report.value.run.taskRunId || cost.run.engineRunId !== report.value.run.engineRunId ||
    cost.run.taskId !== report.value.run.taskId || cost.run.planId !== report.value.run.planId) return null;
  // Add six decimal places before dividing and round once, in integer units.
  const count = BigInt(buyerCount);
  return cost.totals.map(value => {
    const units = (BigInt(value.units) * 1000000n + count / 2n) / count;
    return money({...value, scale:value.scale+6, units:units.toString()}).replace(/(\.\d{2,}?)0+$/, "$1");
  }).join(' · ');
});
const busy = computed(() => calls.pending.value || costs.pending.value);
const options = computed(() => tasks.result.value?.items.filter(a => a.taskRunId && a.planId && a.engineRunId && a.admission === 'accepted') ?? []);
const reasons: Record<string,string> = { MISSING_SEND_EVIDENCE:'交接未确认', MISSING_EVENT_ATTRIBUTION:'退信归属不全', NO_ELIGIBLE_SENDS:'无合格发送', INVALID_COUNTS:'计数待核' };
function usd(value:string|null,scale:number) {
  if (value == null) return '未知';
  const [whole, fraction=''] = value.split('.');
  const units = (whole + fraction).replace(/^0+(?=\d)/,'');
  return money({currency:'USD',units,scale:scale+fraction.length}).replace(/(\.\d{2,}?)0+$/,'$1');
}
function rate(n:string,d:string) {
  if (BigInt(d) === 0n || BigInt(n) > BigInt(d)) return '未知';
  return (Number(n) / Number(d) * 100).toFixed(2) + '%';
}
function find() {
  const q = lookup.value.trim();
  if (q && !isId(q)) { error.value = '请输入完整任务或运行编号。'; return; }
  error.value = '';
  taskRun.value = '';
  void tasks.load('acquisition',q);
}
function refresh() {
  // The bridge uses the complete selected run. Disabled date fields belong
  // only to workspace mode and must not invalidate a run lookup.
  const runDate = date(new Date());
  const from = new Date((taskRun.value ? runDate : start.value) + 'T00:00:00Z');
  const to = new Date((taskRun.value ? runDate : end.value) + 'T00:00:00Z');
  to.setUTCDate(to.getUTCDate()+1);
  if (!Number.isFinite(+from) || !Number.isFinite(+to) || to <= from || +to - +from > 366*86400000 || (!taskRun.value && end.value > runDate)) {
    error.value = '请选择截至今天、最多 366 天的日期范围。'; return;
  }
  error.value = '';
  const params = {from:from.toISOString(),to:to.toISOString(),taskRunId:taskRun.value};
  applied.value = taskRun.value ? '单次运行 · 全程及后续反馈 · ' + taskRun.value : start.value + ' 至 ' + end.value + '（UTC，含首尾日）';
  void costs.load('cost-report','',undefined,params);
  if (detailed.value) void calls.load('quality','',undefined,params);
}
function preset(month:boolean) {
  end.value = date(new Date());
  start.value = month ? end.value.slice(0,7)+'-01' : end.value;
  taskRun.value = '';
  refresh();
}
if (canDiagnose.value) find();
refresh();
</script>

<template>
  <section class="panel pad stack quality-report" data-testid="quality-report">
    <div class="inline spread">
      <h2>获客用量与效果</h2>
      <div class="actions">
        <button class="small-button" @click="preset(false)">今天</button>
        <button class="small-button" @click="preset(true)">本月</button>
      </div>
    </div>
    <form class="actions" @submit.prevent="refresh">
      <label>开始日期<input v-model="start" type="date" required :disabled="!!taskRun" /></label>
      <label>结束日期<input v-model="end" type="date" required :disabled="!!taskRun" /></label>
      <label v-if="canDiagnose">统计范围
        <select v-model="taskRun" data-testid="quality-run">
          <option value="">企业区间</option>
          <option v-for="a in options" :key="a.taskRunId!" :value="a.taskRunId!">
            第 {{ a.attempt }} 次 · {{ a.status }} · {{ a.taskId }} · {{ a.taskRunId }}
          </option>
        </select>
      </label>
      <button class="primary" :disabled="busy" data-testid="quality-refresh">查看报表</button>
    </form>
    <form v-if="canDiagnose" class="lookup" @submit.prevent="find">
      <input v-model="lookup" placeholder="任务或运行编号，留空查最近" aria-label="定位获客任务" maxlength="36" />
      <button class="small-button" :disabled="tasks.pending.value">查找运行</button>
    </form>
    <small v-if="tasks.result.value">可选 {{ options.length }} 次已确认运行{{ tasks.result.value.truncated ? '，仅显示最近 20 项，请按编号查询' : '' }}。选好运行后点“查看报表”。</small>
    <p v-if="error || tasks.error.value" role="alert">{{ error || tasks.error.value }}</p>
    <p class="notice" data-testid="quality-applied">{{ applied }}</p>
    <p v-if="busy" role="status">正在核对凭证与业务记录…</p>
    <p v-for="message in new Set([costs.error.value,calls.error.value].filter(Boolean))" :key="message" role="alert">{{ message }}</p>
    <div v-if="run" class="stack">
      <div>获客任务 <RouterLink :to="link('acquisition',run.taskRunId)">{{ run.taskId }} · 核对受理与交付 →</RouterLink></div>
      <div>引擎运行 {{ run.engineRunId }}</div>
      <button v-if="engineRun?.status === 'bound'" class="small-button" :disabled="evaluationBusy" @click="$emit('evaluate',run.engineRunId)">{{ evaluationBusy ? '正在读取评估数据…' : '用这次运行核对人工标注' }}</button>
    </div>
    <section v-if="bills" class="stack" data-testid="quality-costs">
      <h3>供应商已结算小计</h3>
      <p v-if="expired" role="alert">有凭证已过期，请重新查询。</p>
      <template v-else>
        <strong class="amount">{{ bills.totals.map(money).join(' · ') || '未知' }}</strong>
        <small>{{ bills.run ? '仅计明确关联本次运行的费用' : '按凭证数据日期统计' }}，已核 {{ bills.entries.length }} 份。估算、合同应收和客户点数均不计入。未取得完整账单时，总成本未知。</small>
        <p v-if="bills.truncated" class="notice">企业凭证超过核对上限，无法排除跨单重复，未出小计。</p>
        <p v-else-if="bills.incomplete || bills.undated || bills.unbound" class="notice">未计入 · 待核 {{ bills.incomplete }} 份，日期不明 {{ bills.undated }} 份，缺少运行关联 {{ bills.unbound }} 份。</p>
        <details v-for="b in bills.entries" :key="b.id" class="evidence-line">
          <summary>{{ b.isolated ? '隔离演练 · ' : '' }}{{ b.id }} · {{ b.settled.map(money).join(' · ') }}</summary>
          <p>凭证 {{ b.reference }} · 数据日期 {{ when(b.dataAt) }}</p>
          <p v-for="a in b.attempts" :key="a.id">{{ a.provider }} · {{ a.id }} · {{ a.amounts.map(money).join(' + ') }}</p>
        </details>
      </template>
    </section>
    <template v-if="report">
      <p v-if="!report.engine" class="notice">引擎记录暂时不可用，模型和来源用量未知。</p>
      <p v-else-if="engineRun?.status === 'binding_unconfirmed'" class="notice">引擎未确认任务与运行的对应关系，用量和结果待核。</p>
      <template v-else>
        <h3>模型调用</h3>
        <p v-if="report.engine.pendingModelCalls !== '0'" class="notice">另有 {{ report.engine.pendingModelCalls }} 次模型调用已授权，尚未取得用量记录，费用未知。</p>
        <p v-if="run && engineRun?.ambiguousModelTraces && engineRun.ambiguousModelTraces !== '0'" class="notice">有 {{ engineRun.ambiguousModelTraces }} 条调用归属冲突，未计入本次运行。</p>
        <small>按原币种列出供应商上报和估算。其余美元记录单列待核，不能与账单相加。空值为未知。</small>
        <p v-if="!scopeModels?.rows.length">没有可归属的模型记录，费用未知。</p>
        <div v-else class="scroll">
          <table data-testid="quality-models"><thead><tr><th>业务 / 操作</th><th>服务商 / 模型</th><th>调用</th><th>输入 / 输出词元</th><th>上报</th><th>估算</th><th>待核（美元）</th><th>已核零额</th><th>缺金额</th></tr></thead>
          <tbody><tr v-for="(m,i) in scopeModels.rows" :key="i"><td>{{ m.task ?? '未知' }} / {{ m.operation ?? '未知' }}</td><td>{{ m.provider ?? '未知' }} / {{ m.model ?? '未知' }}</td><td>{{ m.calls }}</td><td>{{ m.inputTokens ?? '未知' }} / {{ m.outputTokens ?? '未知' }}</td><td>{{ m.reportedCharges.map(money).join(' · ') || '—' }}</td><td>{{ m.estimatedCharges.map(money).join(' · ') || '—' }}</td><td>{{ m.unclassifiedUsd ?? '—' }}</td><td>{{ m.confirmedZeroCalls }}</td><td>{{ m.missingCostCalls }}</td></tr></tbody></table>
        </div>
        <small v-if="scopeModels?.rows.some(m => m.chargesTruncated)">金额仅列前 16 种货币。</small>
        <small v-if="scopeModels?.truncated">仅列调用最多的 100 组。</small>
        <template v-if="engineRun">
          <h3>数据接口与来源质量</h3>
          <small v-if="!run">接口操作按授权时间，来源查询按回执时间。数据可能重叠，不能直接相加。</small>
          <article v-for="(op,i) in engineRun.dataOperations" :key="i" class="evidence-line">
            <b>{{ op.provider ?? '未知服务商' }} · {{ op.action ?? '未知操作' }} · 授权调用 {{ op.operations }} 次</b>
            <p>上报 {{ op.reportedCharges.map(money).join(' · ') || '—' }} · 估算 {{ op.estimatedCharges.map(money).join(' · ') || '—' }} · 已核零额 {{ op.confirmedZeroOperations }} 次 · 缺金额 {{ op.missingCostOperations }} 次</p>
            <small v-if="op.chargesTruncated">金额仅列前 16 种货币。</small>
          </article>
          <small v-if="engineRun.dataOperationsTruncated">仅显示前 100 组接口操作。</small>
          <p v-if="!engineRun.sources?.length">缺少查询回执，用量及重复率未知。</p>
          <article v-for="s in engineRun.sources" :key="s.sourceClass" class="evidence-line stack" data-testid="quality-source">
            <b>{{ s.sourceClass }} · {{ s.providers.join('、') || '服务商未知' }}{{ s.providersTruncated ? '（仅列前 16 项）' : '' }}</b>
            <p>查询 {{ s.queries }} 次 · 计量 {{ s.usageQuantity }} · 记录费用（可能含估算）{{ usd(s.recordedCostCents,2) }}</p>
            <p>接收率 {{ rate(s.acceptedCount,s.recordCount) }}（{{ s.acceptedCount }} / {{ s.recordCount }}） · 重复率 {{ rate(s.duplicateCount,s.recordCount) }}（{{ s.duplicateCount }} / {{ s.recordCount }}） · 隔离 {{ s.quarantinedCount }} · 拒绝 {{ s.rejectedCount }}</p>
          </article>
          <small>按每笔查询的原始记录数计算。接收只表示记录通过入库检查，不能据此认定买家合格。</small>
          <p v-if="engineRun.sourcesTruncated">仅显示前 100 组来源。</p>
        </template>
        <template v-if="run && engineRun?.status === 'bound'">
          <p v-if="!engineRun.sourceYields?.length">缺少新增合格企业归因，单家数据成本未知。</p>
          <article v-for="y in engineRun.sourceYields" :key="y.provider" class="evidence-line" data-testid="quality-yield">
            <b>{{ y.provider }} · 新增合格 {{ y.newQualifiedCount }} 家</b>
            <p>新增合格企业的来源数据成本 （可能含估算）{{ usd(y.observedCostMicrousd,6) }} · 每家 {{ usd(y.costPerNewQualifiedMicrousd,6) }}</p>
          </article>
          <small v-if="engineRun.sourceYields?.length">新增合格按本次首次引入且被判匹配的企业去重，每家数据成本为该来源已归属金额除以新增合格数。未计模型和联系人补充费用。</small>
          <p v-if="engineRun.sourceYieldsTruncated">新增合格归因仅显示前 100 组。</p>
          <h3>交付与后续邮件</h3>
          <dl class="meta" data-testid="quality-outcomes">
            <div><dt>有效买家（实际交给销售）</dt><dd>{{ report.effectiveBuyers ?? '未知' }}</dd></div>
            <div><dt>邮件服务器接收 / 硬拒</dt><dd>{{ outcomes?.smtpAccepted ?? '未知' }} / {{ outcomes?.smtpHardRejected ?? '未知' }}</dd></div>
            <div><dt>收到硬退信 / 人工回复的原发送数</dt><dd>{{ outcomes?.attributedHardBounces ?? '未知' }} / {{ outcomes?.observedHumanReplies ?? '未知' }}</dd></div>
          </dl>
          <p data-testid="cost-per-delivery">每个有效买家的成本 {{ perDelivery ?? '未知' }}</p>
          <small>本次完整结算费用 ÷ 销售已收到的去重企业数。同一家交付多次只计一家。</small>
          <p v-if="!report.effectiveBuyers">销售可见或交付归属证据不足，有效买家数待核。</p>
          <p v-if="!bills?.completeRun || !report.finished || expired">整次运行尚未完成核账，已结算小计不能代表完整成本。</p>
          <small>邮件按能关联交付的原发送单去重。实际送达和有效回复仍未知。</small>
        </template>
      </template>
      <section v-if="!report.run" class="stack" data-testid="quality-mail">
        <h3>企业邮件反馈</h3>
        <p v-if="!mail">未取得邮件统计，退信率未知。</p>
        <template v-else>
          <p>合格交接 {{ mail.eligibleSent }} 封 · 硬退信率
            <b v-if="mail.hardBounce.value !== null">{{ (mail.hardBounce.value*100).toFixed(2) }}%（{{ mail.hardBounce.numerator }} / {{ mail.hardBounce.denominator }}）</b>
            <b v-else>未知（{{ reasons[mail.hardBounce.reason ?? ''] ?? '待核' }}）</b>
          </p>
          <small>同一期间的硬拒和可归属硬退信，除以合格交接与硬拒之和。原始回信事件 {{ mail.replies }} 条，实际送达与有效回复率未知。{{ mail.definition }}</small>
        </template>
      </section>
    </template>
  </section>
</template>

<style scoped>
.quality-report { min-width:0; }
.quality-report label {display:grid;gap:5px;max-width:100%;min-width:0;flex:1 1 150px}
.quality-report .actions {align-items:end;flex-wrap:wrap}
.quality-report input {padding:9px;border-radius:7px;border:1px solid #b4c4ce}
.quality-report h3,.quality-report p {margin:0}
.amount {font-size:1.45rem;font-variant-numeric:tabular-nums}
.scroll {overflow-x:auto}
table {width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}
th,td {padding:10px 12px;white-space:nowrap;border-bottom:1px solid #dce4e9}
</style>
