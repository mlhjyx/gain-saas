<script setup lang="ts">
import { nextTick, onMounted, ref, shallowRef } from 'vue';
import { canManageGovernance, governanceError, useGovernanceApi } from '../../api/governance';
import { time } from '../../api/desk';

const names = { 'discovery.source_scout': '寻源查询', 'discovery.qualifier': '快速初筛' } as const;
type Key = keyof typeof names;
type Status = 'ACTIVE' | 'DISABLED';
interface Agent {
  id: string;
  agentKey: Key;
  status: Status;
  updatedAt: string;
  statusUpdatedAt: string | null;
  statusUpdatedBy: string | null;
}
interface Change {
  agent: Agent;
  status: Status;
  name: string;
  consequence: string;
  verb: string;
}
const { active, request } = useGovernanceApi();
const rows = shallowRef<Agent[]>();
const pending = ref(false);
const failure = ref('');
const notice = ref('');
const requestId = ref('');
const choice = shallowRef<Change>();
const reason = ref('');
const confirmBox = ref<HTMLElement[]>([]);
const initiator = ref<HTMLButtonElement>();
async function reload(keepResult = false) {
  if (pending.value || !active()) return;
  pending.value = true;
  failure.value = '';
  rows.value = undefined;
  choice.value = undefined;
  if (!keepResult) {
    notice.value = '';
    requestId.value = '';
  }
  try {
    const result = await request<Agent[]>('/agents');
    if (active()) rows.value = result.data;
  } catch (error) {
    if (active()) failure.value = governanceError(error);
  } finally {
    pending.value = false;
  }
}
async function preview(agent: Agent, event: MouseEvent) {
  if (!active() || pending.value || choice.value || !canManageGovernance.value) return;
  const status = agent.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
  const name = names[agent.agentKey];
  const verb = status === 'DISABLED' ? '停用' : '恢复';
  const consequence = verb + '所有企业的' + name + '。新回合读取配置最多约需 30 秒，当前执行不会被立即中断。';
  reason.value = '';
  failure.value = '';
  notice.value = '';
  requestId.value = '';
  initiator.value = event.currentTarget as HTMLButtonElement;
  choice.value = { agent, status, name, consequence, verb };
  await nextTick();
  confirmBox.value[0]?.focus();
}
async function cancel() {
  if (pending.value) return;
  choice.value = undefined;
  await nextTick();
  initiator.value?.focus();
}
async function confirm() {
  const item = choice.value;
  if (!item || pending.value || !active() || !canManageGovernance.value) return;
  const { agent, name, consequence, status } = item;
  pending.value = true;
  failure.value = '';
  choice.value = undefined;
  try {
    const result = await request<Agent>('/agents/' + encodeURIComponent(agent.agentKey) + '/status', {
      status,
      expectedStatus: agent.status,
      expectedUpdatedAt: agent.updatedAt,
      ...(reason.value.trim() ? { reason: reason.value.trim() } : {}),
      confirmation: { confirmed: true, targetId: agent.agentKey, targetLabel: name, consequence },
    });
    if (!active()) return;
    if (result.data.id !== agent.id || result.data.agentKey !== agent.agentKey || result.data.status !== status)
      throw new Error('Mismatched agent');
    notice.value = name + '已' + item.verb + '。执行端读取新状态最多约需 30 秒。';
    requestId.value = result.requestId || '';
  } catch (error) {
    if (active()) {
      rows.value = undefined;
      failure.value = governanceError(error);
    }
    return;
  } finally {
    pending.value = false;
  }
  await reload(true);
}
onMounted(() => void reload());
</script>

<template>
  <div class="stack" data-testid="agent-controls">
    <section class="panel pad stack">
      <div class="inline spread">
        <h2>平台运营代理</h2>
        <button
          type="button"
          class="small-button"
          :disabled="pending || !!choice"
          data-testid="agents-reload"
          @click="reload()"
        >
          刷新状态
        </button>
      </div>
      <p>
        开关对所有企业生效。停用后，依赖该代理的新回合会被拒绝。已有任务可能在下一回合遇到停用。邮件、发布和其他定时任务仍按原规则执行。
      </p>
      <p v-if="pending" role="status">正在核对状态…</p>
      <p v-if="failure" role="alert" class="warn" data-testid="agent-error">{{ failure }}</p>
      <div v-if="notice" class="notice" data-testid="agent-result" role="status">
        <p>{{ notice }}</p>
        <RouterLink
          v-if="requestId"
          :to="{ path: '/governance/audit', query: { reference: requestId } }"
          data-testid="agent-audit"
        >
          查办理记录 · {{ requestId }}
        </RouterLink>
      </div>
      <p v-if="rows && !rows.length">未找到可用的运营代理，请核对引擎登记。</p>
      <article
        v-for="agent in rows"
        :key="agent.id"
        class="agent stack"
        :data-agent-key="agent.agentKey"
        data-testid="agent-row"
      >
        <header class="inline spread">
          <h3>{{ names[agent.agentKey] }}</h3>
          <span class="flag" :class="agent.status === 'ACTIVE' ? 'verified' : 'unknown'" data-testid="agent-state">
            {{ agent.status === 'ACTIVE' ? '已启用' : '已停用' }}
          </span>
        </header>
        <p>
          {{
            agent.agentKey === 'discovery.source_scout'
              ? '控制获客任务发起新的寻源查询。'
              : '控制获客任务对候选企业执行快速初筛。'
          }}
        </p>
        <div class="inline spread">
          <div>
            <small>上次切换 · {{ agent.statusUpdatedAt ? time(agent.statusUpdatedAt) : '没有变更记录' }}</small>
            <p v-if="agent.statusUpdatedBy" class="code">操作人 {{ agent.statusUpdatedBy }}</p>
          </div>
          <button
            v-if="canManageGovernance"
            type="button"
            class="small-button"
            data-testid="agent-change"
            :disabled="pending || !!choice"
            @click="preview(agent, $event)"
          >
            {{ agent.status === 'ACTIVE' ? '停用' : '恢复' }}{{ names[agent.agentKey] }}
          </button>
        </div>
        <section
          v-if="choice?.agent.id === agent.id"
          ref="confirmBox"
          class="notice stack"
          role="group"
          tabindex="-1"
          aria-labelledby="agent-confirm-title"
          data-testid="agent-confirmation"
          @keydown.esc="cancel"
        >
          <h3 id="agent-confirm-title">确认{{ choice.verb }}{{ choice.name }}</h3>
          <span class="code">{{ agent.agentKey }}</span>
          <p>{{ choice.consequence }}</p>
          <label class="field"
            >原因（选填，请勿填写个人资料）<input v-model="reason" maxlength="500" data-testid="agent-reason"
          /></label>
          <div class="actions">
            <button type="button" class="small-button" data-testid="agent-cancel" @click="cancel">取消</button>
            <button type="button" class="primary" data-testid="agent-confirm" @click="confirm">
              确认{{ choice.verb }}
            </button>
          </div>
        </section>
      </article>
    </section>
    <nav class="panel pad stack" aria-label="其他平台开关">
      <h2>其他平台开关</h2>
      <p>请到各自页面查看影响范围、确认操作或恢复。暂停定时计划后，已经启动的任务仍会继续。</p>
      <div class="actions">
        <RouterLink class="small-button" to="/resources/providers">数据源启停</RouterLink>
        <RouterLink class="small-button" to="/resources/channels">渠道启停</RouterLink>
        <RouterLink class="small-button" to="/resources/sources">监控源维护</RouterLink>
        <RouterLink class="small-button" to="/resources/schedules">定时计划</RouterLink>
      </div>
    </nav>
  </div>
</template>

<style scoped>
.agent {
  padding-top: 16px;
  border-top: 1px solid #e1e6ee;
}
.agent h3,
.agent p {
  margin: 0;
}
.agent .field,
.agent input {
  min-width: 0;
  width: 100%;
}
.notice {
  overflow-wrap: anywhere;
}
</style>
