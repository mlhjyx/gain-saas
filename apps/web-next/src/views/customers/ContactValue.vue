<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChannelBrandIcon, GainosOpticalIcon } from '@/assets/brand';
import { useContactChannel } from './contact-channel';
import { safeExternalHref } from '@/utils/url';
import { copyText } from '@/utils/clipboard';
import { toast, UiButton } from '@/components/ui';

const props = defineProps<{ channel: string; value: string; canCopy: boolean; label?: string }>();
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
    <span class="inline-grid shrink-0 place-content-center" :class="label && 'mr-1 size-9 rounded-lg bg-surface-subtle'">
      <ChannelBrandIcon v-if="display.icon" :name="display.icon" :size="16" :title="display.label" />
      <GainosOpticalIcon v-else name="globe" :size="16" :title="display.label" />
    </span>
    <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <span v-if="label" class="block font-medium">{{ label }}</span>
      <a v-if="channel === 'supplier_portal'" :href="safeExternalHref(value)" target="_blank"
        rel="noopener noreferrer" class="block text-brand-ink hover:underline">{{ value }}</a>
      <span v-else class="block select-text" :class="label && 'mt-0.5 text-[13px] text-ink-secondary'">{{ value }}</span>
    </span>
    <UiButton
      v-if="canCopy && value"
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
