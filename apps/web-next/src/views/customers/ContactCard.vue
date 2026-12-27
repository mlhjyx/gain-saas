<script setup lang="ts">
import { ChevronDown, ChevronRight } from '@lucide/vue';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChannelBrandIcon, EntityAvatar } from '@/assets/brand';
import { humanizeBuyingRole, humanizeDepartment, humanizeSeniority } from '@/utils/humanize-labels';
import { useContactChannel } from './contact-channel';
import { optionalText, pointDisplay, type ProfileContact } from './customer-presentation';

const props = defineProps<{ contact: ProfileContact; expanded?: boolean }>();
const { t, locale } = useI18n();
const channel = useContactChannel();
const channels = computed(() => {
  const groups = new Map<string, {
    key: string;
    count: number;
    channel: ReturnType<typeof channel>;
    state: ReturnType<typeof pointDisplay>;
  }>();
  for (const point of props.contact.contactPoints ?? []) {
    const state = pointDisplay(props.contact, point, locale.value);
    const type = point.type.toLowerCase();
    const key = type + '-' + state.status;
    const existing = groups.get(key);
    if (existing) existing.count++;
    else groups.set(key, { key, count: 1, channel: channel(type), state });
  }
  return Array.from(groups.values());
});
</script>

<template>
  <button
    type="button"
    class="group flex w-full cursor-pointer items-start gap-3 rounded-xl border p-3 text-left transition-colors hover:border-pine-border hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
    :class="expanded ? 'border-pine-border bg-pine-bg' : 'border-border-subtle bg-surface'"
    :aria-expanded="expanded"
  >
    <EntityAvatar kind="person" size="md" :name="contact.fullName" :src="optionalText(contact.avatarUrl)" />
    <span class="min-w-0 flex-1 space-y-1.5 text-xs [overflow-wrap:anywhere]">
      <span class="flex flex-wrap items-center gap-1.5">
        <span class="text-sm font-semibold text-ink-primary">{{ contact.fullName }}</span>
        <span v-if="optionalText(contact.buyingRole)" class="gs-triad-mint">
          {{ humanizeBuyingRole(optionalText(contact.buyingRole), locale) }}
        </span>
        <span v-if="contact.nameDerivedPendingReview" class="gs-inference-tag">{{ t('workbench.detail.nameDerivedPending') }}</span>
      </span>
      <span v-if="contact.title || contact.department || contact.seniority" class="block text-ink-secondary">
        {{ contact.title || [humanizeSeniority(contact.seniority, locale), humanizeDepartment(contact.department, locale)].filter(Boolean).join(' · ') }}
      </span>
      <span class="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-secondary">
        <span v-for="item in channels" :key="item.key" class="inline-flex items-center gap-1 rounded-md bg-shell px-1.5 py-1">
          <ChannelBrandIcon v-if="item.channel.icon" :name="item.channel.icon" :size="13" />
          {{ item.channel.label }}<span v-if="item.count > 1">× {{ item.count }}</span>
          <span class="gs-dot ml-0.5" :class="item.state.dot" />{{ item.state.label }}
        </span>
        <span class="ml-auto inline-flex items-center font-medium text-pine-ink group-hover:underline">
          {{ expanded ? t('workbench.detail.collapse') : t('workbench.common.openDetail') }}
          <ChevronDown v-if="expanded" class="size-3.5" />
          <ChevronRight v-else class="size-3.5" />
        </span>
      </span>
    </span>
  </button>
</template>
