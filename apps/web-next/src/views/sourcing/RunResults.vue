<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { computed, onMounted, ref, watch } from 'vue';
import { useMediaQuery } from '@vueuse/core';
import {
  ArrowRight, Building2, Check, ChevronDown, ChevronRight, CircleAlert, Clock3, ListFilter,
  PanelRightClose, PanelRightOpen, Plus, RefreshCw, Search,
} from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import type { LeadListItem } from '@/api/domains/customers';
import { sourcingApi } from '@/api/domains/sourcing';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiDialog, UiDrawer, UiInput } from '@/components/ui';
import { CompanyDualBadge, CountryFlagSvg } from '@/components/visual';
import { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import LeadContactActions from '../customers/LeadContactActions.vue';
import { useSessionStore } from '@/stores/session';
import LeadDetailDrawer from './LeadDetailDrawer.vue';
import SearchHistory from './SearchHistory.vue';
import type { SearchRecord } from './scope';
import { formatDateTime } from '@/utils/format';
import { countryName } from '@/utils/country';
import { marketLabel, runInProgress, runPhaseKey, runReference } from './presentation';
import RunProgress from './RunProgress.vue';
import VerticalPackSelector from './VerticalPackSelector.vue';
import { buckets, deliverySummary, loadAllCandidates, resultRows, scoreValue, verifyResult, type Bucket, type ResultRow } from './run-results';

const props = defineProps<{
  runId: string;
  icpId: string;
  taskName?: string;
  profileName?: string;
  records: SearchRecord[];
}>();
const emit = defineEmits<{
  progress: [runId: string];
  close: [];
  new: [];
  select: [record: SearchRecord];
  customer: [lead: LeadListItem];
  accepted: [lead: LeadListItem, navigate: boolean];
  updated: [];
}>();
const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const panel = ref<HTMLElement>();
onMounted(() => panel.value?.scrollIntoView?.({ block: 'start' }));

// The parent keys this panel by profile and run. Query keys follow discovery.progress invalidations.
const { runId, icpId } = props;
const resultQuery = useQuery({
  queryKey: [...queryKeys.sourcing.discoveryResultView(runId), icpId],
  queryFn: async ({ signal }) => verifyResult(await sourcingApi.getDiscoveryRunResultView(runId, signal), runId, icpId),
  retry: false,
  refetchInterval: query => runInProgress(query.state.data?.status) && !query.state.error ? 12_000 : false,
});
const detailQuery = useQuery({
  queryKey: queryKeys.sourcing.discoveryRun(runId),
  staleTime: 5_000,
  queryFn: async ({ signal }) => {
    const detail = await sourcingApi.getDiscoveryRun(runId, signal);
    if (detail?.id !== runId || detail.icpId !== icpId) throw new Error('Unrelated delivery');
    return detail;
  },
  retry: false,
  refetchInterval: query => runInProgress(query.state.data?.status) && !query.state.error ? 12_000 : false,
});
const result = computed(() => resultQuery.isError.value ? null : resultQuery.data.value);
const detail = computed(() => {
  const value = detailQuery.data.value;
  return !detailQuery.isError.value && value?.id === runId && value.icpId === icpId ? value : null;
});
const delivery = computed(() => deliverySummary(detail.value?.stats));
const status = computed(() => result.value?.status?.toUpperCase() || detail.value?.status?.toUpperCase());
const statusLabel = computed(() => {
  switch (status.value) {
    case 'DONE': return t('sourcing.tasks.runStatusDone');
    case 'PARTIAL': return t('sourcing.tasks.runStatusPartial');
    case 'FAILED': return t('sourcing.tasks.runStatusFailed');
    case 'CANCELLED': return t('sourcing.tasks.runStatusCancelled');
    default: return t(runInProgress(status.value) ? runPhaseKey(status.value) : 'sourcing.tasks.statusUnknown');
  }
});

const expanded = computed(() => route.query.full === '1' && !!result.value?.candidates.truncated);
const allJobs = useQuery({
  queryKey: computed(() => [...queryKeys.sourcing.discoveryRunJobs(runId), icpId, result.value?.candidates.total]),
  enabled: expanded,
  retry: false,
  queryFn: ({ signal }) => loadAllCandidates(
    cursor => sourcingApi.getDiscoveryRunJobs(runId, { cursor, limit: 200 }, signal),
    result.value!.candidates,
  ),
});
const rows = computed(() => {
  if (!result.value) return [];
  const all = expanded.value && !allJobs.isError.value ? allJobs.data.value : undefined;
  return resultRows(result.value, all ?? result.value.candidates.items, delivery.value.pending !== null);
});
// Group once per result snapshot, preserving delivery order even for an expanded run.
const grouped = computed(() => {
  const groups: Record<Bucket, ReturnType<typeof resultRows>> = {
    all: rows.value, match: [], pending: [], duplicate: [], excluded: [], other: [],
  };
  for (const row of rows.value) {
    if (row.bucket !== 'all') groups[row.bucket].push(row);
  }
  return groups;
});
const counts = computed(() => buckets.map(key => ({ key, count: grouped.value[key].length })));
const bucket = computed(() => buckets.find(key => key === route.query.bucket) ?? 'all');
const desktop = useMediaQuery('(min-width: 64rem)');
const session = useSessionStore();
const hasProgress = computed(() => ['progress', 'trace', 'events'].includes(String(route.query.tab)));
const tabs = ['all', 'unsaved', 'saved'] as const;
type ListMode = (typeof tabs)[number];
const saved = session.sessionResource('sourcing-result-return', () => new Map<string, {
  mode: ListMode; search: string; companyId?: string;
}>());
const returnKey = icpId + ':' + runId;
const previous = saved.get(returnKey);
saved.clear();
const mode = ref<ListMode>(previous?.mode ?? 'all');
const search = ref(previous?.search ?? '');
const historyOpen = ref(false);
const filtersOpen = ref(bucket.value !== 'all' || hasProgress.value);
const selectedId = ref<string | null | undefined>(previous?.companyId);
const filtered = computed(() => {
  const term = search.value.trim().toLowerCase();
  if (!term && mode.value === 'all') return grouped.value[bucket.value];
  return grouped.value[bucket.value].filter(row => {
    if (mode.value === 'saved' && !row.saved) return false;
    if (mode.value === 'unsaved' && (!row.lead || !row.now?.status || row.saved)) return false;
    if (!term) return true;
    const { name, domain, country } = row.candidate;
    return [name, domain, country, country && marketLabel(country, locale.value)]
      .some(value => value?.toLowerCase().includes(term));
  });
});
const size = 20;
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / size)));
const page = computed(() => Math.min(pages.value, Math.max(1, Math.floor(Number(route.query.rp)) || 1)));
const visible = computed(() => filtered.value.slice((page.value - 1) * size, page.value * size));
function canReach(row: ResultRow) {
  return !!detail.value && !delivery.value.restricted && !row.limited && row.saved && !!row.lead &&
    CONFIRMED_STATUSES.includes(row.lead.status?.toUpperCase() ?? '');
}
const progress = useLeadWhatsAppProgress(() => hasProgress.value ? [] :
  visible.value.flatMap(row => row.lead && canReach(row) ? [row.lead.id] : []));
// Use a single live package for the selected row. Filtering the list must not
// kick off a chain of detail requests while the salesperson is still typing.
const current = computed(() => {
  if (hasProgress.value) return;
  if (selectedId.value === undefined) return desktop.value && !search.value.trim() ? visible.value[0] : undefined;
  return visible.value.find(row => row.candidate.companyId === selectedId.value);
});
watch(current, row => {
  if (row && selectedId.value === undefined) selectedId.value = row.candidate.companyId;
}, { immediate: true });
const open = computed({
  get: () => !!current.value,
  set: value => { selectedId.value = value ? visible.value[0]?.candidate.companyId : null; },
});
const selectedLead = computed<LeadListItem | null>(() => {
  const row = current.value;
  if (!row) return null;
  if (row.lead) return row.lead;
  if (!row.score?.leadId) return null;
  const { name, domain, country, companyId } = row.candidate;
  return { id: row.score.leadId, icpId, canonicalCompanyId: companyId, company: { name, domain, country } };
});
function remember() {
  saved.set(returnKey, { mode: mode.value, search: search.value, companyId: current.value?.candidate.companyId });
}
function customer(lead: LeadListItem) {
  remember();
  emit('customer', lead);
}
function accepted(lead: LeadListItem, navigate: boolean) {
  if (navigate) remember();
  emit('accepted', lead, navigate);
}
function companyName(row: ResultRow) {
  return row.candidate.name || row.candidate.domain || t('sourcing.leads.unknownCompany');
}
function setMode(next: ListMode) {
  mode.value = next;
  show('all');
}
watch(search, () => { if (route.query.rp) show(bucket.value); });
function show(filter: Bucket, next = 1) {
  void router.replace({ query: { ...route.query, tab: undefined, bucket: filter === 'all' ? undefined : filter, rp: next > 1 ? next : undefined } });
}
function refresh() {
  void resultQuery.refetch();
  void detailQuery.refetch();
  if (expanded.value) void allJobs.refetch();
}
</script>

<template>
  <article id="sourcing-run-results" ref="panel" class="results scroll-mt-[50px] text-ink-primary" :class="{ 'has-company': desktop && open }" data-gs="sourcing-run-results">
    <div class="min-w-0 px-4 py-5 sm:px-7 sm:py-[26px]">
      <header class="mb-4 flex flex-wrap items-center justify-between gap-2 sm:mb-[22px]">
        <h2 class="text-base font-semibold tracking-tight">{{ t('sourcing.directory.viewing') }}</h2>
        <UiButton class="h-9 px-3.5" data-gs="sourcing-new-search" @click="emit('new')">
          <Plus :size="16" />{{ t('sourcing.start.again') }}
        </UiButton>
      </header>

      <section class="rounded-xl bg-shell p-4 sm:p-[19px]">
        <div class="flex flex-wrap items-center justify-between gap-1.5 text-xs text-ink-secondary">
          <span>{{ t('sourcing.start.searchRecord') }}</span>
          <button type="button" class="inline-flex cursor-pointer items-center gap-1 font-medium text-brand-ink hover:underline"
            aria-haspopup="dialog" data-gs="sourcing-switch-result" @click="historyOpen = true">
            {{ t('sourcing.directory.switch') }}<ChevronDown :size="14" />
          </button>
        </div>
        <h2 class="mt-2 break-words text-[19px] leading-snug font-semibold [overflow-wrap:anywhere]">
          {{ taskName || profileName || t('sourcing.start.searchRecord') }}
        </h2>
        <div class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-ink-secondary">
          <span v-if="profileName && profileName !== taskName" class="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
            <Building2 :size="15" class="shrink-0" />{{ profileName }}
          </span>
          <span v-if="detail || result" class="inline-flex items-center gap-1.5">
            <Clock3 :size="15" />{{ formatDateTime(detail?.createdAt || result?.completedAt, '—', 'MM-DD HH:mm') }}
          </span>
          <span v-if="status" class="inline-flex items-center gap-1.5">{{ statusLabel }}</span>
          <span v-if="result" class="gs-tabular">{{ t('sourcing.directory.companies', { n: result.candidates.total }) }}</span>
          <VerticalPackSelector
            v-if="detail?.verticalPackSnapshot"
            mode="readonly"
            compact
            :enabled="Boolean(detail?.verticalPackSnapshot)"
            :snapshot="detail.verticalPackSnapshot"
          />
        </div>
      </section>

      <div class="my-3 flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
        <p v-if="!detailQuery.isPending.value && !detail" role="alert" class="text-cinnabar-ink">{{ t('sourcing.results.deliveryError') }}</p>
        <p v-if="delivery.restricted" class="text-brass-ink">{{ t('sourcing.results.restricted') }}</p>
        <p v-if="runInProgress(status)">{{ t('sourcing.results.inProgress') }}</p>
        <p v-else-if="status && ['PARTIAL','FAILED','CANCELLED'].includes(status)">{{ t('sourcing.results.partial') }}</p>
        <template v-if="hasProgress || runInProgress(status)">
          <UiButton variant="outline" size="xs" @click="filtersOpen = true">
            {{ t('sourcing.tasks.runInspectProgress') }}
          </UiButton>
          <slot v-if="detail && result && detail.status === result.status" />
        </template>
      </div>

      <div v-if="result || detail" class="tools mb-3.5 mt-4 flex flex-wrap items-center justify-between gap-2">
        <div class="flex max-w-full flex-wrap items-center gap-1 text-[13px]">
          <button v-for="key in tabs" :key="key" type="button" class="filter rounded-lg px-2.5 py-1.5"
            :aria-pressed="mode === key && !hasProgress" :data-gs="'sourcing-result-' + key"
            @click="setMode(key)">
            {{ t('sourcing.directory.' + key) }}
            <span v-if="key === 'all'" class="gs-tabular ml-1 text-xs text-ink-muted">{{ rows.length }}</span>
          </button>
        </div>
        <div class="search-group flex min-w-0 items-center gap-1.5">
          <div v-if="!hasProgress" class="relative min-w-0 flex-1">
            <Search :size="15" class="pointer-events-none absolute top-2.5 left-3 text-ink-muted" />
            <UiInput v-model="search" type="search" class="h-[35px] rounded-lg border-border-default pl-8 text-[13px]"
              :aria-label="t('sourcing.directory.search')" :placeholder="t('sourcing.directory.search')" data-gs="sourcing-results-search" />
          </div>
          <UiButton :variant="filtersOpen || bucket !== 'all' ? 'secondary' : 'ghost'" class="size-[35px] shrink-0 p-0"
            :aria-expanded="filtersOpen" :title="t('sourcing.directory.tools')" :aria-label="t('sourcing.directory.tools')"
            data-gs="sourcing-result-filters" @click="filtersOpen = !filtersOpen">
            <ListFilter :size="16" />
          </UiButton>
        </div>
      </div>
      <section v-if="filtersOpen && (result || detail)" class="mb-4 space-y-3 rounded-lg border border-border-subtle p-3 text-xs text-ink-secondary">
        <div class="flex flex-wrap gap-1.5">
          <UiButton v-for="tab in (['results', 'progress', 'trace', 'events'] as const)" :key="tab"
            :variant="(route.query.tab || 'results') === tab ? 'secondary' : 'ghost'" size="xs"
            :aria-pressed="(route.query.tab || 'results') === tab"
            @click="router.replace({ query: { ...route.query, tab: tab === 'results' ? undefined : tab } })">
            {{ t('sourcing.history.' + tab) }}
          </UiButton>
        </div>
        <template v-if="!hasProgress">
          <div class="flex flex-wrap gap-1.5">
            <UiButton v-for="item in counts" :key="item.key" size="xs" :variant="bucket === item.key ? 'secondary' : 'ghost'"
              :aria-pressed="bucket === item.key" @click="show(item.key)">
              {{ t('sourcing.results.filter.' + item.key) }} · {{ item.count }}
            </UiButton>
          </div>
          <dl class="grid grid-cols-2 gap-3 border-y border-border-subtle py-3 sm:grid-cols-5">
            <div>
              <dt>{{ t('sourcing.results.candidates') }}</dt>
              <dd class="gs-tabular mt-1 text-base font-semibold text-ink-primary">{{ result?.candidates.total ?? '—' }}</dd>
            </div>
            <div v-for="key in (['locked', 'resumed', 'added', 'pending'] as const)" :key="key">
              <dt>{{ t('sourcing.results.' + key) }}</dt>
              <dd class="gs-tabular mt-1 text-base font-semibold text-ink-primary">{{ delivery[key] ?? '—' }}</dd>
            </div>
          </dl>
          <p class="leading-relaxed">{{ t('sourcing.results.scope') }} {{ t('sourcing.results.latestHint') }}</p>
          <p v-if="result && !result.scoring.thisRun.available">{{ t('sourcing.results.noScores') }}</p>
          <p v-else-if="result?.scoring.thisRun.truncated">{{ t('sourcing.results.scoresLimited', { shown: result.scoring.thisRun.items.length, total: result.scoring.thisRun.scoredCompanies }) }}</p>
        </template>
        <p class="text-ink-muted">{{ t('sourcing.results.title', { ref: runReference(runId) }) }}</p>
      </section>
      <RunProgress v-if="(result || detail) && hasProgress" :run-id="runId" :tab="String(route.query.tab)" @progress="emit('progress', $event)" />
      <template v-else>
        <p v-if="resultQuery.isPending.value" role="status" class="py-6 text-sm text-ink-muted">{{ t('sourcing.results.loading') }}</p>
        <p v-else-if="!result" role="alert" class="py-6 text-sm text-cinnabar-ink">{{ t('sourcing.results.error') }}</p>
        <p v-else-if="!result.candidates.total" role="status" class="py-6 text-sm text-ink-muted">{{ t('sourcing.results.empty') }}</p>
        <template v-else>
          <div v-if="rows.length < result.candidates.total" class="mb-3 flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
            <span>{{ t('sourcing.results.limited', { shown: rows.length, total: result.candidates.total }) }}</span>
            <UiButton v-if="!expanded" size="xs" variant="outline" @click="router.replace({ query: { ...route.query, full: '1' } })">
              {{ t('sourcing.results.loadAll') }}
            </UiButton>
            <span v-else-if="allJobs.isFetching.value" role="status">{{ t('sourcing.results.loading') }}</span>
            <span v-else-if="allJobs.isError.value" role="alert">{{ t('sourcing.results.moreError') }}</span>
          </div>
          <div v-if="visible.length" class="directory">
            <div class="result-row headings rounded-lg bg-shell text-xs text-ink-secondary">
              <span>{{ t('sourcing.directory.company') }}</span>
              <span>{{ t('sourcing.directory.judgment') }}</span>
              <span>{{ t('sourcing.directory.contact') }}</span>
            </div>
            <ul>
              <li v-for="row in visible" :key="row.candidate.companyId" data-gs="sourcing-result-row">
                <button type="button" class="result-row company w-full cursor-pointer text-left text-[13px] text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus-ring"
                  :aria-current="current === row ? 'true' : undefined" :aria-expanded="current === row"
                  :data-gs="row.saved ? 'sourcing-result-open' : 'sourcing-result-review'" @click="selectedId = row.candidate.companyId">
                  <span class="flex min-w-0 items-center gap-2.5">
                    <CompanyDualBadge :stable-id="row.candidate.companyId" :name="companyName(row)" />
                    <span class="min-w-0 space-y-1">
                      <strong class="block text-sm leading-snug font-semibold text-ink-primary [overflow-wrap:anywhere]">{{ companyName(row) }}</strong>
                      <span v-if="row.candidate.country" class="mt-1 flex items-center gap-1 text-xs">
                        <CountryFlagSvg :iso="row.candidate.country" decorative />{{ countryName(row.candidate.country, locale) }}
                      </span>
                    </span>
                  </span>
                  <span class="judgment min-w-0 [overflow-wrap:anywhere]">
                    {{ t('sourcing.results.filter.' + row.bucket) }}
                    <span v-if="scoreValue(row.score) !== null" class="gs-tabular"> · {{ t('sourcing.leads.scoreLabel', { score: scoreValue(row.score) }) }}</span>
                    <span v-if="row.candidate.name && row.candidate.domain" class="mt-1 block truncate text-xs text-ink-muted">{{ row.candidate.domain }}</span>
                  </span>
                  <span class="status flex flex-wrap items-center gap-1 text-xs">
                    <span v-if="row.saved" class="gs-triad-mint"><Check :size="13" />{{ t('sourcing.directory.saved') }}</span>
                    <span v-if="row.limited" class="inline-flex items-center gap-1 font-medium"
                      :class="['sanctions', 'suppressed'].includes(row.limited) ? 'text-cinnabar-ink' : 'text-brass-ink'">
                      <span class="size-1.5 rounded-full bg-current" />{{ t('sourcing.directory.' + row.limited) }}
                    </span>
                    <span v-else-if="!row.saved && delivery.restricted" class="text-brass-ink">{{ t('sourcing.directory.restricted') }}</span>
                    <span v-else-if="!row.saved && row.lead">{{ t('sourcing.directory.check') }}</span>
                    <span v-else-if="!row.saved" class="text-ink-muted">{{ t(row.score?.leadId ? 'sourcing.results.openSnapshot' : 'sourcing.results.noLead') }}</span>
                  </span>
                  <ChevronRight :size="15" class="tail" :class="current === row ? 'text-brand-ink' : 'text-ink-muted'" />
                </button>
                <LeadContactActions v-if="row.lead && canReach(row)" class="justify-end px-3 pb-1" compact
                  :lead-id="row.lead.id" :company-id="row.candidate.companyId" :allowed="progress.isLeadAllowed(row.lead.id)"
                  :latest="progress.getLatestProgress(row.lead.id)" />
              </li>
            </ul>
          </div>
          <div v-else class="space-y-3 py-8 text-center text-sm text-ink-muted">
            <p>{{ t('sourcing.results.noMatches') }}</p>
            <UiButton size="xs" variant="outline" @click="search = ''; setMode('all')">{{ t('sourcing.directory.clear') }}</UiButton>
          </div>
          <footer class="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
            <span class="gs-tabular">{{ t('sourcing.directory.companies', { n: filtered.length }) }}</span>
            <div v-if="pages > 1" class="flex items-center gap-2">
              <UiButton size="xs" variant="outline" :disabled="page === 1" @click="show(bucket, page - 1)">{{ t('sourcing.leads.prevPage') }}</UiButton>
              <span class="gs-tabular">{{ page }} / {{ pages }}</span>
              <UiButton size="xs" variant="outline" :disabled="page >= pages" @click="show(bucket, page + 1)">{{ t('sourcing.leads.nextPage') }}</UiButton>
            </div>
            <button v-if="visible.length" type="button" class="inline-flex min-h-8 cursor-pointer items-center gap-1 hover:text-brand-ink"
              @click="open = !open">
              {{ t(open ? 'sourcing.directory.expand' : 'sourcing.directory.inspect') }}
              <PanelRightClose v-if="open" :size="14" /><PanelRightOpen v-else :size="14" />
            </button>
          </footer>
        </template>
      </template>
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <slot v-if="!hasProgress && !runInProgress(status) && detail && result && detail.status === result.status" />
        <UiButton size="xs" variant="ghost" :loading="resultQuery.isFetching.value || detailQuery.isFetching.value" @click="refresh">
          <RefreshCw :size="14" />{{ t('sourcing.header.refresh') }}
        </UiButton>
        <UiButton v-if="!hasProgress" size="xs" variant="ghost" @click="router.replace({ query: { ...route.query, tab: 'progress' } }); filtersOpen = true">
          {{ t('sourcing.tasks.progressTitle') }} <ArrowRight :size="14" />
        </UiButton>
      </div>
      <section v-if="records.length" class="mt-6">
        <h3 class="mb-2 text-base font-semibold">{{ t('sourcing.directory.more') }}</h3>
        <SearchHistory compact :records="records.slice(0, 2)" @select="emit('select', $event)" />
      </section>
    </div>

    <div v-if="current" class="company-pane">
      <LeadDetailDrawer v-if="selectedLead" :page-progress="canReach(current) ? progress : undefined" v-model:open="open" :lead="selectedLead" :docked="desktop" :result-row="current"
        :contact-restricted="!detail || delivery.restricted" :checking-result="resultQuery.isFetching.value || detailQuery.isFetching.value || !detail"
        @customer="customer" @accepted="accepted" @updated="emit('updated')" />
      <UiDrawer v-else v-model:open="open" :docked="desktop" :title="t('sourcing.directory.companyInfo')">
        <div class="space-y-5 [overflow-wrap:anywhere]">
          <div class="flex items-center gap-3">
            <CompanyDualBadge :stable-id="current.candidate.companyId" :name="companyName(current)" />
            <div>
              <h2 class="text-lg font-semibold">{{ companyName(current) }}</h2>
              <p v-if="current.candidate.country" class="text-xs text-ink-secondary">{{ marketLabel(current.candidate.country, locale) }}</p>
            </div>
          </div>
          <p v-if="current.candidate.domain" class="text-sm text-ink-secondary">{{ current.candidate.domain }}</p>
          <div class="space-y-2 border-t border-border-subtle pt-5 text-[13px] text-ink-secondary">
            <h3 class="text-sm font-semibold text-ink-primary">{{ t('sourcing.directory.judgment') }}</h3>
            <p>{{ t('sourcing.results.filter.' + current.bucket) }}</p>
            <p class="flex items-start gap-2 text-brass-ink">
              <CircleAlert :size="16" class="mt-0.5 shrink-0" />{{ t('sourcing.directory.unlinked') }}
            </p>
          </div>
          <UiButton variant="outline" @click="open = false">{{ t('sourcing.directory.back') }}</UiButton>
        </div>
      </UiDrawer>
    </div>
    <UiDialog v-model:open="historyOpen" :title="t('sourcing.directory.switch')">
      <SearchHistory v-if="records.length" compact :records="records" @select="emit('select', $event)" />
      <p v-else class="text-sm text-ink-muted">{{ t('sourcing.directory.noOther') }}</p>
      <template #footer>
        <UiButton variant="outline" @click="emit('close')">{{ t('sourcing.start.history') }} <ArrowRight :size="14" /></UiButton>
      </template>
    </UiDialog>
  </article>
</template>

<style scoped>
.results { min-width: 0; }
.results > :first-child { container-type: inline-size; }
.results.has-company {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(22rem, 36vw, 32rem);
  align-items: start;
}
.company-pane { min-width: 0; }
.has-company .company-pane {
  position: sticky;
  top: 0;
  height: 100cqh;
}
.company-pane :deep(.gs-split-inspector) { height: 100%; }
.company-pane :deep(.gs-split-inspector > header h2) { font-size: 13px; }
.filter { cursor: pointer; }
.filter:hover, .filter[aria-pressed='true'] { background: var(--gs-bg-surface-subtle); color: var(--gs-ink-primary); }
.filter[aria-pressed='true'] { font-weight: 600; }
.search-group { width: 13.5rem; }
.result-row {
  display: grid;
  grid-template-columns: minmax(0, 1.28fr) minmax(0, 1fr) minmax(7rem, .55fr) 15px;
  gap: 15px;
  align-items: center;
  padding: .75rem;
}
.company {
  min-height: 84px;
  border-bottom: 1px solid var(--gs-border-subtle);
}
.company:hover { background: var(--gs-bg-surface-hover); }
.company[aria-current='true'] {
  border-color: transparent;
  border-radius: 8px;
  background: var(--gs-bg-row-selected);
  box-shadow: inset 3px 0 var(--gs-brand-vivid);
}
@container (width < 36rem) {
  .tools { align-items: stretch; }
  .search-group { order: -1; width: 100%; }
  .headings, .tail { display: none; }
  .company {
    grid-template-columns: minmax(0, 1fr) minmax(0, 30%);
    gap: .4rem;
    padding: .85rem .55rem;
  }
  .status { grid-column: 2; grid-row: 1; justify-content: flex-end; }
  .judgment { grid-row: 2; grid-column: 1 / -1; padding-left: 42px; font-size: 12px; }
  .judgment > span:last-of-type { max-width: 100%; }
}
</style>
