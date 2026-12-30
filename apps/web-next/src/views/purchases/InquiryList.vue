<script setup lang="ts">
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { EntityAvatar } from '@/assets/brand';
import { CompanyDualBadge, CountryFlagSvg } from '@/components/visual';
import { buyerCountry } from './buyer-country';
import type { PurchaseProjectView } from '@/api/domains/purchases';
import PurchaseContact from './PurchaseContact.vue';

type SortKey = 'title' | 'state' | 'owner';
defineProps<{
  projects: PurchaseProjectView[];
  selectedId: string | null;
  owner: (project: PurchaseProjectView) => string;
  amount: (project: PurchaseProjectView) => string;
  sortBy: SortKey | null;
  descending: boolean;
  admin: boolean;
}>();
const emit = defineEmits<{
  choose: [project: PurchaseProjectView];
  sort: [column: SortKey];
}>();
const { t, te } = useI18n();
const headers = [
  { key: 'title', label: 'purchases.board.tableColProject' },
  { key: null, label: 'purchases.detail.buyerLabel' },
  { key: 'state', label: 'purchases.board.tableColStage' },
  { key: null, label: 'purchases.board.tableColNextStep' },
  { key: 'owner', label: 'purchases.board.tableColOwner' },
] as const;
</script>

<template>
  <section class="inquiry-rows" :class="{ 'with-owner': admin }" data-gs="inquiry-list" :aria-label="t('purchases.pageTitle')">
    <div class="inquiry-row inquiry-columns">
      <template v-for="column in headers" :key="column.label">
        <button v-if="column.key && (column.key !== 'owner' || admin)" type="button"
          class="inline-flex min-h-9 cursor-pointer items-center gap-1 text-left hover:text-ink-primary"
          :class="column.key === 'owner' ? 'inquiry-owner' : ''"
          :aria-label="t('purchases.desk.sort', { field: t(column.label) })"
          :aria-pressed="sortBy === column.key"
          @click="emit('sort', column.key)">
          {{ t(column.label) }}
          <ArrowUpDown v-if="column.key !== sortBy" :size="12" class="opacity-60" aria-hidden="true" />
          <ArrowDown v-else-if="descending" :size="12" aria-hidden="true" />
          <ArrowUp v-else :size="12" aria-hidden="true" />
        </button>
        <span v-else-if="!column.key" :class="{ 'inquiry-step': column.label === 'purchases.board.tableColNextStep' }">
          {{ t(column.label) }}
        </span>
      </template>
    </div>
    <button
      v-for="project in projects"
      :key="project.id"
      type="button"
      data-gs="inquiry-row"
      :data-inquiry-id="project.id"
      class="inquiry-row inquiry-record gs-motion-press"
      :aria-expanded="selectedId === project.id"
      :data-selected="selectedId === project.id"
      @click="emit('choose', project)"
    >
      <span class="flex min-w-0 items-center gap-2.5">
        <CompanyDualBadge class="inquiry-symbol" :stable-id="project.id" :name="project.buyerName || t('purchases.board.unconfirmedBuyer')" />
        <span class="min-w-0 space-y-1">
          <span class="block font-semibold text-ink-primary">{{ project.title }}</span>
          <span v-if="project.products.length && project.products.join(' · ') !== project.title"
            class="line-clamp-2 text-xs text-ink-secondary">{{ project.products.join(' · ') }}</span>
          <span v-if="project.needsHandover" class="block text-xs text-brass-ink">{{ t('purchases.board.needsHandoverTag') }}</span>
          <span v-else-if="!project.ownerMembershipId && !admin" class="block text-xs text-ink-muted">{{ t('purchases.board.unassignedOwner') }}</span>
          <span v-if="amount(project)" class="gs-tabular block text-xs text-pine-ink">{{ amount(project) }}</span>
        </span>
      </span>
      <span class="inquiry-buyer min-w-0 space-y-1 text-ink-primary">
        <span class="flex items-center gap-2"><CountryFlagSvg v-if="buyerCountry(project)" :iso="buyerCountry(project)!" decorative />{{ project.buyerName || t('purchases.board.unconfirmedBuyer') }}</span>
        <PurchaseContact :person="project.contactAvatar" />
      </span>
      <span class="inquiry-state flex min-w-0 items-center gap-1.5 text-xs font-medium" :data-state="project.state">
        <span class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
        {{ te(`purchases.states.${project.state}`) ? t(`purchases.states.${project.state}`) : t('purchases.errors.unknownStatus') }}
      </span>
      <span class="inquiry-step line-clamp-2 text-ink-secondary">{{ project.nextStep || t('purchases.board.noNextStep') }}</span>
      <span v-if="admin" class="inquiry-owner flex min-w-0 items-center gap-1.5 text-xs">
        <EntityAvatar v-if="project.ownerMembershipId && !project.needsHandover" kind="person" size="xs" :name="owner(project)" />
        <span class="line-clamp-2">{{ owner(project) }}</span>
      </span>
      <ChevronRight class="row-chevron text-brand-primary" :size="15" aria-hidden="true" />
    </button>
  </section>
</template>

<style scoped>
.inquiry-rows { container-type: inline-size; }
.inquiry-row {
  display: grid;
  width: 100%;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1.14fr) minmax(5rem, .65fr) minmax(0, 1fr) .95rem;
  align-items: center;
  gap: .85rem;
  padding-inline: .8rem;
  overflow-wrap: anywhere;
}
.with-owner .inquiry-row { grid-template-columns: minmax(0, 1.4fr) minmax(0, 1.14fr) minmax(4.5rem, .58fr) minmax(0, .95fr) minmax(5.25rem, .62fr) .95rem; }
.inquiry-columns { min-height: 2.25rem; border-radius: .45rem; background: var(--gs-bg-shell); color: var(--gs-ink-secondary); font-size: .75rem; }
.inquiry-record {
  min-height: 6.5rem;
  border-bottom: 1px solid var(--gs-border-hairline);
  padding-block: 1.05rem;
  text-align: left;
  font-size: .8125rem;
  line-height: 1.5;
  cursor: pointer;
}
.inquiry-columns + button { margin-top: .25rem; }
.inquiry-record:hover { background: var(--gs-bg-surface-hover); }
.inquiry-record[data-selected='true'] {
  background: var(--gs-bg-row-selected);
  border-radius: .5rem;
  border-color: transparent;
  box-shadow: inset 3px 0 0 var(--gs-brand-vivid);
}
.inquiry-state { width: fit-content; border-radius: .3rem; background: var(--gs-bg-surface-subtle); padding: .25rem .45rem; color: var(--gs-ink-secondary); }
.inquiry-state[data-state='won'], .inquiry-state[data-state='quoted'] { color: var(--gs-pine-ink); }
.inquiry-state[data-state='accepted'] { color: var(--gs-maritime-ink); }
.inquiry-state[data-state='pending'], .inquiry-state[data-state='review'] { color: var(--gs-brass-ink); }
.inquiry-record:not([data-selected='true']):not(:hover):not(:focus-visible) .row-chevron { opacity: 0; }
@container (width < 46rem) {
  .with-owner .inquiry-row { grid-template-columns: minmax(0, 1.3fr) minmax(0, 1.04fr) minmax(4.15rem, .67fr) minmax(0, .9fr) 1rem; }
  .inquiry-owner { display: none; }
  .inquiry-row { gap: .6rem; }
}
@container (width < 33rem) {
  .inquiry-columns { display: none; }
  .inquiry-record, .with-owner .inquiry-record {
    grid-template-columns: minmax(0, 1fr) minmax(0, auto);
    gap: .4rem .65rem;
    padding-inline: .65rem;
  }
  .inquiry-record > :first-child { font-size: .875rem; }
  .inquiry-state { grid-row: 1; grid-column: 2; justify-self: end; }
  .inquiry-buyer { grid-row: 2; grid-column: 1; font-size: .75rem; color: var(--gs-ink-secondary); }
  .inquiry-step { grid-row: 2; grid-column: 2; max-width: 8rem; font-size: .75rem; text-align: right; }
  .row-chevron { display: none; }
}
</style>
