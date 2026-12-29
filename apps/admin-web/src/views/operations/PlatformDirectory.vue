<script setup lang="ts">
import { nextTick, ref, shallowRef, watch } from 'vue';
import { ApiError, time } from '../../api/desk';
import {
  accountTarget,
  canManageAccounts,
  operationsError,
  useOperationsApi,
  useOperationsRead,
} from '../../api/operations';

type AccountStatus = 'active' | 'disabled';
interface Account {
  id: string;
  email: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  canReactivate: boolean;
  activeSessions: number;
  lastSeenAt: string | null;
  workspaces: { id: string; name: string; role: string }[];
}
interface StatusChange {
  account: Account;
  expectedStatus: AccountStatus;
  status: AccountStatus;
  target: ReturnType<typeof accountTarget>;
}
interface StatusReceipt {
  id: string;
  status: AccountStatus;
  revokedSessions: number;
  auditId: string;
}
interface Reconciliation {
  complete: boolean;
  summary: {
    saasTotal: number;
    engineTotal: number;
    matchedCount: number;
    nameMismatchCount: number;
    onlyInSaasCount: number;
    onlyInEngineCount: number;
  };
  onlyInSaas: { id: string; name: string; status: string; memberCount: number }[];
  onlyInEngine: { id: string; name: string }[];
  nameMismatches: { id: string; saasName: string; engineName: string; saasStatus: string }[];
}
const q = ref('');
const applied = ref('');
const { data: accounts, error: accountError, busy: searching, load: users } = useOperationsRead<Account[]>('/users');
const {
  data: result,
  error: reconcileError,
  busy: checking,
  load: reconcile,
} = useOperationsRead<Reconciliation>('/reconcile');
const api = useOperationsApi();
const statusLabels = { active: '启用', disabled: '停用' };
const preview = shallowRef<StatusChange>();
const receipt = shallowRef<StatusReceipt>();
const verifyId = ref('');
const actionError = ref('');
const writing = ref(false);
let confirmationPanel: HTMLElement | undefined;
let statusButton: HTMLButtonElement | undefined;

watch(canManageAccounts, (allowed) => {
  if (!allowed) preview.value = undefined;
});

function search() {
  if (writing.value || searching.value || preview.value || verifyId.value) return;
  applied.value = q.value.trim();
  receipt.value = undefined;
  actionError.value = '';
  void users({ q: applied.value });
}

// A broad search can stop returning the target when the most recent 200 rows
// change. Drop all stale rows before allowing a fresh, more specific query.
function refineSearch() {
  if (writing.value || searching.value || !verifyId.value || !accounts.value ||
      accounts.value.some(row=>row.id===verifyId.value)) return;
  accounts.value = undefined;
  verifyId.value = '';
  actionError.value = '请按更精确的邮箱片段重新查询，再核对原账号的状态和记录。';
}

function canChange(account: Account) {
  return Boolean(account.updatedAt) &&
    (account.status === 'active' || (account.status === 'disabled' && account.canReactivate));
}

function setConfirmationPanel(element: unknown) {
  confirmationPanel = element instanceof HTMLElement ? element : undefined;
}

function choose(account: Account, event: MouseEvent) {
  if (!api.active() || !canManageAccounts.value || !canChange(account) ||
      q.value.trim() !== applied.value || searching.value || writing.value || preview.value || verifyId.value) return;
  const expectedStatus = account.status === 'active' ? 'active' : 'disabled';
  const status = expectedStatus === 'active' ? 'disabled' : 'active';
  statusButton = event.currentTarget as HTMLButtonElement;
  actionError.value = '';
  receipt.value = undefined;
  preview.value = { account, expectedStatus, status, target: accountTarget(account.id, status) };
  void nextTick(() => confirmationPanel?.focus());
}

function cancel() {
  preview.value = undefined;
  void nextTick(() => statusButton?.focus());
}

async function readAccount() {
  if (!api.active() || searching.value || !verifyId.value) return;
  await users({ q: applied.value });
  if (!api.active()) return;
  if (accounts.value?.some((account) => account.id === verifyId.value)) {
    verifyId.value = '';
    actionError.value = '';
  } else if (!accountError.value) {
    actionError.value = '这次查询未找到原账号，请核对账号编号。';
  }
}

async function confirm() {
  const selected = preview.value;
  if (!selected || !api.active() || !canManageAccounts.value ||
      searching.value || writing.value || verifyId.value) return;
  const { account, expectedStatus, status, target } = selected;
  writing.value = true;
  preview.value = undefined;
  verifyId.value = account.id;
  try {
    const result = await api.manage<StatusReceipt>('/users/' + encodeURIComponent(account.id) + '/status', {
      status,
      expectedStatus,
      expectedUpdatedAt: account.updatedAt,
      confirmation: { ...target, confirmed: true },
    });
    if (!api.active()) return;
    if (result.id !== account.id || result.status !== status || !result.auditId ||
        !Number.isSafeInteger(result.revokedSessions) || result.revokedSessions < 0) throw new ApiError(502);
    receipt.value = result;
    await readAccount();
  } catch (error) {
    if (api.active()) {
      actionError.value = operationsError(
        error instanceof ApiError && error.status < 500 ? error : new ApiError(502, false, 'OPERATIONS_UNCONFIRMED'),
      );
    }
  } finally {
    writing.value = false;
  }
}
</script>

<template>
  <div class="stack" data-testid="operations-directory-view">
    <section class="panel pad stack">
      <h2>平台账号查询</h2>
      <p>查询客户账号在各家企业的归属。邮箱会被遮盖，查询会留痕。账号启停会影响该账号在所有关联企业的登录。</p>
      <form class="inline" @submit.prevent="search">
        <label class="field"
          >邮箱片段<input
            type="search"
            autocomplete="off"
            maxlength="254"
            v-model="q"
            placeholder="留空可查最近创建的账号"
            data-testid="operations-account-search"
            :disabled="writing || Boolean(preview || verifyId)"
        /></label>
        <button class="small-button" type="submit" :disabled="searching || writing || Boolean(preview || verifyId)" data-testid="operations-account-submit">
          {{ searching ? '查询中…' : '查询账号' }}
        </button>
      </form>
      <p v-if="writing" role="status">正在办理账号启停…</p>
      <p v-if="receipt" role="status" data-testid="operations-account-receipt">
        账号 {{ receipt.id }} 已{{ statusLabels[receipt.status] }} · 已撤销会话 {{ receipt.revokedSessions }} 个 ·
        审计编号 {{ receipt.auditId }}
      </p>
      <p v-if="actionError" role="alert" data-testid="operations-account-action-error">{{ actionError }}</p>
      <div v-if="verifyId && !writing" class="inline account-actions">
        <p>请核对账号 {{ verifyId }} 的当前状态。</p>
        <button type="button" class="small-button" :disabled="searching" data-testid="operations-account-readback" @click="readAccount">
          重新读取原账号
        </button>
        <button v-if="accounts && !accounts.some(row => row.id === verifyId)" type="button"
          class="small-button" :disabled="searching" data-testid="operations-account-refine" @click="refineSearch">
          改用其他条件查询
        </button>
      </div>
      <p v-if="accountError" role="alert">{{ accountError }}</p>
      <template v-if="accounts">
        <p role="status">
          {{ q.trim() !== applied ? '条件已改动，以下仍为上次结果。' : ''
          }}{{ accounts.length ? '按创建时间倒序，最多展示 200 个账号。' : '未找到匹配账号。' }}
        </p>
        <article v-for="account of accounts" :key="account.id" class="ops-item" data-testid="operations-account-row" :data-account-id="account.id">
          <strong
            >{{ account.email || '邮箱已隐藏' }} ·
            {{
              account.status === 'active' ? '启用' : account.status === 'disabled' ? '停用' : account.status
            }}</strong
          >
          <p>账号编号 {{ account.id }}</p>
          <p>
            创建于 {{ time(account.createdAt) }} · 有效会话 {{ account.activeSessions }} · 最近会话创建时间
            {{ account.lastSeenAt ? time(account.lastSeenAt) : '无有效会话' }}
          </p>
          <p v-if="!account.workspaces.length">无关联企业</p>
          <p v-for="membership in account.workspaces" :key="membership.id">
            <RouterLink :to="'/customers/' + membership.id + '/workspace'"
              >{{ membership.name }} · {{ membership.id }}</RouterLink
            >
            · {{ membership.role }}
          </p>
          <div v-if="canManageAccounts && canChange(account)" class="account-actions">
            <button
              type="button"
              class="small-button"
              :disabled="q.trim() !== applied || searching || writing || Boolean(preview || verifyId)"
              data-testid="operations-account-status"
              @click="choose(account, $event)"
            >
              {{ account.status === 'active' ? '停用账号' : '恢复账号' }}
            </button>
          </div>
          <section
            v-if="canManageAccounts && preview?.account.id === account.id"
            :ref="setConfirmationPanel"
            tabindex="-1"
            class="panel pad stack account-confirmation"
            aria-labelledby="operations-account-confirm-title"
            data-testid="operations-account-confirmation" @keydown.esc.prevent="cancel"
          >
            <h3 id="operations-account-confirm-title">{{ preview.status === 'disabled' ? '确认停用账号' : '确认恢复账号' }}</h3>
            <p>{{ account.email || '邮箱已隐藏' }} · 账号编号 {{ account.id }}</p>
            <p>作用范围 · 该账号在所有企业的登录</p>
            <p>账号状态 · {{ statusLabels[preview.expectedStatus] }} → {{ statusLabels[preview.status] }}</p>
            <p>查询时的有效会话 · {{ account.activeSessions }} 个</p>
            <p v-if="preview.status==='disabled'">撤销会话总数还会计入尚未标记撤销的过期会话。</p>
            <p v-if="!account.workspaces.length">无关联企业</p>
            <p v-else>关联企业及角色</p>
            <ul v-if="account.workspaces.length">
              <li v-for="member in account.workspaces" :key="member.id">{{ member.name }} · {{ member.id }} · {{ member.role }}</li>
            </ul>
            <p>{{ preview.target.consequence }}</p>
            <div class="account-actions">
              <button type="button" class="small-button" data-testid="operations-account-cancel" @click="cancel">取消</button>
              <button type="button" class="primary" data-testid="operations-account-confirm" @click="confirm">
                {{ preview.status === 'disabled' ? '确认停用' : '确认恢复' }}
              </button>
            </div>
          </section>
        </article>
      </template>
    </section>
    <section class="panel pad stack">
      <div class="inline spread">
        <h2>企业空间对账</h2>
        <button
          type="button"
          class="small-button"
          @click="reconcile()"
          :disabled="checking"
          data-testid="operations-reconcile"
        >
          {{ checking ? '对账中…' : '核对两边记录' }}
        </button>
      </div>
      <p>按空间编号对照业务库与引擎库。相同编号如果名称不同，会单独列出。</p>
      <p v-if="reconcileError" role="alert">{{ reconcileError }}</p>
      <div v-else-if="result" class="stack" data-testid="operations-reconcile-result">
        <p v-if="!result.complete" role="alert" class="warn">
          只核对了业务库已有的空间，无法确认引擎独有的空间或引擎总数。
        </p>
        <dl class="ops-grid">
          <div>
            <dt>业务库空间</dt>
            <dd>{{ result.summary.saasTotal }}</dd>
          </div>
          <div>
            <dt>引擎空间</dt>
            <dd>{{ result.complete ? result.summary.engineTotal : '未知' }}</dd>
          </div>
          <div>
            <dt>编号一致</dt>
            <dd>{{ result.summary.matchedCount }}</dd>
          </div>
        </dl>
        <h3>仅业务库有 · {{ result.summary.onlyInSaasCount }}</h3>
        <p v-for="row of result.onlyInSaas" :key="row.id" class="ops-item" data-testid="reconcile-saas">
          <RouterLink :to="'/customers/' + row.id + '/workspace'">{{ row.name }} · {{ row.id }}</RouterLink> ·
          {{ row.status }} · {{ row.memberCount }} 人
        </p>
        <h3>仅引擎有 · {{ result.complete ? result.summary.onlyInEngineCount : '未知' }}</h3>
        <p v-for="row of result.onlyInEngine" :key="row.id" class="ops-item" data-testid="reconcile-engine">
          {{ row.name }} · {{ row.id }}
        </p>
        <h3>名称不一致 · {{ result.summary.nameMismatchCount }}</h3>
        <div v-for="row of result.nameMismatches" :key="row.id" class="ops-item" data-testid="reconcile-mismatch">
          <RouterLink :to="'/customers/' + row.id + '/workspace'">{{ row.id }}</RouterLink>
          <p>业务库 · {{ row.saasName }}</p>
          <p>引擎 · {{ row.engineName }}</p>
        </div>
      </div>
    </section>
  </div>
</template>
<style scoped>
.account-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.account-confirmation {
  min-width: 0;
  overflow-wrap: anywhere;
}
.account-confirmation h3,
.account-confirmation ul {
  margin: 0;
}
</style>
