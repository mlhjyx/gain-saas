<script setup lang="ts">
import { ChevronDown, ChevronRight, UserRound } from '@lucide/vue';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import { ChannelBrandIcon } from '@/assets/brand';
import { humanizeBuyingRole, humanizeDepartment, humanizeSeniority } from '@/utils/humanize-labels';
import { useContactChannel } from './contact-channel';
import { optionalText, pointActions, pointDisplay, profileAvatar, type ProfileContact } from './customer-presentation';

const props = defineProps<{ contact: ProfileContact; expanded?: boolean; compact?: boolean }>();
const { t, locale } = useI18n();
const channel = useContactChannel();
const role = computed(() => props.contact.title ||
  [humanizeSeniority(props.contact.seniority, locale.value), humanizeDepartment(props.contact.department, locale.value)].filter(Boolean).join(' · '));
const verifiedName = computed(() => !props.contact.nameDerivedPendingReview && !!optionalText(props.contact.fullName));
const previewEmail = computed(() => {
  if (!verifiedName.value) return '';
  for (const point of props.contact.contactPoints ?? []) {
    if (point.type.toLowerCase() !== 'email') continue;
    const info = pointActions(props.contact, point);
    if (info.status === 'VALID' && info.canCopy) return info.copyValue;
  }
  return '';
});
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
    const key = [type, state.status, state.viewOnly, state.pendingReview].join('-');
    const existing = groups.get(key);
    if (existing) existing.count++;
    else groups.set(key, { key, count: 1, channel: channel(type), state });
  }
  return Array.from(groups.values());
});
</script>

<template>
  <button v-if="compact" type="button"
    class="group block w-full cursor-pointer py-2 text-left hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
  >
    <span class="flex items-center gap-3">
      <ContactAvatar v-if="verifiedName" :person="profileAvatar(contact)" :fallback="contact.fullName" size="md" />
      <span v-else class="grid size-10 shrink-0 place-content-center rounded-full bg-surface-subtle text-ink-muted">
        <UserRound class="size-5" />
      </span>
      <span class="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
        <span class="block text-[15px] font-semibold text-ink-primary">{{ verifiedName ? contact.fullName : role || t('workbench.detail.nameDerivedPending') }}</span>
        <span v-if="verifiedName && role" class="block text-[13px] text-ink-secondary">{{ role }}</span>
        <span v-if="contact.affiliationStatus === 'FORMER_SUSPECTED'" class="block text-xs text-cinnabar-ink">{{ t('workbench.customers.suspectedFormer') }}</span>
        <span v-else-if="!verifiedName && role" class="block text-xs text-brass-ink">{{ t('workbench.detail.nameDerivedPending') }}</span>
      </span>
      <ChevronRight class="size-4 text-ink-muted group-hover:text-brand-primary" />
    </span>
    <span v-if="previewEmail" class="mt-1.5 flex items-center gap-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">
      <ChannelBrandIcon name="email" :size="15" />{{ previewEmail }}
    </span>
  </button>
  <button
    v-else type="button"
    class="group flex w-full cursor-pointer items-start gap-3 rounded-xl border p-3 text-left transition-colors hover:border-pine-border hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
    :class="expanded ? 'border-pine-border bg-pine-bg' : 'border-border-subtle bg-surface'"
    :aria-expanded="expanded"
  >
    <ContactAvatar v-if="verifiedName" :person="profileAvatar(contact)" :fallback="contact.fullName" size="md" />
    <span v-else class="grid size-10 shrink-0 place-content-center rounded-full bg-surface-subtle text-ink-muted">
      <UserRound class="size-5" />
    </span>
    <span class="min-w-0 flex-1 space-y-1.5 text-xs [overflow-wrap:anywhere]">
      <span class="flex flex-wrap items-center gap-1.5">
        <span class="text-sm font-semibold text-ink-primary">{{ contact.fullName || t('workbench.detail.nameDerivedPending') }}</span>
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
          <span class="gs-dot ml-0.5" :class="item.state.dot" />
          {{ item.state.pendingReview ? t('workbench.customers.manualReview') :
            item.state.status === 'VALID' ? t('workbench.customers.methodVerified') : item.state.label }}
          <span v-if="item.state.viewOnly">· {{ t('workbench.customers.profileOnly') }}</span>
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
