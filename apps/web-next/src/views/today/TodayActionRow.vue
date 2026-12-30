<script setup lang="ts">
import { computed } from 'vue';
import { CompanyDualBadge, GainIcon, IridescentBadge, type GainIconName } from '@/components/visual';
import { useI18n } from 'vue-i18n';
import type { TodayAction } from './today-agenda';

const props = defineProps<{ row: TodayAction; selected: boolean; preview?: boolean }>();
const { t } = useI18n();
const icons: Record<TodayAction['kind'], GainIconName> = {
  approval: 'sourcing', lookup: 'customers', reminder: 'clock', handover: 'customers', discount: 'quote',
};
const company = computed(() => {
  const { row } = props;
  if (row.kind === 'approval' || row.kind === 'lookup') {
    return { id: row.item.canonicalCompanyId, name: row.subtitle };
  }
  if (row.kind === 'discount') return { id: row.item.projectId, name: row.item.buyerName || row.title };
  if (row.kind === 'handover') return { id: row.item.projectId, name: row.title };
  return null;
});
const signal = computed(() => {
  const { row } = props;
  if (row.kind === 'approval') {
    if (row.item.requiresPaidExecution) return t('todayDesk.paidLookup');
    return t(row.item.actionKind === 'verify' ? 'todayDesk.verifyExisting' : 'todayDesk.reuseLookup');
  }
  if (row.kind === 'discount') return t('todayDesk.special');
  return row.meta;
});
</script>

<template>
  <button
    type="button"
    class="task-row group" :class="{ 'bg-surface-subtle': preview }"
    :aria-pressed="selected"
    aria-controls="today-task-detail"
    :data-gs="preview ? 'today-next-lookup' : row.kind === 'approval' ? 'today-lookup-row' : 'today-' + row.kind + '-row'"
  >
    <CompanyDualBadge v-if="company" :stable-id="company.id" :name="company.name" :pin-icon="icons[row.kind]" />
    <IridescentBadge v-else :icon="icons[row.kind]" :size="40" variant="sky" />
    <span class="min-w-0">
      <span class="block wrap-anywhere text-sm font-semibold leading-snug text-ink-primary">{{ row.title }}</span>
      <span class="mt-1 block wrap-anywhere text-xs text-ink-secondary">{{ row.subtitle }}</span>
    </span>
    <span class="task-time gs-tabular rounded-md border border-border-subtle px-2 py-1 text-xs"
      :class="row.attention ? 'bg-brass-bg text-brass-ink' : 'text-ink-secondary'">
      {{ signal }}
    </span>
    <GainIcon name="chevronRight" :size="15" class="task-arrow text-ink-muted group-hover:text-brand-ink" />
  </button>
</template>

<style scoped>
.task-row {
  display: grid;
  width: 100%;
  min-height: 4.5rem;
  grid-template-columns: auto minmax(0, 1fr) minmax(0, auto) auto;
  align-items: center;
  gap: 0.875rem;
  padding: 0.75rem 0.875rem;
  cursor: pointer;
  text-align: start;
  border-bottom: 1px solid var(--gs-border-subtle);
}
.task-row:hover {
  background: var(--gs-bg-surface-hover);
}
.task-row[aria-pressed='true'] {
  background: var(--gs-bg-surface-hover);
  border-radius: 0.625rem;
  border-color: transparent;
}
.task-row:focus-visible {
  outline: 2px solid var(--gs-focus-ring);
  outline-offset: 2px;
}
.task-time {
  text-align: end;
  overflow-wrap: anywhere;
  max-width: 8.5rem;
}
@container agenda (width < 24rem) {
  .task-row {
    grid-template-columns: auto minmax(0, 1fr) auto;
    padding: 0.75rem;
    gap: 0.25rem 0.625rem;
  }
  .task-time {
    grid-column: 2;
    max-width: none;
    justify-self: start;
    text-align: start;
  }
  .task-arrow {
    grid-column: 3;
    grid-row: 1 / 3;
  }
}
</style>
