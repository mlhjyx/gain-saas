<script setup lang="ts">
import { ref } from 'vue';
import { time } from '../../api/desk';
import { useOperationsRead } from '../../api/operations';

interface Account {
  id: string;
  email: string | null;
  status: string;
  createdAt: string;
  activeSessions: number;
  lastSeenAt: string | null;
  workspaces: { id: string; name: string; role: string }[];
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
function search() {
  applied.value = q.value.trim();
  void users({ q: applied.value });
}
</script>

<template>
  <div class="stack" data-testid="operations-directory-view">
    <section class="panel pad stack">
      <h2>平台账号查询</h2>
      <p>查询客户账号在各家企业的归属。邮箱会被遮盖，查询会留痕。可在旧台办理账号启停。</p>
      <form class="inline" @submit.prevent="search">
        <label class="field"
          >邮箱片段<input
            type="search"
            autocomplete="off"
            maxlength="254"
            v-model="q"
            placeholder="留空可查最近创建的账号"
            data-testid="operations-account-search"
        /></label>
        <button class="small-button" type="submit" :disabled="searching" data-testid="operations-account-submit">
          {{ searching ? '查询中…' : '查询账号' }}
        </button>
      </form>
      <p v-if="accountError" role="alert">{{ accountError }}</p>
      <template v-if="accounts">
        <p role="status">
          {{ q.trim() !== applied ? '条件已改动，以下仍为上次结果。' : ''
          }}{{ accounts.length ? '按创建时间倒序，最多展示 200 个账号。' : '未找到匹配账号。' }}
        </p>
        <article v-for="account of accounts" :key="account.id" class="ops-item" data-testid="operations-account-row">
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
