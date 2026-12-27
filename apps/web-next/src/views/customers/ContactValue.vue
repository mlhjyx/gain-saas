<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChannelBrandIcon, GainosOpticalIcon } from '@/assets/brand';
import { useContactChannel } from './contact-channel';
import { copyText } from '@/utils/clipboard';
import { toast, UiButton } from '@/components/ui';

const props = defineProps<{ channel: string; value: string; canCopy: boolean }>();
const { t } = useI18n();
const contactChannel = useContactChannel();
const display = computed(() => contactChannel(props.channel));

async function copyValue() {
  if (!props.canCopy || !props.value) return;
  if (await copyText(props.value)) toast.success(t('workbench.detail.copied'));
  else toast.error(t('workbench.detail.copyFailed'));
}
</script>

<template>
  <div class="flex min-w-0 items-center gap-2 text-sm text-ink-primary">
    <ChannelBrandIcon v-if="display.icon" :name="display.icon" :size="16" :title="display.label" />
    <GainosOpticalIcon v-else name="globe" :size="16" :title="display.label" />
    <span class="min-w-0 select-text [overflow-wrap:anywhere]">{{ value }}</span>
    <UiButton
      v-if="canCopy && value && (display.icon === 'email' || display.icon === 'phone')"
      variant="ghost"
      size="xs"
      class="size-8 shrink-0 px-0 text-ink-muted"
      :aria-label="t('workbench.detail.copyValue', { value })"
      :title="t('workbench.detail.copyValue', { value })"
      @click="copyValue"
    >
      <GainosOpticalIcon name="copy" :size="15" />
    </UiButton>
  </div>
</template>
