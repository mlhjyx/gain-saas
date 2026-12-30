<script setup lang="ts">
import { LayoutGrid, List, Plus } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter, type LocationQueryRaw } from 'vue-router';
import { UiButton } from '@/components/ui';
import { directoryViews, type DirectoryView, listReturnQuery, recentChatsRoute } from '@/domains/customers/customer-navigation';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';

defineProps<{ recent?: boolean; view?: DirectoryView }>();
const emit = defineEmits<{ view: [view: DirectoryView] }>();
const viewIcons = { list: List, gallery: LayoutGrid };
const { t } = useI18n();
const router = useRouter();
const route = useRoute();
const lastList = useSessionStore().sessionResource<{ query?: LocationQueryRaw }>('customer-directory-return', () => ({}));

function toRecent() {
  // A preview or quote can add several history entries. Keep only the list
  // filters for this login, without copying the company drawer or its data.
  lastList.query = listReturnQuery(route.query);
  void router.push(recentChatsRoute());
}

function toCompanies() {
  const back = router.options.history.state.back;
  if (typeof back === 'string' && back.split('?')[0] === ROUTES.CUSTOMERS &&
      router.resolve(back).query.view !== 'recent') router.back();
  else void router.push({ path: ROUTES.CUSTOMERS, query: lastList.query });
}
</script>

<template>
  <header class="flex min-h-[50px] shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border-subtle px-4 max-md:py-1 md:h-[50px] md:flex-nowrap @max-[38rem]:gap-x-1.5">
    <h1 class="shrink-0 border-r border-border-default pr-3 font-display text-base font-semibold tracking-tight @max-[38rem]:sr-only">
      {{ t('workbench.customers.pageTitle') }}
    </h1>
    <nav class="gs-underline-tabs mr-auto h-10 shrink-0 gap-3 border-0 md:h-full @max-[38rem]:gap-1" :aria-label="t('workbench.customers.pageTitle')">
      <button type="button" class="gs-underline-tab py-0 whitespace-nowrap @max-[38rem]:text-xs" data-gs="customers-companies"
        :data-active="!recent" :aria-current="!recent ? 'page' : undefined" @click="recent && toCompanies()">
        {{ t('workbench.customers.companies') }}
      </button>
      <button type="button" class="gs-underline-tab py-0 whitespace-nowrap @max-[38rem]:text-xs" data-gs="customers-recent"
        :data-active="!!recent" :aria-current="recent ? 'page' : undefined" @click="!recent && toRecent()">
        {{ t('workbench.customers.chats.label') }}
      </button>
    </nav>
    <slot />
    <div v-if="!recent && view" role="group" :aria-label="t('workbench.customers.views.label')" data-kind="view"
      class="flex shrink-0 rounded-lg border border-border-subtle bg-surface p-0.5">
      <button v-for="item in directoryViews" :key="item" type="button" data-gs="customers-view-option"
        class="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-ink-secondary hover:text-brand-primary aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-ink-primary aria-pressed:shadow-warm-sm @max-[40rem]:px-1.5"
        :aria-pressed="view === item" :aria-label="t('workbench.customers.views.' + item)" :title="t('workbench.customers.views.' + item)"
        @click="emit('view', item)">
        <component :is="viewIcons[item]" class="size-3.5" /><span class="@max-[40rem]:hidden">{{ t('workbench.customers.views.' + item) }}</span>
      </button>
    </div>
    <UiButton size="xs" class="h-8 shrink-0 @max-[38rem]:px-2" data-gs="customers-sourcing-cta"
      :aria-label="t('workbench.customers.findNew')" :title="t('workbench.customers.findNew')" @click="router.push(ROUTES.SOURCING)">
      <Plus class="size-4" /><span class="@max-[22rem]:hidden">{{ t('workbench.customers.findNew') }}</span>
    </UiButton>
  </header>
</template>
