<script setup lang="ts">
import type { SentActivity } from '#/api/gainos';

import { ref } from 'vue';

import { formatDateTime } from '@gain-saas/shared';
import { Alert, Button, Drawer, Empty, Tag } from 'ant-design-vue';

import { gainosApi } from '#/api/gainos';

const open = ref(false);
const rows = ref<SentActivity[]>([]);
const more = ref(false);
const loading = ref(false);
const failed = ref(false);
let seq = 0;
async function load(append = false) {
  const request = ++seq;
  const before = append ? rows.value.at(-1)?.id : undefined;
  open.value = true;
  loading.value = true;
  failed.value = false;
  if (!append) {
    rows.value = [];
    more.value = false;
  }
  try {
    const res = await gainosApi.sentHistory(before);
    if (seq !== request) return;
    const items = Array.isArray(res) ? res : res.data;
    more.value = items.length === 50 && items.at(-1)?.id !== before;
    rows.value = [...rows.value, ...items];
  } catch {
    if (request === seq) failed.value = true;
  } finally {
    if (request === seq) loading.value = false;
  }
}
</script>

<template>
  <Button data-gs="sent-history" @click="load()">外部发件记录</Button>
  <Drawer v-model:open="open" title="外部发件记录" :width="560" destroy-on-close>
    <p class="text-muted-foreground mb-4">仅显示已关联业务会话的邮件。主题来自站内来信，外部发件正文和附件保留在原邮箱。</p>
    <article v-for="item in rows" :key="item.id" class="break-all border-t py-4 leading-7" data-gs="sent-item">
      <div class="flex justify-between gap-2">
        <strong>{{ item.customer || '已关联的客户' }}</strong>
        <Tag color="green">{{ item.kind === 'reply' ? '外部回复' : '外部发件' }}</Tag>
      </div>
      <div v-if="item.subject">{{ item.subject }}</div>
      <div class="text-muted-foreground">发件邮箱　{{ item.account }}</div>
      <div v-if="item.sourceAt">站内发件　{{ formatDateTime(item.sourceAt) }}</div>
      <div v-if="item.inboundAt">来信入库　{{ formatDateTime(item.inboundAt) }}</div>
      <div>外部发件　{{ formatDateTime(item.at) }}</div>
    </article>
    <Alert v-if="failed" type="warning" message="加载失败，请重试。" />
    <Empty v-if="!failed && !loading && !rows.length" description="暂无关联记录，请在发信设置中核对已发送目录和同步范围。" />
    <Button class="mt-4" :loading="loading" @click="load()">刷新</Button>
    <Button v-if="more" class="ml-2" :disabled="loading" @click="load(true)">加载更早记录</Button>
  </Drawer>
</template>
