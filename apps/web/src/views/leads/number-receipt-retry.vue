<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useUserStore } from '@vben/stores';
import { Button } from 'ant-design-vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { pendingNumberReceipt } from './published-number-actions';

const props = defineProps<{ leadId: string; numberId: string }>();
const emit = defineEmits<{ recorded: [] }>();
const pending = computed(() => pendingNumberReceipt(props.leadId, props.numberId));
const store = useUserStore();
const saving = ref(false);
let disposed = false;
onBeforeUnmount(() => { disposed = true; });

async function retry() {
  const receipt = pending.value;
  if (!receipt || saving.value) return;
  const owner = store.userInfo;
  const { leadId, numberId } = props;
  saving.value = true;
  try {
    const saved = await receipt.retry();
    if (disposed || store.userInfo !== owner || props.leadId !== leadId || props.numberId !== numberId) return;
    if (saved) emit('recorded');
    else if (!receipt.terminal) feedback.message.error($t('gainosPublishedActions.auditFailed'));
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div v-if="pending" role="status" class="flex flex-wrap items-center gap-2">
    <template v-if="pending.terminal">
      {{ $t('gainosReceipt.status' + pending.terminal) }}
      <Button size="small" @click="pending.dismiss()">{{ $t('gainosReceipt.dismiss') }}</Button>
    </template>
    <template v-else>
      {{ $t(pending.action === 'copy' ? 'gainosUi2.numberReceipt.copy' : 'gainosUi2.numberReceipt.open') }}
      <Button size="small" :loading="saving" @click="retry">{{ $t('gainosUi2.numberReceipt.retry') }}</Button>
    </template>
  </div>
</template>
