<script setup lang="ts">
import { ref } from 'vue';
import CommunicationReply from '../outreach/communication-reply.vue';
import type { InboxMail } from './inbox-mail';

defineProps<{ mail: InboxMail; admin: boolean; canReply: boolean; joined?: boolean; active: boolean }>();
const panel = ref<HTMLElement>();

// Keep focus here while the server verifies the original. Do not steal it back
// if the user has moved to a different message or channel in the meantime.
function focusReply() {
  const editor = panel.value?.querySelector<HTMLTextAreaElement>('textarea:not(:disabled):not([readonly])');
  (editor ?? panel.value)?.focus();
}
function onReady() {
  if (panel.value === document.activeElement) focusReply();
}
defineExpose({ focusReply });
</script>

<template>
  <section v-if="mail.inbound || mail.event !== 'REPLY' || canReply"
    ref="panel" class="mail-panel" :class="{ joined }" aria-label="回复邮件" tabindex="-1">
    <template v-if="mail.reply && mail.event === 'REPLY' && canReply">
      <p v-if="mail.answered" role="status">此来信已在外部回复。请核对沟通记录，未发送的草稿可复制保留。</p>
      <CommunicationReply
        :key="mail.reply.id"
        :id="mail.reply.id"
        :admin="admin"
        :active="active"
        :externally-answered="mail.answered"
        inline
        @ready="onReady"
      />
    </template>
    <p v-else-if="mail.inbound">请打开「查看邮件与归属」核对来信和客户关联。</p>
    <p v-else-if="mail.event !== 'REPLY'">这是邮件事件，不能直接回复。</p>
  </section>
</template>

<style scoped>
.mail-panel {
  margin: 0 20px 16px;
  max-height: 56%;
  flex-shrink: 0;
  overflow: auto;
  padding: 12px 16px 0;
  background: var(--gs-inbox-surface);
  border: 1px solid var(--gs-inbox-outline-variant);
  border-radius: 14px;
  overflow-wrap: anywhere;
  font-size: 13px;
}
.joined { border-radius: 0 0 14px 14px; border-top: none; }
p { margin: 0 0 12px; color: var(--gs-fg-muted); }
</style>
