<script setup lang="ts">
import { ref, shallowRef } from 'vue';
import { useRoute } from 'vue-router';
import { grants, saving } from '../../api/admin';
import { ApiError, isId, time } from '../../api/desk';
import { actions, kinds, own, permitted, stages, tone, useIntake, validReference, validSummary, type Decision, type Detail } from '../../api/intake';
import Actions from './Actions.vue';

const route = useRoute();
const reference = String(route.params.reference).toLowerCase();
const { active, request } = useIntake();
const row = shallowRef<Detail>();
const message = ref('');
const warning = ref('');
const error = ref('');
const formError = ref('');
const events = { ...actions, supplement: '申请人补件' };

async function read(body?: object) {
  const data = await request<Detail>('/' + reference, body);
  if (!data || !validSummary(data) || data.reference.toLowerCase() !== reference ||
    !Array.isArray(data.history) || !Array.isArray(data.supplements) || typeof data.handlerValid !== 'boolean' ||
    typeof data.resolutionRequested !== 'boolean' || !data.companyName || !data.email) throw new Error();
  const target = data.targetWorkspaceId;
  if (target !== null && (!isId(target) || data.kind === 'initial' ||
    !grants.value.some(g => g.id.toLowerCase() === target.toLowerCase() && g.actions.includes('diagnose')))) throw new Error();
  if (data.evidence && (data.evidence.workspaceId?.toLowerCase() ?? null) !== (target?.toLowerCase() ?? null)) throw new Error();
  const execution = data.execution;
  if (execution !== undefined) {
    if (data.stage !== 'approved' || !execution || !['waiting', 'ready', 'completed'].includes(execution.state)) throw new Error();
    if (execution.workspaceId !== undefined && (!isId(execution.workspaceId) ||
      (data.kind !== 'initial' && execution.workspaceId.toLowerCase() !== target?.toLowerCase()))) throw new Error();
    if (execution.state === 'completed') {
      if (!execution.workspaceId || typeof execution.executedAt !== 'string' || !Number.isFinite(Date.parse(execution.executedAt))) throw new Error();
    } else if (execution.executedAt !== undefined || (data.kind === 'initial' && execution.workspaceId !== undefined)) throw new Error();
  }
  return data;
}
async function load() {
  row.value = undefined;
  error.value = '';
  if (!validReference(reference)) {
    error.value = '受理编号格式有误，请返回队列核对。';
    return;
  }
  try {
    row.value = await read();
  } catch (err) {
    error.value = err instanceof ApiError && err.status === 403 ? '当前账号无权查看此申请，请返回队列。'
      : err instanceof ApiError && err.status === 404 ? '未找到申请，请核对受理编号。' : '暂时无法读取申请，请刷新重试。';
  }
}
async function submit(decision: Decision) {
  const current = row.value;
  if (!current || !active() || saving.value || !permitted(current).includes(decision.action)) return;
  const requestId = crypto.randomUUID();
  saving.value = true;
  message.value = warning.value = formError.value = '';
  try {
    const next = await read({ ...decision, version: current.version, requestId });
    if (next.version <= current.version) throw new Error();
    if (decision.action === 'execute' && (next.version !== current.version + 1 || next.execution?.state !== 'completed' ||
      next.kind !== current.kind || next.targetWorkspaceId?.toLowerCase() !== current.targetWorkspaceId?.toLowerCase())) throw new Error();
    if (decision.action === 'reopen' && (next.stage !== 'reviewing' || next.evidence ||
      next.targetWorkspaceId?.toLowerCase() !== current.targetWorkspaceId?.toLowerCase())) throw new Error();
    row.value = next;
    message.value = decision.action === 'execute' ? '执行完成。请核对执行回执。' : actions[decision.action] + '已记录。';
  } catch (err) {
    if (!active()) return;
    if (err instanceof ApiError && [400, 422, 429].includes(err.status)) {
      formError.value = err.status === 429 ? '操作频繁，请稍后再试。' : '未通过校验，请核对资料或说明，确认各项凭据有效且互不重复。';
      return;
    }
    if (err instanceof ApiError && err.status === 403) {
      row.value = undefined;
      error.value = '未获准处理此申请。请核对目标空间权限和企业登记信息后，返回队列重新查看。';
      return;
    }
    if (err instanceof ApiError && err.status === 409) {
      warning.value = err.code === 'ENTERPRISE_ALREADY_VERIFIED' ? '企业主体已有核实记录，请核对是否重复申请。'
        : decision.action === 'execute' ? '执行存在冲突。请先核对处理历史和执行回执，重新核实授权、服务条件、企业主档及接任资格，避免重复执行。'
        : '提交存在冲突。版本、状态或经办授权可能已变化，请核对最新资料、历史及有无重复主体。';
    } else {
      warning.value = '提交结果尚未确认，请先核对处理历史，避免重复提交。操作号 ' + requestId;
    }
    await load();
    if (decision.action === 'execute' && row.value?.execution?.state === 'completed') {
      warning.value = '重新读取后发现该申请已执行，请核对执行回执和处理历史，勿重复操作。本次操作号 ' + requestId;
    }
  } finally {
    if (active()) {
      saving.value = false;
      if (!formError.value) window.scrollTo(0, 0);
    }
  }
}
void load();
</script>

<template>
  <section class="detail stack">
    <RouterLink class="back" :to="{ path:'/applications', query:route.query }">← 返回申请队列</RouterLink>
    <p v-if="message" class="notice" role="status">{{ message }}</p>
    <p v-if="warning" class="notice blocked" role="alert">{{ warning }}</p>
    <p v-if="error" class="panel blank" role="alert">{{ error }}</p>
    <p v-else-if="!row" class="panel blank" role="status">正在读取申请…</p>
    <template v-else>
      <header>
        <div class="actions"><h1>{{ row.companyName }}</h1><span class="flag" :class="tone(row.stage)">{{ stages[row.stage] }}</span></div>
        <div class="actions"><strong>{{ kinds[row.kind] }}</strong><span class="code">{{ row.reference }}</span><small>版本 {{ row.version }}</small></div>
      </header>
      <div class="columns">
        <div class="stack">
          <section class="panel pad stack">
            <h2>申请资料</h2>
            <dl class="meta">
              <div><dt>申请人邮箱</dt><dd>{{ row.email }}</dd></div>
              <div><dt>经办人{{ own(row) ? '（本人）' : '' }}</dt><dd class="code">{{ row.handlerId || '未受理' }}</dd></div>
              <div><dt>登记地区</dt><dd>{{ row.region || '未提供' }}</dd></div>
              <div><dt>登记编号</dt><dd>{{ row.registrationNumber || '未提供' }}</dd></div>
              <div v-if="row.targetWorkspaceId"><dt>绑定工作空间 UUID</dt><dd class="code">{{ row.targetWorkspaceId }}</dd></div>
              <div><dt>提交时间</dt><dd>{{ time(row.submittedAt) }}</dd></div>
              <div><dt>更新时间</dt><dd>{{ time(row.updatedAt) }}</dd></div>
            </dl>
            <div v-if="row.reason" class="notice">
              <strong>{{ row.stage === 'needs_info' ? '公开补件说明' : '处理说明' }}</strong><p>{{ row.reason }}</p>
            </div>
          </section>
          <section v-if="row.evidence" class="panel pad stack">
            <h2>主体与管理权凭据</h2>
            <dl class="meta">
              <div><dt>法定企业名称</dt><dd>{{ row.evidence.legalName }}</dd></div>
              <div><dt>登记地区</dt><dd>{{ row.evidence.region }}</dd></div>
              <div><dt>登记编号</dt><dd>{{ row.evidence.registrationNumber }}</dd></div>
              <div><dt>拟负责人工作邮箱</dt><dd>{{ row.evidence.successor }}</dd></div>
              <div><dt>企业主体凭据编号</dt><dd>{{ row.evidence.subjectProof }}</dd></div>
              <div><dt>申请人代表权凭据编号</dt><dd>{{ row.evidence.authorityProof }}</dd></div>
              <div><dt>接任人独立确认凭据编号</dt><dd>{{ row.evidence.acceptanceProof }}</dd></div>
              <div v-if="row.evidence.initiatorProof"><dt>原负责人发起移交凭据编号</dt><dd>{{ row.evidence.initiatorProof }}</dd></div>
            </dl>
          </section>
          <section class="panel pad stack">
            <h2>申请人补件 · {{ row.supplements.length }}</h2>
            <p v-if="!row.supplements.length">暂无补件。</p>
            <article v-for="(entry,index) in row.supplements" :key="index">
              <small>{{ time(entry.createdAt) }}</small><p>{{ entry.text }}</p>
            </article>
          </section>
          <section class="panel pad stack">
            <h2>处理历史</h2>
            <p v-if="!row.history.length">暂无处理记录。</p>
            <article v-for="(event,index) in row.history" :key="index">
              <div class="actions"><b>{{ events[event.action] || event.action }}</b><small>版本 {{ event.version }} · {{ time(event.at) }}</small></div>
              <small v-if="event.actorId" class="code">操作人 {{ event.actorId }}</small>
              <p v-if="event.reason"><strong v-if="event.action === 'request_info'">公开补件说明　</strong>{{ event.reason }}</p>
            </article>
          </section>
        </div>
        <Actions :key="row.version" :row="row" :error="formError" @submit="submit" />
      </div>
    </template>
  </section>
</template>

<style scoped>
.detail{overflow-wrap:anywhere}
.back{margin:0}
header .actions+.actions{margin-top:8px}
.columns{grid-template-columns:minmax(0,1.65fr) minmax(320px,1fr)}
article{border-top:1px solid var(--edge);padding-top:14px}
article p,.notice p{white-space:pre-wrap;color:var(--ink);margin-top:6px}
@container(max-width:800px){.columns{grid-template-columns:minmax(0,1fr)}}
@container(max-width:440px){.meta{grid-template-columns:minmax(0,1fr)}}
</style>
