<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { UiButton } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import AnalyticsTrendChart from './AnalyticsTrendChart.vue';
import { countCompleteWeeks, type WeeklySourcingSummary } from './weekly-sourcing';

const props = defineProps<{
  from: string;
  to: string;
  loading: boolean;
  errorMessage: string | null;
  summary?: WeeklySourcingSummary;
}>();
defineEmits<{ retry: [] }>();

const { t, te, locale } = useI18n();
const expanded = ref(false);
const visibleLimit = 5;
const stages = ['found', 'qualified', 'adopted'] as const;
const sources = computed(() => props.summary?.sources ?? []);
const visibleSources = computed(() => expanded.value ? sources.value : sources.value.slice(0, visibleLimit));
const weeks = computed(() => props.summary?.weeks ?? []);
const buckets = computed(() => weeks.value.map(week => ({
  bucket: week.from, discoveredCount: week.found, qualifiedCount: week.qualified,
})));
const hasGaps = computed(() => weeks.value.some(week => week.found === null || week.qualified === null));
const funnel = computed(() => stages.map((stage, index) => {
  const value = countCompleteWeeks(weeks.value, stage);
  const previous = index ? countCompleteWeeks(weeks.value, stages[index - 1]!) : null;
  const total = countCompleteWeeks(weeks.value, 'found');
  return { stage, value,
    width: value !== null && total && value <= total ? (value / total) * 100 : 0,
    rate: value !== null && previous && value <= previous ? value / previous : null,
  };
}));

const range = computed(() => {
  const format = new Intl.DateTimeFormat(locale.value, {
    timeZone: 'UTC', month: 'short', day: 'numeric',
    year: props.from.slice(0, 4) !== props.to.slice(0, 4) ? 'numeric' : undefined,
  });
  return t('analytics.finding.period', {
    from: format.format(new Date(props.from)), to: format.format(new Date(props.to)),
  });
});
const integer = computed(() => new Intl.NumberFormat(locale.value));
const percent = computed(() => new Intl.NumberFormat(locale.value, { style: 'percent', maximumFractionDigits: 1 }));

function count(value: number | null) {
  return value === null ? t('analytics.common.dash') : integer.value.format(value);
}

function sourceName(source: WeeklySourcingSummary['sources'][number]) {
  if (source.label) return source.label;
  if (!source.key) return t('analytics.finding.unknown');
  const path = `analytics.finding.providers.${source.key}`;
  return /^[a-z0-9_]+$/.test(source.key) && te(path) ? t(path) : source.key;
}
</script>

<template>
  <section class="min-w-0 space-y-4" data-gs-section="weekly-sourcing" :aria-busy="loading">
    <header class="flex flex-wrap items-baseline justify-between gap-2">
      <h2 class="text-lg font-semibold tracking-tight text-ink-primary">{{ t('analytics.finding.title') }}</h2>
      <p class="text-xs text-ink-secondary">{{ range }}</p>
    </header>
    <p v-if="summary?.incomplete" role="status" class="text-sm text-brass-ink">{{ t('analytics.finding.incomplete') }}</p>
    <p v-else-if="hasGaps" class="text-xs text-ink-secondary">{{ t('analytics.finding.gaps') }}</p>

    <div class="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <section class="min-w-0 rounded-xl border border-border-subtle p-4 sm:p-5">
        <h3 class="text-base font-semibold text-ink-primary">{{ t('analytics.editorial.funnel') }}</h3>
        <p class="mt-1 text-xs leading-5 text-ink-secondary">{{ t('analytics.editorial.funnelScope') }}</p>
        <p v-if="loading" role="status" class="py-6 text-sm text-ink-secondary">{{ t('analytics.common.loading') }}</p>
        <p v-else-if="errorMessage" role="alert" class="py-6 text-sm text-cinnabar-ink">{{ errorMessage }}</p>
        <template v-else>
          <dl class="mt-5 divide-y divide-border-subtle">
            <div v-for="item in funnel" :key="item.stage"
              class="grid grid-cols-[minmax(5.75rem,8rem)_minmax(0,1fr)_auto] items-center gap-3 py-3 text-sm sm:gap-4">
              <dt class="text-ink-primary">{{ t(`analytics.finding.${item.stage}`) }}</dt>
              <dd class="col-span-2 grid grid-cols-[minmax(0,1fr)_minmax(3.5rem,auto)] items-center gap-3 sm:gap-4">
                <span class="h-2 overflow-hidden rounded-full bg-surface-subtle" aria-hidden="true">
                  <span class="block h-full rounded-full bg-brand-vivid/65" :style="{ width: item.width + '%' }" />
                </span>
                <span class="gs-tabular flex flex-wrap items-baseline justify-end gap-x-3 text-end">
                  <strong class="font-semibold text-ink-primary">{{ count(item.value) }}</strong>
                  <span class="min-w-10 text-xs text-ink-secondary">
                    <span class="sr-only">{{ t('analytics.editorial.stepRate') }}</span>
                    {{ item.rate === null ? t('analytics.common.dash') : percent.format(item.rate) }}
                  </span>
                </span>
              </dd>
            </div>
          </dl>
          <RouterLink v-if="!sources.length && !summary?.incomplete" :to="ROUTES.SOURCING_TASKS"
            class="mt-4 inline-block text-xs text-brand-ink hover:underline focus-visible:outline-focus-ring">
            {{ t('analytics.finding.noDataHint') }}
          </RouterLink>
        </template>
      </section>

      <AnalyticsTrendChart class="rounded-xl border border-border-subtle p-4 sm:p-5" mode="source-yield" weekly
        :title="t('analytics.finding.byWeek')" :subtitle="t('analytics.finding.weeklyScope')" :source-yield-buckets="buckets"
        :loading="loading" :error-message="errorMessage" @retry="$emit('retry')" />
    </div>

    <section v-if="visibleSources.length" class="space-y-3">
      <h3 class="text-base font-semibold text-ink-primary">{{ t('analytics.finding.bySource') }}</h3>
      <div class="overflow-x-auto border-y border-border-subtle">
        <table class="gs-tabular w-full min-w-[420px] text-sm">
          <thead class="gs-table-head text-xs">
            <tr>
              <th scope="col" class="px-3 py-2.5 text-start font-medium">{{ t('analytics.editorial.source') }}</th>
              <th v-for="stage in stages" :key="stage" scope="col" class="px-3 py-2.5 text-end font-medium">{{ t(`analytics.finding.${stage}`) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="source in visibleSources" :key="source.key" class="border-t border-border-subtle">
              <th scope="row" class="wrap-anywhere px-3 py-2.5 text-start font-medium text-ink-primary">{{ sourceName(source) }}</th>
              <td v-for="stage in stages" :key="stage" class="px-3 py-2.5 text-end text-ink-secondary">{{ count(source[stage]) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-xs text-ink-secondary">{{ t('analytics.finding.hint') }}</p>
        <UiButton v-if="sources.length > visibleLimit" variant="ghost" size="xs" :aria-expanded="expanded" @click="expanded = !expanded">
          {{ expanded ? t('analytics.finding.less') : t('analytics.finding.all', { count: sources.length }) }}
        </UiButton>
      </div>
    </section>
  </section>
</template>
