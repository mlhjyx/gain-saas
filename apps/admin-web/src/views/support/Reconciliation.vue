<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { isId } from '../../api/desk';
import { canDiagnose, canReadAudit, canReadCosts, link, money, useSupport, when,
  type Acquisition, type Results, type Ticket } from '../../api/support';

const props = defineProps<{initial:string}>();
const route = useRoute();
const router = useRouter();
const types = {case:'工单号',run:'任务运行号',request:'原请求号'};
type Lookup = keyof typeof types;
const by = route.query.by ?? 'case';
const validType = by === 'case' || by === 'run' || by === 'request';
const kind = ref<Lookup>(validType ? by : 'case');
const term = ref(props.initial);
const invalid = ref('');
const cases = useSupport<Results['cases']>();
const acquisition = useSupport<Results['acquisition']>();
const costs = useSupport<Results['cost-report']>();
const audit = useSupport<Results['audit']>();
const reads = [cases, acquisition, costs, audit];
const loading = computed(() => reads.some(read => read.pending.value));
const warnings = computed(() => [...new Set(reads.map(read => read.error.value).filter(Boolean))]);
const ticket = shallowRef<Ticket>();
const attempt = shallowRef<Acquisition>();
const applied = ref('');
const gap = ref('');
const clock = ref(Date.now());
const timer = window.setInterval(() => { clock.value = Date.now(); }, 1000);
onScopeDispose(() => window.clearInterval(timer));

const statuses: Record<string,string> = { FAILED:'失败', DONE:'完成', PARTIAL:'部分完成', CANCELLED:'已取消',
  RUNNING:'执行中', QUEUED:'排队中', PREFLIGHT:'执行前检查', NO_ATTEMPT:'未执行' };
const charges = {charged:'已计费',not_charged:'未计费',pending:'待核对',unknown:'未知'};
const states = {waiting:'跟进中',reviewed:'已复核',closed:'已关闭'};
const actions: Record<string,string> = {create:'登记跟进',link:'复用工单',review:'复查',transfer:'转派',reopen:'重新打开',close:'关闭工单'};
const charge = computed(() => attempt.value?.evidence.find(e => e.kind === 'cost' && e.source === 'billing'));
const report = computed(() => {
  const bill = costs.result.value;
  const a = attempt.value;
  if (!bill?.run || !a || bill.run.taskRunId !== a.taskRunId || bill.run.taskId !== a.taskId ||
    bill.run.planId !== a.planId || bill.run.engineRunId !== a.engineRunId) return null;
  return bill;
});
const current = computed(() => {
  const bill = report.value;
  return bill && !bill.truncated && Date.parse(bill.validUntil ?? '') > Math.max(clock.value, Date.parse(bill.asOf));
});
const history = computed(() => audit.result.value?.items ?? []);
const reference = computed(() => attempt.value?.taskRunId ?? attempt.value?.requestId);
const changed = computed(() => term.value.trim().toLowerCase() !== props.initial.toLowerCase() ||
  (canDiagnose.value && kind.value !== by));

function search() {
  const id = term.value.trim().toLowerCase();
  if (!isId(id)) { invalid.value = '请核对完整编号。'; return; }
  if (changed.value) {
    void router.push({path: link('payment', id), query: canDiagnose.value ? {by:kind.value} : {}});
  } else void read();
}

// The underlying search accepts several kinds of UUID. Never treat a match
// on a plan, member or a different kind of reference as the requested order.
async function read() {
  const id = props.initial.toLowerCase();
  if (!isId(id) || !validType || loading.value) return;
  for (const r of reads) r.reset();
  invalid.value = gap.value = '';
  ticket.value = attempt.value = undefined;
  applied.value = id;
  if (!canDiagnose.value) {
    if (canReadAudit.value) await audit.load('audit','',undefined,{originalId:id});
    return;
  }
  let runId = by === 'run' ? id : null;
  let requestId = by === 'request' ? id : null;
  if (by === 'case') {
    const result = await cases.load('cases',id);
    if (!result) return;
    const matches = result.cases.filter(t => t.id === id);
    if (result.hasMore || matches.length !== 1 || !matches[0]) {
      gap.value = '当前企业未查到唯一匹配的工单，请核对编号类型和企业。';
      return;
    }
    ticket.value = matches[0];
    runId = ticket.value.taskRunId;
    requestId = ticket.value.requestId;
  }
  const key = runId ?? requestId;
  if (!isId(key)) { gap.value = '工单缺少原始编号，扣费状态未知。'; return; }
  const data = await acquisition.load('acquisition',key);
  if (!data) return;
  const matches = data.items.filter(a => (!runId || a.taskRunId === runId) && (!requestId || a.requestId === requestId));
  const a = matches[0];
  if (data.truncated || matches.length !== 1 || !a || a.reason === 'conflict') {
    gap.value = '原单缺失、关联不唯一或回执冲突，扣费状态未知。请核对原运行号和请求号。';
    return;
  }
  attempt.value = a;
  // A case can predate the original request receipt. Its stored run ID stays stable.
  if (canReadAudit.value) void audit.load('audit','',undefined,{originalId:ticket.value?.id ?? a.taskRunId ?? key});
  if (canReadCosts.value && a.admission === 'accepted' && a.taskRunId && a.engineRunId && a.planId) {
    // The existing API requires a window but selects the entire run when given its ID.
    const to = new Date();
    await costs.load('cost-report','',undefined,{
      from:new Date(+to - 86400000).toISOString(),to:to.toISOString(),taskRunId:a.taskRunId,
    });
  }
}
if (props.initial && validType) void read();
else if (!validType) invalid.value = '请选择正确的编号类型。';
</script>

<template>
  <section class="stack reconcile" data-testid="reconciliation">
    <section class="panel pad stack">
      <h2>{{ canDiagnose ? '核对原单与扣费' : '查询原单审计' }}</h2>
      <form class="lookup-bill" @submit.prevent="search">
        <select v-if="canDiagnose" v-model="kind" aria-label="编号类型" data-testid="bill-kind">
          <option v-for="(label,key) in types" :key="key" :value="key">{{ label }}</option>
        </select>
        <input v-model="term" type="search" maxlength="36" aria-label="查账编号" data-testid="bill-id"
          :placeholder="canDiagnose ? '输入完整' + types[kind] : '工单号、任务运行号或请求号'" />
        <button class="primary" data-testid="bill-submit" :disabled="loading">{{ loading ? '核对中…' : '查询' }}</button>
      </form>
      <p v-if="invalid" role="alert">{{ invalid }}</p>
      <p v-if="applied && changed" class="notice">筛选条件已更改，请重新查询。</p>
      <p v-else-if="applied" class="code">{{ canDiagnose ? types[kind] : '原单编号' }} · {{ applied }}</p>
      <p>当前未接入支付订单和资金流水，客户实付、余额、充值、点数流水及退款结果未知。这里仅提供查询。</p>
    </section>
    <template v-if="applied && !changed">
      <p v-for="warning in warnings" :key="warning" role="alert">{{ warning }}</p>
      <p v-if="gap" class="notice" data-testid="bill-gap">{{ gap }}</p>
      <section v-if="ticket && canDiagnose" class="panel pad stack" data-testid="bill-case">
        <div class="inline spread">
          <h2>工单 · {{ states[ticket.state] }}</h2>
          <RouterLink :to="link('cases', ticket.id)">查看工单与交接记录 →</RouterLink>
        </div>
        <p>{{ ticket.reason === 'dispute' ? '费用争议 · ' : '' }}{{ ticket.nextStep }}</p>
        <small>工单状态只反映跟进进度，不能证明退款或退点成功。</small>
      </section>
      <section v-if="attempt && canDiagnose" class="panel pad stack" data-testid="bill-attempt">
        <div class="inline spread">
          <h2>原任务 · {{ statuses[attempt.status] ?? attempt.status }}</h2>
          <span v-if="attempt.evidence.some(e=>e.isolated) || ticket?.isolated" class="flag unknown">隔离演练</span>
        </div>
        <dl class="meta">
          <div><dt>计费判定</dt><dd data-testid="charge-decision">{{ charges[attempt.cost] }}</dd></div>
          <div><dt>原请求号</dt><dd class="code">{{ attempt.requestId ?? '未知' }}</dd></div>
          <div><dt>任务运行号</dt><dd class="code">{{ attempt.taskRunId ?? '未取得' }}</dd></div>
          <div><dt>任务编号</dt><dd class="code">{{ attempt.taskId }}</dd></div>
        </dl>
        <p v-if="charge" class="code">计费凭证 {{ charge.reference }} · 第 {{ charge.version }} 版 · {{ when(charge.at) }}</p>
        <p v-else>未取得计费凭证，无法判断客户是否被扣费。</p>
        <p v-if="attempt.cost === 'charged' && ['FAILED','CANCELLED','PARTIAL'].includes(attempt.status)" class="notice">
          任务未全部完成，已有计费记录。请核对客户交易原单与补偿约定，再判断是否需要退点。
        </p>
        <p v-else-if="attempt.cost === 'pending'">扣费结果仍待核对，请先查原请求，避免重复付款或重跑任务。</p>
        <p v-else-if="attempt.cost === 'charged'">计费凭证只确认计费状态，实际扣款金额仍需交易原单核对。</p>
        <div v-if="reference" class="actions">
          <RouterLink :to="link('acquisition',reference)">查看原任务 →</RouterLink>
          <RouterLink v-if="!ticket" :to="link('cases',reference) + (attempt.taskRunId ? '' : '?reference=request')">查看关联工单 →</RouterLink>
        </div>
      </section>
      <section v-if="attempt && canReadCosts && canDiagnose" class="panel pad stack" data-testid="bill-cost">
        <h2>供应商结算</h2>
        <p>这里列出已核对的供应商费用。客户实付金额需另查交易原单。</p>
        <p v-if="costs.pending.value" role="status">正在读取费用凭证…</p>
        <p v-else-if="report?.truncated">费用凭证超过核对上限，金额未知。</p>
        <p v-else-if="report?.entries.length && !current">费用凭证已过期或有效期不明，请重新查询。</p>
        <template v-else-if="report && current">
          <strong>{{ report.completeRun ? '本次运行已结算' : '已核对小计' }} · {{ report.totals.map(money).join(' · ') || '未知' }}</strong>
          <small v-if="!report.completeRun">凭证未覆盖整次运行，总额未知。</small>
          <div v-for="entry in report.entries" :key="entry.id" class="evidence-line">
            <span v-if="entry.isolated" class="flag unknown">隔离演练</span>
            <RouterLink :to="link('finance', entry.id)">{{ entry.id }} · 查看费用凭证 →</RouterLink>
            <p>{{ entry.reference }} · {{ entry.settled.map(money).join(' · ') }}</p>
          </div>
        </template>
        <p v-else>未取得可核算且与本次运行匹配的凭证，金额未知。</p>
      </section>
      <section v-if="canReadAudit && audit.result.value" class="panel pad stack" data-testid="bill-audit">
        <h2>原单经办记录</h2>
        <p v-if="!history.length">暂无与该编号直接关联的审计记录。</p>
        <div v-for="row in history" :key="row.source + row.id" class="evidence-line">
          <b>{{ actions[row.action] ?? row.action }}</b> · {{ when(row.createdAt) }}
          <p v-if="row.source === 'support' && row.reference">工单号 <span class="code">{{ row.reference }}</span></p>
          <small>经办人 {{ row.actorId }} · 审计编号 {{ row.id }}</small>
        </div>
        <small v-if="audit.result.value.truncated">仅列最近一页，请到空间操作审计按原单编号继续查询。</small>
      </section>
    </template>
  </section>
</template>

<style scoped>
.lookup-bill { display:flex; flex-wrap:wrap; align-items:center; gap:10px }
.lookup-bill input { min-width:0; flex:1 1 300px; padding:10px 12px; border:1px solid #b4c4ce; border-radius:7px }
.lookup-bill select { width:auto; max-width:100% }
.reconcile p { margin:0 }
.reconcile .code { overflow-wrap:anywhere }
</style>
