<script setup lang="ts">
import { ChevronRight } from '@lucide/vue';
import { allowed, bytes, link, useSupport, when, type Results } from '../api/support';
import Acquisition from './support/Acquisition.vue';
import Evidence from './support/Evidence.vue';

const props = defineProps<{ domain: 'people' | 'acquisition' | 'cases' | 'sources' | 'finance' }>();
const labels = {
  people: '查询成员与权限', acquisition: '查询任务', cases: '查询与处理工单',
  sources: '查询来源', finance: '查询费用凭证',
};
const states = { waiting: '跟进中', reviewed: '已复核', closed: '已关闭' };
const { result, pending, error, load } = useSupport<Results['people' | 'acquisition' | 'cases' | 'evidence']>();
function refresh() {
  if (!allowed(props.domain) || pending.value) return;
  if (props.domain === 'sources') return void load('evidence', '', undefined, { scope: 'sources' });
  if (props.domain === 'finance') return void load('evidence', '', undefined, { scope: 'cost' });
  void load(props.domain);
}
refresh();
</script>

<template>
  <section v-if="allowed(domain)" class="activity stack" :aria-busy="pending">
    <div class="inline spread">
      <RouterLink :to="link(domain)">{{ labels[domain] }} →</RouterLink>
      <button class="small-button" type="button" :disabled="pending" @click="refresh">{{ error ? '重新读取' : '刷新本页' }}</button>
    </div>
    <p v-if="pending" role="status">正在读取当前空间的记录…</p>
    <p v-else-if="error" class="warn" role="alert">{{ error }}</p>
    <template v-else-if="result">
      <section v-if="domain === 'people' && 'people' in result" class="panel pad" data-testid="customer-members">
        <div class="inline spread">
          <h2>空间成员</h2>
          <small>空间存储上限 {{ bytes(result.storage.limitBytes) }} · {{ result.storage.source === 'workspace' ? '空间设置' : '平台默认' }}</small>
        </div>
        <p v-if="result.hasMore">仅展示部分成员，请按完整邮箱或编号查询。</p>
        <p v-if="!result.people.length">当前范围未查到成员。</p>
        <article v-for="person in result.people" :key="person.userId" class="entry">
          <div>
            <RouterLink :to="link('people',person.userId)"><b>{{ person.email }}</b></RouterLink>
            <p>{{ person.role }} · 成员 {{ person.status }} · 账号 {{ person.accountStatus }}</p>
            <small>加入时间 {{ when(person.joinedAt) }}</small>
          </div>
          <div>
            <p>个人已用 {{ bytes(person.quota.usedBytes) }} · 预占 {{ bytes(person.quota.reservedBytes) }}</p>
            <small>{{ person.quota.source === 'isolated' ? '隔离样本' : person.quota.source === 'observed' ? '已观测' : '来源未知' }}
              · 计量时间 {{ when(person.quota.observedAt) }} · 有效期至 {{ when(person.quota.validUntil) }}</small>
          </div>
          <RouterLink :to="link('acquisition',person.userId)">查获客任务 →</RouterLink>
        </article>
      </section>
      <Acquisition v-else-if="domain === 'acquisition' && 'items' in result" :data="result" :detail="false" />
      <section v-else-if="domain === 'cases' && 'cases' in result" class="panel pad" data-testid="customer-tickets">
        <h2>工单跟进</h2>
        <p v-if="result.hasMore">仅展示部分工单，请按编号查询。</p>
        <p v-if="!result.cases.length">当前范围未查到工单。</p>
        <RouterLink v-for="ticket in result.cases" :key="ticket.id" :to="link('cases',ticket.id)" class="entry">
          <div>
            <span class="flag">{{ states[ticket.state] }}</span>
            <span v-if="ticket.isolated" class="flag unknown">隔离演练</span>
            <p>{{ ticket.nextStep }}</p>
            <small class="code">{{ ticket.id }}</small>
          </div>
          <div>
            <p>责任人 {{ result.owners.find(owner => owner.id === ticket.ownerId)?.label ?? ticket.ownerId }}
              <strong v-if="!ticket.ownerActive" class="warn">授权已失效，待接手</strong>
            </p>
            <small>复查时间 {{ when(ticket.reviewAt) }}</small>
          </div>
          <span class="inline">查看工单<ChevronRight :size="16" /></span>
        </RouterLink>
      </section>
      <Evidence v-else-if="(domain === 'sources' || domain === 'finance') && 'costs' in result" :data="result" :domain="domain" />
      <p v-else class="warn" role="alert">未取得可核对的记录，请重新读取。</p>
    </template>
  </section>
</template>

<style scoped>
.activity{overflow-wrap:anywhere}
.activity :deep(.spread){justify-content:space-between;flex-wrap:wrap}
.activity :deep(.warn){color:var(--alert)}
.activity :deep(summary){cursor:pointer;font-weight:600;color:var(--accent)}
.activity :deep(details[open]>summary){margin-bottom:12px}
.entry,.activity :deep(.evidence-line){border-top:1px solid var(--edge);margin-top:16px;padding-top:16px}
.entry{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;align-items:center;gap:20px}
.entry p{color:var(--ink);margin-top:4px}
.entry small{display:block;margin-top:4px}
h2+p,.spread+p{margin-top:12px}
@container(max-width:680px){
  .entry,.activity :deep(.meta){grid-template-columns:minmax(0,1fr);gap:10px}
}
</style>
