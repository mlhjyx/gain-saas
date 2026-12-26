<script setup lang="ts">
import { Button } from 'ant-design-vue';
import { formatStamp } from './inbox-helpers';
import { mailEvent, type InboxMail } from './inbox-mail';

defineProps<{ mail: InboxMail; linked: boolean }>();
defineEmits<{ chat: []; open: [] }>();
</script>

<template>
  <section class="mail-info">
    <strong>客户资料</strong>
    <strong>{{ mail.name }}</strong>
    <div v-if="mail.name !== mail.sender">{{ mail.sender }}</div>
    <div v-if="mail.inbound?.mailboxAddress">收件邮箱　{{ mail.inbound.mailboxAddress }}</div>
    <div v-if="mail.inbound?.attribution.customerLabel">{{ mail.inbound.attribution.customerLabel }}</div>
    <Button v-if="linked" @click="$emit('chat')">
      查看关联 WhatsApp 会话
    </Button>
  </section>
  <section class="mail-info">
    <strong>{{ mailEvent(mail.event) }}</strong>
    <span>{{ formatStamp(mail.at) }}</span>
    <Button @click="$emit('open')">{{ mail.inbound ? '查看邮件与归属' : '查看原文' }}</Button>
  </section>
</template>

<style scoped>
.mail-info {
  display: grid;
  padding: 18px 0;
  gap: 12px;
  overflow-wrap: anywhere;
  border-bottom: 1px solid var(--gs-inbox-outline-variant);
}
</style>
