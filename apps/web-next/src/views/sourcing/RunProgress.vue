<script setup lang="ts">
import { useInfiniteQuery, useQuery } from '@tanstack/vue-query';
import { computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { sourcingApi, type DiscoveryRunTrace } from '@/api/domains/sourcing';
import { queryKeys } from '@/api/query-keys';
import { UiButton } from '@/components/ui';
import { formatDateTime } from '@/utils/format';
import { safeExternalHref } from '@/utils/url';
import { enriching, runInProgress, runPhaseKey } from './presentation';

const props = defineProps<{ runId: string; tab: string }>();
const { t, te } = useI18n();
const emit = defineEmits<{ progress: [runId: string] }>();
// The parent is keyed by run ID. No cursor or trace data is shared across runs.
const { runId } = props;
const progress = useQuery({
  queryKey: queryKeys.sourcing.discoveryProgress(runId),
  enabled: computed(() => props.tab === 'progress'),
  queryFn: async ({ signal }) => {
    const data = await sourcingApi.getDiscoveryRunProgress(runId, signal);
    if (data?.runId !== runId || !['legacy', 'streaming'].includes(String(data.pipelineMode)) ||
        typeof data.runStatus !== 'string') throw new Error('Unrelated progress snapshot');
    return data;
  },
  retry: false,
  refetchInterval: query => !query.state.error && (runInProgress(String(query.state.data?.runStatus)) ||
    enriching(query.state.data)) ? 6_000 : false,
});
const snapshot = computed(() => progress.data.value);
watch([snapshot, () => props.tab], ([data, tab]) => {
  if (tab === 'progress' && data?.runId === runId && progress.isSuccess.value) emit('progress', runId);
}, { immediate: true });
const stages = computed(() => snapshot.value?.stages as Record<string, Record<string, unknown>> | undefined);
function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : '—';
}
const stageLabels = computed(() => {
  const { l0Recall: recall, l1ExtractFit: fit, l2TopKEnrich: contacts } = stages.value ?? {};
  return [
    t('sourcing.tasks.progressL0Detail', { done: count(recall?.queriesCompleted),
      total: count(recall?.queriesTotal), recalled: count(recall?.candidatesRecalled) }),
    t('sourcing.tasks.progressL1Detail', { done: count(fit?.processed),
      total: count(fit?.total), match: count(fit?.fitMatch) }),
    t('sourcing.tasks.progressL2Detail', { done: count(contacts?.enriched),
      selected: count(contacts?.selected), contacts: count(contacts?.contactsFound) }),
  ];
});
const traces = useInfiniteQuery({
  queryKey: [...queryKeys.sourcing.discoveryRun(runId), 'trace'],
  enabled: computed(() => props.tab === 'trace'),
  initialPageParam: undefined as string | undefined,
  queryFn: async ({ signal, pageParam }) => {
    const page = await sourcingApi.getDiscoveryRunTrace(runId, pageParam, signal);
    if (!page.data.every(row => row?.id && typeof row.decisionType === 'string') ||
        (page.page?.hasMore && (!page.page.nextCursor || page.page.nextCursor === pageParam))) {
      throw new Error('Invalid trace page');
    }
    return page;
  },
  getNextPageParam: (page, _, __, cursors) => page.page?.hasMore && page.page.nextCursor &&
    !cursors.includes(page.page.nextCursor) ? page.page.nextCursor : undefined,
  retry: false,
});
const traceRows = computed(() => traces.data.value?.pages.flatMap(page => page.data) ?? []);

const events = useInfiniteQuery({
  queryKey: [...queryKeys.sourcing.discoveryRunEvents(runId), 'timeline'],
  enabled: computed(() => props.tab === 'events'),
  initialPageParam: 0,
  queryFn: async ({ signal, pageParam }) => {
    const page = await sourcingApi.getDiscoveryRunEvents(runId, { after: pageParam, limit: 50 }, signal);
    if (!Array.isArray(page?.events) || !Number.isSafeInteger(page.nextAfter) ||
        (page.events.length && (page.nextAfter <= pageParam || page.nextAfter !== page.events.at(-1)?.seq))) {
      throw new Error('Invalid event page');
    }
    return page;
  },
  getNextPageParam: page => page.events.length === 50 ? page.nextAfter : undefined,
  retry: false,
});
const eventRows = computed(() => events.data.value?.pages.flatMap(page => page.events) ?? []);
const timeline = computed(() => props.tab === 'trace' ? traces : events);

function label(group: 'sources' | 'reasons' | 'event', code?: string) {
  const key = 'sourcing.history.' + group + '.' + code;
  return t(code && /^[A-Za-z0-9_]+$/.test(code) && te(key) ? key : 'sourcing.history.' + group + '.other');
}
function decision(row: DiscoveryRunTrace) {
  const choice = row.chosenOption;
  if (row.decisionType === 'source.route') {
    const sources = Array.isArray(choice?.sources) ? choice.sources.map(value => label('sources', value)) : [];
    return sources.length ? t('sourcing.history.chosen', { sources: sources.join(' · ') }) : t('sourcing.history.noSources');
  }
  if (row.decisionType === 'fit.judge') {
    return t('sourcing.history.judged', { done: count(choice?.judged), total: count(choice?.batchSize),
      match: count(choice?.verdicts?.match), weak: count(choice?.verdicts?.weak), mismatch: count(choice?.verdicts?.mismatch) });
  }
  return t('sourcing.history.decision');
}
function reasons(row: DiscoveryRunTrace) {
  const items = Array.isArray(row.rejectedCandidates) ? row.rejectedCandidates : [];
  const groups = new Map<string, number>();
  for (const item of items) {
    const reason = label('reasons', item?.rejectReason);
    const text = row.decisionType === 'source.route' ? label('sources', item?.candidateRef) + ' · ' + reason : reason;
    groups.set(text, (groups.get(text) ?? 0) + 1);
  }
  return Array.from(groups, ([text, n]) => n > 1 ? text + ' × ' + n : text).join(' / ');
}
function evidence(row: DiscoveryRunTrace) {
  return Array.isArray(row.evidence) ? row.evidence.flatMap(item => {
    const url = safeExternalHref(item?.url);
    return url ? [url] : [];
  }) : [];
}
</script>

<template>
  <section v-if="tab === 'progress'" class="space-y-3 text-xs text-ink-secondary" data-gs="sourcing-run-progress-box">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <strong v-if="snapshot && !progress.isError.value">
        {{ runInProgress(String(snapshot.runStatus)) ? t(runPhaseKey(String(snapshot.runStatus))) : t('sourcing.tasks.progressTitle') }}
        · {{ formatDateTime(snapshot.updatedAt) }}
      </strong>
      <UiButton size="xs" variant="outline" :loading="progress.isFetching.value" @click="progress.refetch()">
        {{ t('sourcing.tasks.progressRefresh') }}
      </UiButton>
    </div>
    <p v-if="progress.isPending.value" role="status">{{ t('sourcing.tasks.progressLoading') }}</p>
    <p v-else-if="progress.isError.value" role="alert">{{ t('sourcing.tasks.progressError') }}</p>
    <p v-else-if="snapshot?.pipelineMode === 'legacy'">{{ t('sourcing.tasks.progressLegacyHint') }}</p>
    <template v-else>
      <div class="grid gap-3 sm:grid-cols-3">
        <div v-for="(item, i) in stageLabels" :key="i" class="space-y-1 border-t border-border-subtle py-3">
          <strong class="text-ink-primary">{{ t('sourcing.tasks.progressStageL' + i) }}</strong>
          <p class="gs-tabular">{{ item }}</p>
        </div>
      </div>
      <p v-if="enriching(snapshot)">{{ t('sourcing.history.enriching') }}</p>
    </template>
  </section>
  <section v-else class="space-y-3 text-xs text-ink-secondary" :data-gs="'sourcing-run-' + tab">
    <UiButton variant="outline" size="xs" :loading="timeline.isFetching.value" @click="timeline.refetch()">
      {{ t('sourcing.header.refresh') }}
    </UiButton>
    <p v-if="timeline.isPending.value" role="status">{{ t('sourcing.tasks.progressLoading') }}</p>
    <p v-if="timeline.isError.value" role="alert">{{ t('sourcing.history.error') }}</p>
    <p v-else-if="timeline.isSuccess.value && !(tab === 'trace' ? traceRows : eventRows).length">{{ t('sourcing.history.empty') }}</p>
    <ol v-if="tab === 'trace'" class="max-h-96 divide-y divide-border-subtle overflow-auto">
      <li v-for="row in traceRows" :key="row.id" class="space-y-1 py-3">
        <time>{{ formatDateTime(row.createdAt) }}</time>
        <p class="font-medium text-ink-primary">{{ decision(row) }}</p>
        <p v-if="row.reasonCode">{{ label('reasons', row.reasonCode) }}</p>
        <p v-if="row.rejectedCandidates?.length">{{ t('sourcing.history.skipped') }} · {{ reasons(row) }}</p>
        <a v-for="(url, i) in evidence(row)" :key="i" :href="url" target="_blank" rel="noopener noreferrer" class="mr-3 text-brand-ink underline">
          {{ t('sourcing.drawer.openSourceLink') }} {{ i + 1 }}
        </a>
      </li>
    </ol>
    <ol v-else class="max-h-96 divide-y divide-border-subtle overflow-auto">
      <li v-for="event in eventRows" :key="event.seq" class="flex flex-wrap gap-2 py-2" :class="{ 'text-cinnabar-ink': event.level === 'error' }">
        <time>{{ formatDateTime(event.at) }}</time><span>#{{ event.seq }} · {{ label('event', event.type) }}</span>
      </li>
    </ol>
    <UiButton v-if="timeline.hasNextPage.value" size="xs" variant="outline" :disabled="timeline.isFetching.value" @click="timeline.fetchNextPage()">
      {{ t('sourcing.history.more') }}
    </UiButton>
  </section>
</template>
