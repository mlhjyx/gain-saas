<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { bytes, link, useSupport, when, type Results, type Simulation } from '../../api/support';

const props = defineProps<{ data: Results['people']; rules: boolean }>();
const source = (value:string) => value === 'isolated' ? '隔离样本' : value === 'observed' ? '已观测' : '来源未知';
const labels = { inherit:'继承空间', disabled:'已停用', limited:'独立限额', unlimited:'没有个人上限', unknown:'未知' };
const decisions = { blocked:'受限', unknown:'证据不足', within_limit:'在已知额度内' };
const userId = ref(props.data.people[0]?.userId ?? '');
const amount = ref('');
const limit = ref('');
const category = ref('');
const { result, pending, error, load } = useSupport<Simulation>();
const cards = computed(() => result.value ? [
  {label:'当前规则', ...result.value.current},
  ...(result.value.draft ? [{label:'假设调整后', ...result.value.draft}] : []),
] : []);
watch([userId, amount, limit, category], () => { result.value = undefined; error.value = ''; });
function simulate() {
  if (pending.value || !userId.value) return;
  void load('simulate','',{
    userId:userId.value,bytes:amount.value,
    ...(limit.value && {draftLimitBytes:limit.value}),
    ...(category.value && {categoryRemainingBytes:category.value}),
  });
}
</script>

<template>
  <div class="stack">
    <section class="panel pad stack" data-testid="people">
      <h2>{{ data.workspace.name }} · 空间策略</h2>
      <dl class="meta">
        <div><dt>存储总量</dt><dd>{{ bytes(data.storage.limitBytes) }}</dd></div>
        <div><dt>规则来源</dt><dd>{{ data.storage.source==='workspace'?'空间设置':'平台默认' }}</dd></div>
        <div><dt>配置份数 · 空间 / 公司</dt><dd>{{ data.storage.maxDocuments }} / {{ data.storage.maxPerCompany }}</dd></div>
        <div><dt>实际生效版本</dt><dd><RouterLink :to="'/customers/'+data.workspace.id">查看执行回执</RouterLink></dd></div>
      </dl>
      <p v-if="data.hasMore">仅列出部分匹配结果，请按完整编号缩小范围。</p>
      <p v-if="!data.people.length">当前范围没有匹配的成员。</p>
      <article v-for="person in data.people" :key="person.userId" class="evidence-line stack">
        <div class="inline spread"><b>{{ person.email }}</b><span class="flag">{{ labels[person.quota.mode] ?? '未知' }}</span></div>
        <small class="code">{{ person.userId }}</small>
        <p>{{ person.role }} · 账号 {{ person.accountStatus }} · 成员 {{ person.status }} · 加入时间 {{ when(person.joinedAt) }}</p>
        <dl class="meta">
          <div><dt>个人上限</dt><dd>{{ bytes(person.quota.limitBytes) }}</dd></div>
          <div><dt>已用 / 预占</dt><dd>{{ bytes(person.quota.usedBytes) }} / {{ bytes(person.quota.reservedBytes) }}</dd></div>
          <div><dt>保留量 / 个人剩余</dt><dd>{{ bytes(person.quota.guaranteedBytes) }} / {{ bytes(person.quota.remainingBytes) }}</dd></div>
          <div><dt>额度来源</dt><dd>{{ source(person.quota.source) }}</dd></div>
        </dl>
        <small>计量时间 {{ when(person.quota.observedAt) }} · 有效期至 {{ when(person.quota.validUntil) }}</small>
        <div class="actions">
          <RouterLink :to="link('acquisition',person.userId)">查获客任务</RouterLink>
          <RouterLink v-if="!rules" :to="link('rules',person.userId)">只读试算</RouterLink>
        </div>
      </article>
    </section>
    <section v-if="rules && data.people.length" class="panel pad stack" data-testid="simulator">
      <h2>存储规则试算</h2>
      <p>仅比较当前规则和假设值。不会发布、预占或扣费，个人剩余还要受空间及分类限制。</p>
      <form class="stack" @submit.prevent="simulate">
        <fieldset :disabled="pending" class="meta">
          <label class="field">成员<select v-model="userId"><option v-for="p in data.people" :key="p.userId" :value="p.userId">{{ p.email }} · {{ p.userId }}</option></select></label>
          <label class="field">拟新增字节<input v-model="amount" name="bytes" required inputmode="numeric" pattern="[1-9][0-9]*" maxlength="19" /></label>
          <label class="field">假设个人上限（字节，可选）<input v-model="limit" name="limit" inputmode="numeric" pattern="[0-9]+" maxlength="19" /></label>
          <label class="field">假设类别余额（字节，可选）<input v-model="category" name="category" inputmode="numeric" pattern="[0-9]+" maxlength="19" /></label>
        </fieldset>
        <button class="primary" :disabled="pending">只读试算</button>
      </form>
      <p v-if="error" role="alert">{{ error }}</p>
      <div v-if="result" class="stack" role="status" data-testid="rule-result">
        <div v-for="card in cards" :key="card.label" class="notice">
          <b>{{ card.label }} · {{ decisions[card.decision] }}</b>
          <p>可新增 {{ bytes(card.availableBytes) }}</p>
          <p v-for="reason in card.reasons" :key="reason">{{ reason }}</p>
          <p>{{ card.next }}</p>
        </div>
        <small>{{ source(result.source) }} · 费用未知 · {{ when(result.observedAt) }} · {{ result.snapshot }}</small>
      </div>
    </section>
  </div>
</template>
