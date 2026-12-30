<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { GainIcon } from '@/components/visual';
import { UiButton, UiInput } from '@/components/ui';

defineProps<{ active: string; showSearch: boolean; showNew: boolean }>();
const search = defineModel<string>('search', { required: true });
const emit = defineEmits<{ navigate: [tab: string] }>();
const { t } = useI18n();
</script>

<template>
  <header class="flex min-h-[50px] flex-wrap items-center gap-x-4 gap-y-1 border-b border-border-subtle bg-surface px-4 md:flex-nowrap"
    data-gs="sourcing-header">
    <h1 class="hidden shrink-0 text-base font-semibold sm:block">{{ t('sourcing.header.title') }}</h1>
    <nav class="gs-underline-tabs h-[49px] min-w-0 gap-4 overflow-x-auto border-0" data-gs="sourcing-tabs" :aria-label="t('sourcing.header.title')">
      <button v-for="key in ['start', 'leads', 'tasks', 'strategy']" :key="key" type="button" class="gs-underline-tab shrink-0 py-0"
        :data-active="key === active" :aria-current="key === active ? 'page' : undefined" @click="emit('navigate', key)">
        {{ t(key === 'start' ? 'sourcing.suite.start' : 'sourcing.tabs.' + key) }}
      </button>
    </nav>
    <div v-if="showNew" class="flex min-w-0 flex-1 items-center justify-end gap-3 max-md:mb-2" data-gs="sourcing-header-actions">
      <div v-if="showSearch" class="relative mx-auto min-w-32 max-w-96 flex-1">
        <GainIcon name="sourcing" :size="15" class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-muted" />
        <UiInput v-model="search" type="search" :aria-label="t('sourcing.leads.searchPlaceholder')" :placeholder="t('sourcing.leads.searchPlaceholder')"
          class="h-8 rounded-lg border-transparent bg-surface-subtle pl-9 text-xs shadow-none" data-gs="sourcing-leads-search" />
      </div>
      <UiButton size="sm" class="shrink-0" data-gs="sourcing-start-cta" @click="emit('navigate', 'start')">
        <GainIcon name="plus" :size="15" />{{ t('sourcing.start.again') }}
      </UiButton>
    </div>
  </header>
</template>
