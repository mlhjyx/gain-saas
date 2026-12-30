<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuery } from '@tanstack/vue-query';
import { sourcingApi } from '@/api/domains/sourcing';
import { queryKeys } from '@/api/query-keys';
import { GainIcon } from '@/components/visual';
import { enriching, runInProgress } from './presentation';

// The parent keys this strip by run. Reuse the same snapshot as RunProgress.
const { runId } = defineProps<{ runId: string }>();
defineEmits<{ open: [] }>();
const { t } = useI18n();
const progress = useQuery({
  queryKey: queryKeys.sourcing.discoveryProgress(runId),
  queryFn: async ({ signal }) => {
    const snapshot = await sourcingApi.getDiscoveryRunProgress(runId, signal);
    if (snapshot.runId !== runId || typeof snapshot.runStatus !== 'string' ||
      !['streaming', 'legacy'].includes(String(snapshot.pipelineMode))) throw new Error('Unrelated run');
    return snapshot;
  },
  retry: false,
  refetchInterval: query => !query.state.error && (runInProgress(String(query.state.data?.runStatus)) ||
    enriching(query.state.data)) ? 6000 : false,
});
const active = computed(() => !progress.data.value || runInProgress(String(progress.data.value.runStatus)) || enriching(progress.data.value));
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : '—';
const stats = computed(() => {
  const stages = progress.data.value?.stages as Record<string, Record<string, unknown>> | undefined;
  const recall = stages?.l0Recall;
  return { searches: count(recall?.queriesCompleted) + '/' + count(recall?.queriesTotal),
    candidates: count(recall?.candidatesRecalled), matches: count(stages?.l1ExtractFit?.fitMatch), contacts: count(stages?.l2TopKEnrich?.contactsFound) };
});
</script>

<template>
  <button v-if="active" type="button" class="flex min-h-9 w-full cursor-pointer flex-wrap items-center gap-x-5 gap-y-1 bg-[var(--gs-irid-lav)] px-4 py-2 text-xs text-[var(--gs-irid-ink)]"
    data-gs="sourcing-live-strip" @click="$emit('open')">
    <strong class="inline-flex items-center gap-2"><span class="size-1.5 rounded-full bg-current motion-safe:animate-pulse" />{{ t('sourcing.suite.live') }}</strong>
    <span v-if="progress.isError.value">{{ t('sourcing.leads.retryBtn') }}</span>
    <template v-else>
      <span v-for="(value, name) in stats" :key="name" class="tabular-nums">{{ t('sourcing.suite.' + name) }} {{ value }}</span>
    </template>
    <span class="ml-auto inline-flex items-center gap-1">{{ t('sourcing.tasks.progressTitle') }}<GainIcon name="chevronRight" :size="14" /></span>
  </button>
</template>
