<script setup lang="ts">
import { UiBadge } from '@/components/ui';
import { IridescentBadge } from '@/components/visual';
import { ArrowRight, ChevronRight } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { formatDateTime } from '@/utils/format';
import { runInProgress, runPhaseKey, runReference } from './presentation';
import type { SearchRecord } from './scope';

defineProps<{ records: SearchRecord[]; compact?: boolean }>();
defineEmits<{ select: [record: SearchRecord] }>();
const { t } = useI18n();

function label(status?: string) {
  if (runInProgress(status)) return t(runPhaseKey(status));
  switch (status?.toUpperCase()) {
    case 'DONE': return t('sourcing.tasks.runStatusDone');
    case 'PARTIAL': return t('sourcing.tasks.runStatusPartial');
    case 'FAILED': return t('sourcing.tasks.runStatusFailed');
    case 'CANCELLED': return t('sourcing.tasks.runStatusCancelled');
    default: return t('sourcing.tasks.statusUnknown');
  }
}
</script>

<template>
  <ul class="@container min-w-0 text-ink-primary" :class="{ compact }">
    <li v-for="record in records" :key="record.runId">
      <button type="button" class="record group w-full rounded-lg bg-surface px-3 cursor-pointer border-b border-border-subtle text-left text-[13px] hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
        data-gs="sourcing-recent-record" @click="$emit('select', record)">
        <IridescentBadge :size="32" :icon="compact ? 'clock' : 'sourcing'" :variant="runInProgress(record.status) ? 'lavender' : 'mint'" />
        <strong class="min-w-0 truncate text-sm font-semibold group-hover:text-brand-ink" :title="record.name">
          {{ record.name || t('sourcing.tasks.historyReference', { reference: runReference(record.runId) }) }}
        </strong>
        <UiBadge v-if="!compact" class="status justify-self-start" :tone="runInProgress(record.status) ? 'info' :
          record.status?.toUpperCase() === 'DONE' ? 'success' : record.status?.toUpperCase() === 'FAILED' ? 'danger' : 'neutral'">
          {{ label(record.status) }}
        </UiBadge>
        <time :datetime="record.startedAt" class="gs-tabular text-xs text-ink-muted" :title="formatDateTime(record.startedAt)">
          {{ formatDateTime(record.startedAt, '—', 'MM-DD HH:mm') }}
        </time>
        <span class="action flex items-center gap-2 text-ink-secondary group-hover:text-brand-ink">
          <ChevronRight v-if="compact" :size="15" />
          <template v-else><span>{{ t('sourcing.start.view') }}</span><ArrowRight :size="15" /></template>
        </span>
      </button>
    </li>
  </ul>
</template>

<style scoped>
.record {
  display: grid;
  grid-template-columns: auto minmax(0, 1.5fr) 1fr 1fr auto;
  align-items: center;
  gap: 1rem;
  min-height: 64px;
  padding-block: .65rem;
}
.compact .record {
  min-height: 64px;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: .2rem .75rem;
}
.compact .record > :first-child, .compact .action { grid-row: 1 / 3; }
.compact .action { grid-column: 3; }
.compact time { grid-column: 2; }
@container (width < 40rem) {
  .record { grid-template-columns: auto minmax(0, 1fr) auto; gap: .25rem .65rem; min-height: 70px; }
  .record > :first-child, .action { grid-row: 1 / 3; }
  .action { grid-column: 3; }
  .action > span { display: none; }
  .status, time { grid-column: 2; }
  .record:has(.status) > :first-child, .record:has(.status) .action { grid-row: 1 / 4; }
}
</style>
