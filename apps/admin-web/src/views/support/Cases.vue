<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { activeUserId } from '../../api/admin';
import { isId } from '../../api/desk';
import { link, useSupport, when, type Results, type Ticket } from '../../api/support';

const props = defineProps<{ data: Results['cases']; query: string }>();
const emit = defineEmits<{ reload: [id: string] }>();
const reasons = {customer:'等客户反馈',supplier:'等供应商回复',handoff:'跨岗位交接',dispute:'费用争议',unknown:'结果未知'};
const states = {waiting:'跟进中',reviewed:'已复核',closed:'已关闭'};
const verbs = {create:'登记跟进',link:'复用工单',transfer:'转派',review:'复查',close:'确认关闭',reopen:'重新打开'};
type Action = Exclude<keyof typeof verbs, 'link'>;
const selection = ref<{action:Action; ticket?:Ticket}>();
const reason = ref<keyof typeof reasons>('unknown');
const ownerId = ref('');
const nextStep = ref('');
const reviewAt = ref('');
const kind = ref(useRoute().query.reference === 'request' ? 'requestId' : 'taskRunId');
const { pending,error,load } = useSupport<{id:string}>();
const owner = (id:string) => props.data.owners.find(o=>o.id===id);
const availableOwners = computed(() => selection.value?.ticket?.ownerActive === false
  ? props.data.owners.filter(o => o.id === activeUserId.value) : props.data.owners);
const expires = computed(()=>owner(ownerId.value)?.expiresAt);
function start(action: Action, ticket?: Ticket) {
  selection.value = {action, ticket};
  ownerId.value = ticket && !ticket.ownerActive ? activeUserId.value ?? '' : ticket?.ownerId ?? '';
  reviewAt.value = nextStep.value = error.value = '';
}
async function submit() {
  if (!selection.value || pending.value) return;
  const {ticket,action} = selection.value;
  if (action === 'close' && (!ticket?.canClose || ticket.isolated !== false)) return;
  const fields: Record<string, unknown> = ticket
    ? { action, version:ticket.version }
    : { [kind.value]:props.query, reason:reason.value };
  if (action !== 'close') {
    const when = new Date(reviewAt.value);
    if (!(when.getTime()>Date.now()) || !expires.value || when.getTime()>=Date.parse(expires.value)) {
      error.value='请选择当前时间之后、责任人授权到期前的复查时间。';return;
    }
    fields.nextStep=nextStep.value.trim();
    fields.reviewAt=when.toISOString();
    if (action !== 'review') fields.ownerId = ownerId.value;
  }
  const saved = await load(ticket ? `cases/${ticket.id}` : 'cases','',fields);
  if (saved && isId(saved.id)) emit('reload',saved.id);
}
</script>

<template>
  <section class="stack" data-testid="cases">
    <p>可当场解释的问题无需开单。需要等待、交接或核对争议时，先查原运行号或请求号，复用已有工单。</p>
    <p v-if="data.hasMore">仅列出部分记录，请按编号查询。</p>
    <div v-if="!data.cases.length" class="panel pad stack">
      <p>当前范围未查到匹配的工单。</p>
      <button v-if="isId(query) && !selection" class="small-button" @click="start('create')">登记跟进</button>
    </div>
    <article v-for="row in data.cases" :key="row.id" class="panel pad stack">
      <div class="inline spread"><h2>{{ reasons[row.reason] }}</h2><span class="flag">{{ states[row.state] }}</span></div>
      <p v-if="row.isolated" class="warn">隔离演练工单，样本不能作为真实恢复和关单依据。</p>
      <p>工单 <span class="code">{{ row.id }}</span> · v{{ row.version }} · {{ when(row.updatedAt) }}</p>
      <dl class="meta">
        <div><dt>责任人</dt><dd>{{ owner(row.ownerId)?.label ?? row.ownerId }}{{ row.ownerActive?'':' · 失权待接手' }}</dd></div>
        <div><dt>复查时间</dt><dd>{{ when(row.reviewAt) }}</dd></div>
        <div><dt>下一步</dt><dd>{{ row.nextStep }}</dd></div>
        <div><dt>关联执行</dt><dd><RouterLink :to="link('acquisition',row.taskRunId ?? row.requestId)">核对原任务</RouterLink></dd></div>
      </dl>
      <div class="actions">
        <RouterLink class="small-button" :to="link('payment',row.id)" data-testid="case-reconcile">核对原单与扣费</RouterLink>
        <small v-if="row.reason === 'dispute'">争议工单只记录跟进，复核不会办理退款或退点。</small>
      </div>
      <details>
        <summary>审计与交接记录 · {{ row.history.length }}</summary>
        <p v-if="!row.history.length">暂无可查记录。</p>
        <p v-for="(h,index) in row.history" :key="index" class="evidence-line">{{ when(h.at) }} · {{ verbs[h.action as keyof typeof verbs] ?? h.action }} · {{ h.actorId }}</p>
      </details>
      <div v-if="row.canManage && !selection" class="actions">
        <button v-if="row.state==='closed'" class="small-button" @click="start('reopen',row)">重新打开</button>
        <template v-else>
          <button class="small-button" @click="start('transfer',row)">{{ row.ownerActive ? '转派' : '接手' }}</button>
          <button v-if="row.ownerActive" class="small-button" @click="start('review',row)">复查</button>
          <button v-if="row.isolated === false && row.canClose && row.state==='reviewed'" class="small-button" @click="start('close',row)">关闭工单</button>
          <small v-else-if="!row.isolated && row.reason !== 'dispute'">复查后须有实际恢复回执才能关闭。</small>
        </template>
      </div>
    </article>
    <form v-if="selection" class="panel pad stack" @submit.prevent="submit">
      <h2>{{ verbs[selection.action] }}</h2>
      <p v-if="selection.ticket?.isolated" class="warn">隔离演练工单</p>
      <b class="code">{{ selection.ticket?.id ?? query }}</b>
      <fieldset class="stack" :disabled="pending">
        <template v-if="selection.action==='create'">
          <label class="field">关联依据<select v-model="kind"><option value="taskRunId">任务运行号</option><option value="requestId">原请求号</option></select></label>
          <label class="field">原因<select v-model="reason"><option v-for="(text,id) in reasons" :key="id" :value="id">{{ text }}</option></select></label>
        </template>
        <template v-if="selection.action!=='close'">
          <label v-if="selection.action!=='review'" class="field">责任人<select name="owner" v-model="ownerId" required>
            <option value="" disabled>选择在岗人员</option>
            <option v-for="o in availableOwners" :key="o.id" :value="o.id">{{ o.label }}</option>
          </select></label>
          <label class="field">复查时间（本地）<input type="datetime-local" name="reviewAt" required v-model="reviewAt" /></label>
          <small>责任人授权到期时间 {{ when(expires ?? null) }}</small>
          <label class="field">下一步<input v-model="nextStep" name="nextStep" required maxlength="180" placeholder="仅填脱敏说明，勿填网址、邮箱和客户内容" /></label>
        </template>
        <p v-else>已核对原任务的实际恢复凭证，确认关闭此工单？</p>
        <p v-if="error" role="alert">{{ error }}</p>
        <div class="actions">
          <button class="primary" data-testid="case-submit">{{ verbs[selection.action] }}</button>
          <button class="small-button" type="button" @click="selection=undefined">取消</button>
        </div>
      </fieldset>
    </form>
  </section>
</template>
