<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChannelBrandIcon, GainosOpticalIcon, type ChannelName } from '@/assets/brand';
import { copyText } from '@/utils/clipboard';
import { toast, UiButton } from '@/components/ui';

const props = defineProps<{ channel: string; value: string; canCopy: boolean }>();
const { t } = useI18n();
const channels: ChannelName[] = ['email', 'phone', 'whatsapp', 'linkedin', 'facebook', 'instagram', 'x', 'tiktok'];
const icon = computed(() => channels.find(name => name === props.channel.toLowerCase()));

async function copyValue() {
  if (!props.canCopy || !props.value) return;
  if (await copyText(props.value)) toast.success(t('workbench.detail.copied'));
  else toast.error(t('workbench.detail.copyFailed'));
}
</script>

<template>
  <div class="flex min-w-0 items-center gap-2 text-sm text-ink-primary">
    <ChannelBrandIcon v-if="icon" :name="icon" :size="16" :title="channel" />
    <GainosOpticalIcon v-else name="globe" :size="16" :title="channel" />
    <span class="min-w-0 select-text [overflow-wrap:anywhere]">{{ value }}</span>
    <UiButton
      v-if="canCopy && value && (icon === 'email' || icon === 'phone')"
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
