<script setup lang="ts">
import { Check, Search } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SocialChannelAccount, SocialPlatformCapability } from '@/api/domains/social';
import { UiBadge, UiButton, UiDialog, UiInput } from '@/components/ui';
import SocialPlatformIcon from './SocialPlatformIcon.vue';

const props = defineProps<{
  accounts: SocialChannelAccount[];
  selected: string[];
  capabilities: ReadonlyMap<string, SocialPlatformCapability>;
  disabled: boolean;
}>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ apply: [ids: string[]] }>();
const { t } = useI18n();
const pending = ref<string[]>([]);
const multiple = ref(false);
const search = ref('');
const filter = ref('all');
const providers = computed(() => [...new Set(props.accounts.map(a => a.provider))]);
const visible = computed(() => {
  const needle = search.value.trim().toLowerCase();
  return props.accounts.filter(a => (filter.value === 'all' || a.provider === filter.value) &&
    (!needle || [a.displayName, a.externalIdentifier, a.provider].some(value => value?.toLowerCase().includes(needle))));
});
const selectedIds = computed(() => new Set(pending.value));
const chosen = computed(() => props.accounts.filter(a => selectedIds.value.has(a.id)));
const counts = computed(() => {
  const totals = new Map<string, number>();
  for (const item of chosen.value) totals.set(item.provider, (totals.get(item.provider) ?? 0) + 1);
  return totals;
});
const hidden = computed(() => {
  const shown = new Set(visible.value.map(a => a.id));
  return chosen.value.filter(a => !shown.has(a.id));
});
function limit(provider: string) {
  return Math.min(provider === 'tiktok' ? 1 : 20, props.capabilities.get(provider)?.limits.maxTargets ?? 0);
}
const overLimit = computed(() => pending.value.length > 20 ||
  [...counts.value].some(([provider, count]) => count > limit(provider)));
const invalid = computed(() => chosen.value.length !== pending.value.length);
watch(open, value => {
  if (!value) return;
  pending.value = [...props.selected];
  multiple.value = pending.value.length > 1;
  search.value = '';
  filter.value = 'all';
}, { immediate: true });
watch(providers, values => {
  if (!values.includes(filter.value)) filter.value = 'all';
});
function toggle(id: string) {
  if (selectedIds.value.has(id)) pending.value = pending.value.filter(item => item !== id);
  else pending.value = multiple.value ? [...pending.value, id] : [id];
}
function apply() {
  if (props.disabled || invalid.value || overLimit.value) return;
  emit('apply', [...pending.value]);
  open.value = false;
}
</script>

<template>
  <UiDialog v-model:open="open" :title="t('social.targets.choose')" :description="t('social.targets.hint')">
    <div class="space-y-3" data-gs="social-account-picker">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <label class="inline-flex cursor-pointer items-center gap-2 text-sm">
          <input v-model="multiple" type="checkbox" :disabled="pending.length > 1" class="size-4 accent-brand-vivid" />
          {{ t('social.targets.multiple') }}
        </label>
        <span class="text-xs text-ink-secondary">{{ t('social.compose.selectedCount', { count: pending.length }) }}</span>
      </div>
      <div v-if="accounts.length > 5" class="relative">
        <UiInput v-model="search" :aria-label="t('social.targets.search')" :placeholder="t('social.targets.search')"
          class="pl-8" />
        <Search class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-ink-muted" />
      </div>
      <div v-if="providers.length > 1" class="flex flex-wrap gap-1">
        <UiButton v-for="item in ['all', ...providers]" :key="item" size="xs"
          :variant="filter === item ? 'secondary' : 'ghost'" :aria-pressed="filter === item" @click="filter = item">
          {{ item === 'all' ? t('social.compose.filterAll') : t('social.providers.' + item) }}
        </UiButton>
      </div>
      <p v-if="hidden.length" role="status" class="break-words text-xs text-brass-ink">
        {{ t('social.compose.hidden', { accounts: hidden.map(a => t('social.providers.' + a.provider) + ' · ' + a.displayName).join(', ') }) }}
      </p>
      <p v-if="invalid" role="alert" class="text-xs text-cinnabar-ink">{{ t('social.compose.changed') }}</p>
      <p v-else-if="pending.length > 20" role="alert" class="text-xs text-cinnabar-ink">{{ t('social.delivery.batchLimit') }}</p>
      <template v-for="[provider, count] in counts" :key="provider">
        <p v-if="count > limit(provider)" role="alert" class="text-xs text-cinnabar-ink">
          {{ t('social.compose.targetLimit', { provider: t('social.providers.' + provider), limit: limit(provider) }) }}
        </p>
      </template>
      <p v-if="!visible.length" class="py-4 text-center text-sm text-ink-secondary">{{ t('social.targets.noMatch') }}</p>
      <ul v-else class="space-y-1.5">
        <li v-for="account in visible" :key="account.id">
          <button type="button" :aria-pressed="selectedIds.has(account.id)" @click="toggle(account.id)"
            class="flex w-full cursor-pointer items-center gap-3 rounded-xl border p-3 text-left transition-colors hover:border-brand-border focus-visible:outline-2 focus-visible:outline-focus-ring"
            :class="selectedIds.has(account.id) ? 'border-brand-border bg-brand-tint/60' : 'border-border-subtle bg-surface hover:bg-surface-hover'">
            <SocialPlatformIcon :provider="account.provider" :size="24" />
            <span class="min-w-0 flex-1">
              <span class="block break-words text-sm font-semibold text-ink-primary">{{ account.displayName }}</span>
              <span class="block break-words text-xs text-ink-secondary">
                {{ t('social.providers.' + account.provider) }}
                <template v-if="account.externalIdentifier"> · {{ account.externalIdentifier }}</template>
              </span>
            </span>
            <UiBadge v-if="account.riskStatus && account.riskStatus.toLowerCase() !== 'normal'" tone="warning">
              {{ t('social.compose.accountRiskTag') }}
            </UiBadge>
            <span class="flex size-5 shrink-0 items-center justify-center border"
              :class="[multiple ? 'rounded-xs' : 'rounded-full', selectedIds.has(account.id)
                ? 'border-brand-vivid bg-brand-vivid text-cta-ink' : 'border-border-default bg-surface']">
              <Check v-if="selectedIds.has(account.id)" class="size-3.5" />
            </span>
          </button>
        </li>
      </ul>
    </div>
    <template #footer>
      <UiButton variant="outline" @click="open = false">{{ t('common.cancel') }}</UiButton>
      <UiButton :disabled="disabled || invalid || overLimit || (!pending.length && !selected.length)" @click="apply">
        {{ t(!pending.length && selected.length ? 'social.targets.clear' : 'social.targets.apply') }}
      </UiButton>
    </template>
  </UiDialog>
</template>
