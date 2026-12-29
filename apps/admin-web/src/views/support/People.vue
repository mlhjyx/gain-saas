<script setup lang="ts">
import { bytes, link, when, type Results } from '../../api/support';

defineProps<{ data: Results['people'] }>();
const source = (value:string) => value === 'isolated' ? '隔离样本' : value === 'observed' ? '已观测' : '来源未知';
const labels = { inherit:'继承空间', disabled:'已停用', limited:'独立限额', unlimited:'没有个人上限', unknown:'未知' };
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
          <RouterLink :to="'/customers/' + data.workspace.id" data-testid="people-go-limits">管理资料与容量额度</RouterLink>
        </div>
      </article>
    </section>
  </div>
</template>
