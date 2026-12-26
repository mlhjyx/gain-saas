<script setup lang="ts">
import { formatStamp } from './inbox-helpers';
import { mailEvent, type InboxMail } from './inbox-mail';
import InboxChannelIcon from './inbox-channel-icon.vue';

defineProps<{ mail: InboxMail; canReply: boolean }>();
defineEmits<{ open: []; advise: []; reply: [] }>();
</script>

<template>
  <article class="letter" data-gs="inbox-email">
    <header>
      <span><InboxChannelIcon channel="email" /> {{ mailEvent(mail.event) }}</span>
      <b>{{ mail.name }}</b>
      <time>{{ formatStamp(mail.at) }}</time>
    </header>
    <h3>{{ mail.subject }}</h3>
    <p v-if="mail.text">{{ mail.text }}</p>
    <footer>
      <button type="button" @click="$emit('open')">{{ mail.inbound ? '查看邮件与归属' : '查看原文' }}</button>
      <button v-if="mail.reply" type="button" @click="$emit('advise')">{{ mail.event === 'REPLY' ? '回复建议' : '处理建议' }}</button>
      <button v-if="canReply && mail.reply && mail.event === 'REPLY'" type="button" @click="$emit('reply')">↩ 回复邮件</button>
    </footer>
  </article>
</template>

<style scoped>
.letter { padding: 17px 21px; border: 1px solid var(--gs-inbox-outline-variant); border-radius: 13px; background: var(--gs-inbox-surface); font-size: 14px; overflow-wrap: anywhere; }
header, span, footer { display: flex; align-items: center; gap: 8px; font-size: 13px; }
header span, button { color: var(--gs-accent-fg); }
time { margin-left: auto; white-space: nowrap; color: var(--gs-fg-muted); font-size: 12px; }
h3 { margin: 12px 0; font-size: 16px; font-weight: 600; }
p { line-height: 1.65; white-space: pre-wrap; margin-bottom: 14px; }
footer { gap: 18px; flex-wrap: wrap; }
button { cursor: pointer; }
button:last-child:not(:first-child) { margin-left: auto; }
button:hover { text-decoration: underline; }
</style>
