<script setup lang="ts">
import { ref } from 'vue';
import { Button, Modal, Skeleton } from 'ant-design-vue';

import { chatApi, type ChatMessageView } from '#/api/channels';
import { failureText } from '#/api/gainos';
import type { Source } from '#/api/purchases';
import ErrorNotice from '#/components/error-notice.vue';
import { tr } from './labels';

const props = defineProps<{ source: Source }>();
const open = ref(false);
const loading = ref(false);
const error = ref<ReturnType<typeof failureText>>();
const message = ref<ChatMessageView>();
const cursor = ref<string | null>(null);

async function locate(first = false) {
  const source = props.source;
  if (!source.threadId || source.origin !== 'chat' || loading.value) return;
  if (first) {
    message.value = undefined;
    cursor.value = null;
  }
  open.value = true;
  loading.value = true;
  error.value = undefined;
  try {
    const page = await chatApi.messages(source.threadId, cursor.value);
    if (page.conversation.id !== source.threadId || page.conversation.channelAccountId !== source.account) {
      throw new Error('Unexpected conversation');
    }
    message.value = page.messages.find((m) => m.id === source.externalId && m.direction === 'incoming');
    cursor.value = page.nextCursor;
  } catch (cause) {
    error.value = failureText(cause);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <Button v-if="source.origin === 'chat' && source.threadId" type="link" @click="locate(true)">
    {{ tr('查看原消息', 'View original message') }}
  </Button>
  <Modal v-model:open="open" :title="tr('会话来信', 'Incoming message')" :footer="null" destroy-on-close>
    <Skeleton v-if="loading" active />
    <ErrorNotice v-else-if="error" v-bind="error" />
    <p v-else-if="message" class="whitespace-pre-wrap break-words">
      {{ message.content || tr('原文暂不可用或只含附件。', 'Text unavailable or attachments only.') }}
    </p>
    <Button v-else-if="cursor" @click="locate()">{{
      tr('在更早的消息中继续查找', 'Search earlier messages')
    }}</Button>
    <p v-else>{{ tr('未找到这条来信。', 'This message was not found.') }}</p>
  </Modal>
</template>
