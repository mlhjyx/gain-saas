<script setup lang="ts">
import { useInfiniteQuery } from '@tanstack/vue-query';
import {
  createColumnHelper,
  getCoreRowModel,
  getSortedRowModel,
  useVueTable,
} from '@tanstack/vue-table';
import { createReusableTemplate, useDebounceFn, useMediaQuery, useRafFn } from '@vueuse/core';
import dayjs from 'dayjs';
import { ArrowRight, ArrowUpDown, ChartColumn, ChevronDown, ContactRound, FilterX, Globe, RefreshCw, Search } from '@lucide/vue';
import { PopoverRoot, PopoverTrigger, PopoverPortal, PopoverContent } from 'reka-ui';
import { useShortcut } from '@/composables/useShortcuts';
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch, watchEffect, type ComputedRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  channelFilters, contactFilters, customerProfileRoute, customerTabs, directoryView, listCountry,
  listPage, listPageSize, listQuery, listSorting, pageSizes, parseTab, type ContactFilter, type DirectoryView,
} from '@/domains/customers/customer-navigation';
import { normalizeLead, matchesTab, matchesChannel, type CustomerTableRow } from './customer-directory-model';
import CustomerDirectoryRows from './CustomerDirectoryRows.vue';
import CustomerSegments from './CustomerSegments.vue';
import { customersApi, type LeadListItem } from '@/api/domains/customers';
import { queryKeys } from '@/api/query-keys';
import { VisualPrismArt } from '@/components/visual';
import { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import { formatCountryLabel } from '@/utils/country';
import { UiButton, UiInput, UiSelect, type SelectOption } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import CustomerDirectoryHeader from './CustomerDirectoryHeader.vue';

// 异步懒加载右侧详情抽屉，保持客户列表首屏轻量
const RecentConversations = defineAsyncComponent(() => import('./RecentConversations.vue'));
const CustomerDetailDrawer = defineAsyncComponent(() => import('./CustomerDetailDrawer.vue'));

const { t, te, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const sessionStore = useSessionStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const desktop = useMediaQuery('(min-width: 48rem)');
const canSplit = useMediaQuery('(min-width: 64rem)');
const [DefineScanControls, ScanControls] = createReusableTemplate();
const channelPopoverOpen = ref(false);

async function clearChannels() {
  await changeFilters({ reach: [] });
  await nextTick();
  if (channelPopoverOpen.value) document.querySelector<HTMLInputElement>('[data-reach]')?.focus({ preventScroll: true });
}

const recent = computed(() => route.query.view === 'recent');
const view = computed(() => directoryView(route.query.view));
const legacyFocus = computed(() => route.query.view === 'focus');
// Preserve the filtered row model when only the page or drawer URL changes.
const reachKey = computed(() => route.query.reach);
const reach = computed(() => contactFilters(reachKey.value, isAdmin.value));
const channelOptions = computed(() => channelFilters.filter(k => k !== 'verified' || isAdmin.value));
function toggleChannel(key: ContactFilter) {
  if (reach.value.includes(key)) {
    changeFilters({ reach: reach.value.filter(k => k !== key) });
  } else {
    changeFilters({ reach: key === 'missing' ? ['missing'] : [...reach.value.filter(k => k !== 'missing'), key] });
  }
}
const activeTab = computed(() => parseTab(route.query.tab));
const routeSearch = computed(() => typeof route.query.q === 'string' ? route.query.q.trim() : '');
const appliedSearch = computed(() => routeSearch.value.toLowerCase());
const searchInput = ref(routeSearch.value);
const selectedCountry = computed(() => listCountry(route.query.country));
// Keep TanStack's sort state stable when pagination or a drawer changes the URL.
const sortKey = computed(() => route.query.sort);
const sorting = computed(() => listSorting(sortKey.value));
const pageNumber = computed(() => listPage(route.query.page));
const activeDrawerKey = computed(() => typeof route.query.drawer === 'string' ? route.query.drawer.trim() : '');
const { selectedIds: selectedRowIds, selectedOnly, pageBeforeSelectedOnly } =
  sessionStore.sessionResource('customer-directory-selection', () => ({
    selectedIds: ref(new Set<string>()),
    selectedOnly: ref(false),
    pageBeforeSelectedOnly: ref(1),
  }));
const scanPaused = ref(false);
const loadAllMarkets = ref(false);
const pageSize = computed(() => listPageSize(route.query.perPage));

function currentListQuery(patch: Partial<Parameters<typeof listQuery>[0]> = {}) {
  return listQuery({
    tab: activeTab.value,
    reach: reach.value,
    perPage: route.query.perPage ? pageSize.value : undefined,
    view: view.value,
    search: searchInput.value,
    country: selectedCountry.value,
    sorting: sorting.value,
    page: pageNumber.value,
    ...patch,
  });
}

function changeFilters(patch: Partial<Parameters<typeof listQuery>[0]>) {
  if (patch.tab === activeTab.value && Object.keys(patch).length === 1) return;
  scanPaused.value = false;
  const query = currentListQuery({ page: 1, ...patch });
  if (activeDrawerKey.value) query.drawer = activeDrawerKey.value;
  return router.replace({ path: ROUTES.CUSTOMERS, query });
}

function switchView(next: DirectoryView) {
  if (next === view.value) return;
  const query = currentListQuery({ view: next });
  if (activeDrawerKey.value) query.drawer = activeDrawerKey.value;
  void router.replace({ path: ROUTES.CUSTOMERS, query });
}

const debouncedSyncSearch = useDebounceFn((value: string) => {
  if (route.path !== ROUTES.CUSTOMERS || recent.value || value !== searchInput.value || routeSearch.value === value.trim()) return;
  selectedOnly.value = false;
  changeFilters({ search: value });
}, 300);
watch(routeSearch, (value, oldValue) => {
  if (route.path !== ROUTES.CUSTOMERS || recent.value) return;
  if (oldValue !== undefined && value !== oldValue) selectedOnly.value = false;
  searchInput.value = value;
  scanPaused.value = false;
});

function cycleSortPreset() {
  const sort = sorting.value[0]?.id;
  const id = sort === 'score' ? 'updatedAt' : sort === 'updatedAt' ? 'companyName' : 'score';
  changeFilters({ sorting: [{ id, desc: id !== 'companyName' }] });
}
const activeSortLabel = computed(() => {
  if (sorting.value[0]?.id === 'updatedAt') return t('workbench.customers.toolbarSortUpdated');
  if (sorting.value[0]?.id === 'companyName') return t('workbench.customers.toolbarSortName');
  return t('workbench.customers.toolbarSortScore');
});

// The deployed /leads API supports a cursor but no free text or country query.
// Fetch further pages serially only as needed. Never report an incomplete scan as an empty result.
const leadsQuery = useInfiniteQuery({
  queryKey: [...queryKeys.customers.leads({ limit: 100 }), 'pages'],
  initialPageParam: undefined as string | undefined,
  queryFn: ({ signal, pageParam }) => customersApi.listLeads({ limit: 100, cursor: pageParam }, signal),
  getNextPageParam: ({ page }, _pages, _before, cursors) =>
    page?.hasMore && page.nextCursor && !cursors.includes(page.nextCursor) ? page.nextCursor : undefined,
  enabled: computed(() => !recent.value && sessionStore.isAuthenticated && !sessionStore.isIdentityOnly),
  staleTime: 30_000,
});
const rawLeads = computed<LeadListItem[]>(() => {
  const rows = new Map<string, LeadListItem>();
  for (const page of leadsQuery.data.value?.pages ?? []) {
    for (const lead of page.data) rows.set(lead.id, lead);
  }
  return [...rows.values()];
});
const cursorStalled = computed(() => {
  const last = leadsQuery.data.value?.pages.at(-1);
  return Boolean(last && !leadsQuery.hasNextPage.value && (!last.page || last.page.hasMore || last.page.truncated));
});
const incomplete = computed(() => leadsQuery.hasNextPage.value || cursorStalled.value || leadsQuery.isError.value);

// ── 表格行归一化模型 ──

// Cursor loads share unchanged records. Reuse their view models without keeping
// discarded pages alive. Computed rows also track changes to the localized fallback.
const rowModels = new WeakMap<LeadListItem, ComputedRef<CustomerTableRow>>();
const normalizedRows = computed(() => rawLeads.value.map((lead) => {
  let model = rowModels.get(lead);
  if (!model) {
    model = computed(() => normalizeLead(lead, isAdmin.value, t('workbench.common.unknownCompany')));
    rowModels.set(lead, model);
  }
  return model.value;
}));

// Keep the selected market visible while its matching page is still loading.
watch(incomplete, (partial) => { if (!partial) loadAllMarkets.value = false; });
const countryOptions = computed<SelectOption[]>(() => {
  const codes = new Set<string>();
  for (const row of normalizedRows.value) {
    if (row.country) codes.add(row.country);
  }
  if (selectedCountry.value !== 'all') codes.add(selectedCountry.value);
  const sorted = [...codes].sort();
  return [
    { value: 'all', label: t('workbench.customers.marketShort') },
    ...sorted.map((code) => ({ value: code, label: formatCountryLabel(code, locale.value) })),
  ];
});

const summary = computed(() => {
  const rows = normalizedRows.value;
  const channels = rows.filter(row => row.hasChannel).length;
  return {
    customers: rows.length,
    people: rows.reduce((n, row) => n + row.people, 0),
    ...(isAdmin.value ? { named: rows.filter(row => row.named).length } : { missing: rows.length - channels }),
    channels,
  };
});
const statsLabel = computed(() => [
  t('workbench.customers.statsCompanies', { count: summary.value.customers }),
  'named' in summary.value ? t('workbench.customers.statsEmails', { count: summary.value.named })
    : t('workbench.customers.statsChannels', { count: summary.value.channels }),
].join(' · '));

const filteredRows = computed<CustomerTableRow[]>(() => {
  const q = appliedSearch.value;
  return normalizedRows.value.filter((row) => {
    if (selectedOnly.value) return selectedRowIds.value.has(row.leadId);
    if (!matchesTab(row, activeTab.value)) return false;
    if (!reach.value.every(key => matchesChannel(row, key))) return false;
    if (selectedCountry.value !== 'all' && row.country !== selectedCountry.value) return false;
    if (!q) return true;
    return (
      row.companyName.toLowerCase().includes(q) ||
      (row.domain?.toLowerCase().includes(q) ?? false) ||
      formatCountryLabel(row.country, locale.value).toLowerCase().includes(q) ||
      (row.country?.toLowerCase().includes(q) ?? false)
    );
  });
});

const hasActiveFilters = computed(
  () =>
    selectedOnly.value || activeTab.value !== 'all' || reach.value.length > 0 ||
    appliedSearch.value.length > 0 ||
    selectedCountry.value !== 'all',
);

async function resetFilters() {
  searchInput.value = '';
  selectedOnly.value = false;
  await changeFilters({ tab: 'all', search: '', country: 'all', reach: [] });
  // Wait for the unfiltered, sorted table before resolving the customer's page.
  await nextTick();
  if (route.path === ROUTES.CUSTOMERS && !hasActiveFilters.value && locatePage.value) {
    await changeFilters({ page: locatePage.value });
  }
}

function locateDrawer() {
  if (drawerIndex.value < 0) void resetFilters();
  else if (locatePage.value) void changeFilters({ page: locatePage.value });
}

function showSelectedRows() {
  if (!selectedOnly.value) pageBeforeSelectedOnly.value = pageNumber.value;
  selectedOnly.value = !selectedOnly.value;
  changeFilters({ page: selectedOnly.value ? 1 : pageBeforeSelectedOnly.value });
}

function clearSelection() {
  selectedRowIds.value = new Set();
  if (selectedOnly.value) showSelectedRows();
}

// ── 当前会话的跨页勾选 ──

function toggleRowSelection(leadId: string, checked: boolean) {
  const next = new Set(selectedRowIds.value);
  if (checked) next.add(leadId);
  else next.delete(leadId);
  selectedRowIds.value = next;
  if (!next.size && selectedOnly.value) showSelectedRows();
}

const selectedCount = computed(() => selectedRowIds.value.size);
const showChips = computed(() => selectedCount.value > 0);

// ── 右侧详情抽屉状态与主键解析 ──

const drawerOpen = computed({
  get: () => Boolean(activeDrawerRow.value),
  set: (val: boolean) => {
    if (val || route.path !== ROUTES.CUSTOMERS) return;
    if (!activeDrawerKey.value) return;
    const target = { path: ROUTES.CUSTOMERS, query: currentListQuery() };
    if (router.options.history.state.back === router.resolve(target).fullPath) router.back();
    else void router.replace(target);
  },
});

const activeDrawerRow = computed<CustomerTableRow | null>(() => {
  if (recent.value) return null;
  if (!activeDrawerKey.value) return legacyFocus.value ? visibleRows.value[0]?.row ?? null : null;
  const exactLead = normalizedRows.value.find(r => r.leadId === activeDrawerKey.value);
  if (exactLead || incomplete.value) return exactLead ?? null;
  // Old bookmarks sometimes carried a company ID. Several product lines can
  // refer to the same buyer, so do not silently choose a lead on their behalf.
  const matches = normalizedRows.value.filter(r => r.companyId === activeDrawerKey.value);
  return matches.length === 1 ? matches[0] ?? null : null;
});

const split = computed(() => canSplit.value && drawerOpen.value);
const drawerLeadId = computed(() => activeDrawerRow.value?.leadId ?? null);
const drawerCompanyId = computed(() => activeDrawerRow.value?.companyId ?? null);

function openRowDrawer(row: CustomerTableRow, page = pageNumber.value) {
  const target = { path: ROUTES.CUSTOMERS, query: { ...currentListQuery({ page }), drawer: row.leadId } };
  if (drawerOpen.value) void router.replace(target);
  else void router.push(target);
}

function getFullDetailRoute(row: CustomerTableRow) {
  return customerProfileRoute(row.leadId, isAdmin.value ? row.companyId : null, currentListQuery());
}

function formatStatusLabel(status: string): string {
  const key = `workbench.customers.statusLabels.${status}`;
  return te(key) ? t(key) : t('workbench.customers.statusLabels.pending');
}

const countryLabels = computed(() => new Map(countryOptions.value.map(({ value }) => [value, formatCountryLabel(value, locale.value, false)])));

function formatUpdatedDate(iso: string | null): string {
  if (!iso) return '—';
  const d = dayjs(iso);
  return d.isValid() ? d.format('MM-DD HH:mm') : '—';
}

const columnHelper = createColumnHelper<CustomerTableRow>();

// The fixed columns use compiled cells below. TanStack supplies column
// ordering and sorting without mounting a render component for every cell.
const columns = [
  columnHelper.accessor('companyName', {}),
  columnHelper.accessor('score', {}),
  columnHelper.accessor('updatedAt', {}),
];

const table = useVueTable({
  get data() {
    return filteredRows.value;
  },
  columns,
  state: {
    get sorting() {
      return sorting.value;
    },
  },
  onSortingChange: (updater) => {
    changeFilters({ sorting: typeof updater === 'function' ? updater(sorting.value) : updater });
  },
  enableMultiSort: false,
  enableSortingRemoval: false,
  getRowId: (row) => row.leadId,
  getCoreRowModel: getCoreRowModel(),
  getSortedRowModel: getSortedRowModel(),
});

// Follow the order actually displayed after filtering and TanStack sorting.
const orderedRows = computed(() => table.getRowModel().rows);
const drawerIndex = computed(() => orderedRows.value.findIndex((row) => row.id === drawerLeadId.value));
const locatePage = computed(() => {
  if (drawerIndex.value < 0) return;
  const page = Math.floor(drawerIndex.value / pageSize.value) + 1;
  return page !== pageNumber.value ? page : undefined;
});
const listPane = ref<HTMLElement | null>(null);
const pageStart = computed(() => (pageNumber.value - 1) * pageSize.value);
const visibleRows = computed(() => {
  const countries = countryLabels.value;
  const statuses = new Map<string, string>();
  const dates = new Map<string | null, string>();
  return orderedRows.value.slice(pageStart.value, pageStart.value + pageSize.value).map(({ original: row }) => {
    if (!statuses.has(row.status)) statuses.set(row.status, formatStatusLabel(row.status));
    const country = row.country ? countries.get(row.country) : '';
    if (!dates.has(row.updatedAt)) dates.set(row.updatedAt, formatUpdatedDate(row.updatedAt));
    return {
      row,
      subtitle: country || row.domain || t('workbench.common.unknownRegion'),
      statusLabel: statuses.get(row.status)!,
      updated: dates.get(row.updatedAt)!,
    };
  });
});
const progress = useLeadWhatsAppProgress(() => recent.value ? [] : visibleRows.value.flatMap(({ row }) =>
  row.companyId && !row.paused ? [{ leadId: row.leadId, status: row.status.toUpperCase() }] : []));
// Paint the first screen before building the rest of a new page. All rows are
// then mounted in order and stay mounted for find-in-page and keyboard access.
// In-place refreshes never collapse an existing list or move the inspector.
const rowLimit = ref<number>(pageSize.value);
const paintedRows = computed(() => visibleRows.value.slice(0, rowLimit.value));
const remainingRows = computed(() => visibleRows.value.length - paintedRows.value.length);
const { resume: fillPage, pause: pauseFill } = useRafFn(({ delta }) => {
  if (!delta) return; // The first callback still precedes the first paint.
  rowLimit.value = Math.min(rowLimit.value + (delta > 24 ? 4 : split.value ? 6 : 8), pageSize.value);
  if (!remainingRows.value) finishPage();
}, { immediate: false });

function finishPage() {
  pauseFill();
  rowLimit.value = pageSize.value;
}

watch([pageNumber, pageSize, view, () => visibleRows.value.length > 0], ([page], [previous]) => {
  finishPage();
  const rowHeight = split.value ? 56 : desktop.value ? 60 : 96;
  // Page changes release the previous page of channel and chat controls.
  // Keep that frame small, then fill the viewport in batches.
  const turning = previous != null && previous !== page;
  const firstScreen = turning ? 3
    : Math.ceil((listPane.value?.clientHeight || window.innerHeight) / rowHeight) + 2;
  if (visibleRows.value.length <= firstScreen || (!turning && listPane.value?.scrollTop) ||
    (activeDrawerKey.value && drawerIndex.value - pageStart.value >= firstScreen)) return;
  rowLimit.value = firstScreen;
  fillPage();
}, { immediate: true });
watch(desktop, finishPage);
// A page turn also changes the drawer key. Only force rendering for a target
// that is still outside the painted rows (e.g. a deep link or a backward step).
watch(drawerIndex, (index) => {
  if (index >= pageStart.value + rowLimit.value && index < pageStart.value + pageSize.value) finishPage();
});
watch([pageNumber, pageSize, view, activeTab, selectedCountry, appliedSearch, reachKey, sortKey, selectedOnly], () => {
  if (listPane.value) listPane.value.scrollTop = 0;
});

const hasNextPage = computed(() => orderedRows.value.length > pageStart.value + pageSize.value);
const globalOrder = computed(() => sorting.value[0]?.id !== 'score' || !sorting.value[0]?.desc);
const scanError = computed(() => leadsQuery.isError.value || cursorStalled.value);
const scanning = computed(() => !recent.value && !selectedOnly.value && !scanPaused.value &&
  leadsQuery.hasNextPage.value && !leadsQuery.isError.value && (
    (activeDrawerKey.value && !activeDrawerRow.value) ||
    !hasNextPage.value || globalOrder.value || loadAllMarkets.value
  ));

const scanStatus = computed(() => scanError.value || scanning.value
  ? t(scanError.value ? 'workbench.customers.partialError' : 'workbench.customers.searchingMore', { count: rawLeads.value.length })
  : '');

watchEffect(() => {
  if (scanning.value && !leadsQuery.isFetching.value && route.path === ROUTES.CUSTOMERS) {
    void leadsQuery.fetchNextPage({ cancelRefetch: false });
  }
});

// Release offscreen controls separately from the route update. Keeping the
// first screen mounted preserves focus and scroll height during the handoff.
let pendingTurn = 0;
function cancelTurn() {
  if (!pendingTurn) return;
  cancelAnimationFrame(pendingTurn);
  pendingTurn = 0;
  fillPage();
}
onBeforeUnmount(() => cancelAnimationFrame(pendingTurn));
watch(() => route.fullPath, cancelTurn, { flush: 'sync' });
function goPage(page: number) {
  if (pendingTurn) return;
  if (paintedRows.value.length > 60) {
    const pane = listPane.value;
    const rowHeight = split.value ? 56 : desktop.value ? 60 : 96;
    const firstScreen = Math.ceil((pane?.clientHeight || window.innerHeight) / rowHeight) + 1;
    if (pane?.scrollTop) pane.scrollTop = 0;
    pauseFill();
    rowLimit.value = Math.min(rowLimit.value, firstScreen);
    pendingTurn = requestAnimationFrame(() => {
      pendingTurn = 0;
      navigatePage(page);
      fillPage();
    });
  } else navigatePage(page);
}
function navigatePage(page: number) {
  const row = split.value ? orderedRows.value[(page - 1) * pageSize.value] : undefined;
  if (row) openRowDrawer(row.original, page);
  else changeFilters({ page });
  if (!desktop.value) listPane.value?.scrollIntoView({ block: 'start' });
}

watchEffect(() => {
  if (route.path !== ROUTES.CUSTOMERS || recent.value || !leadsQuery.isSuccess.value || leadsQuery.isFetching.value) return;
  if (pageNumber.value > 1 && !visibleRows.value.length && (!incomplete.value || selectedOnly.value)) {
    changeFilters({ page: Math.max(1, Math.ceil(filteredRows.value.length / pageSize.value)) });
  }
});

// Pin an implicit first row once. Later filters must not silently change the inspected company.
watch([legacyFocus, drawerLeadId], ([legacy, id]) => {
  if (legacy && id && route.path === ROUTES.CUSTOMERS) {
    void router.replace({ path: ROUTES.CUSTOMERS, query: { ...currentListQuery(), drawer: id } });
  }
}, { immediate: true });

let keyboardTarget: string | undefined;
function stepDrawer(delta: -1 | 1, keyboard = false) {
  const target = drawerIndex.value < 0 ? pageStart.value : drawerIndex.value + delta;
  const index = Math.max(0, Math.min(target, orderedRows.value.length - 1));
  const next = orderedRows.value[index];
  if (!next || next.id === drawerLeadId.value) return false;
  keyboardTarget = keyboard ? next.id : undefined;
  openRowDrawer(next.original, Math.floor(index / pageSize.value) + 1);
  return true;
}

// The gallery and the queue have different row heights. Keep the same company
// in sight when entering, stepping through or returning from the profile.
watch([drawerLeadId, listPane, canSplit, pageNumber, pageSize, view, drawerIndex], async ([id, pane, wide, page], [previous, , , previousPage]) => {
  if (!wide || !pane || (!id && !previous)) return;
  const keyboard = keyboardTarget === id;
  keyboardTarget = undefined;
  await nextTick();
  if (drawerLeadId.value !== id || listPane.value !== pane) return;
  const index = paintedRows.value.findIndex(({ row }) => row.leadId === (id || previous));
  // Page navigation already reset the scroll position. Avoid a synchronous
  // layout of the new page just to reveal its first row.
  if (index < 0 || (index === 0 && id && !keyboard && page !== previousPage)) return;
  const button = pane.querySelectorAll<HTMLButtonElement>('[data-gs="customer-row-drawer-btn"]')[index];
  button?.closest('li')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (keyboard || (!id && document.activeElement === document.body)) button?.focus({ preventScroll: true });
}, { flush: 'post' });

for (const delta of [-1, 1] as const) {
  useShortcut(delta === -1 ? 'arrowup' : 'arrowdown', event => {
    const skip = '.directory-workspace > aside button,.directory-workspace > aside a,input,textarea,select,[contenteditable],[role=dialog],[role=alertdialog],[role=listbox],[role=combobox],[role=menu],[role=tablist]';
    if (event.defaultPrevented || event.shiftKey || document.activeElement?.closest(skip) ||
      (event.target instanceof Element && event.target.closest(skip))) return false;
    return stepDrawer(delta, true);
  }, { enabled: split, allowInInput: false, ignoreRepeat: false });
}
</script>

<template>
  <RecentConversations v-if="recent" />

  <section v-else class="directory-workspace min-w-0 bg-surface md:h-[calc(100dvh-var(--gs-topbar-h))] md:min-h-[34rem]"
    :class="split ? 'split grid grid-cols-[minmax(0,1fr)_clamp(23rem,43%,36rem)] grid-rows-[minmax(0,1fr)]' : 'flex flex-col'"
    data-gs="customers-view">
    <DefineScanControls>
      <UiButton v-if="scanError" variant="outline" size="xs" :disabled="leadsQuery.isFetching.value"
        @click="leadsQuery.isFetchNextPageError.value ? leadsQuery.fetchNextPage() : leadsQuery.refetch()">
        {{ t('workbench.common.retry') }}
      </UiButton>
      <UiButton v-else-if="scanning || scanPaused" variant="ghost" size="xs" @click="scanPaused = !scanPaused">
        {{ t(scanPaused ? 'workbench.customers.continueSearch' : 'workbench.customers.pauseSearch') }}
      </UiButton>
      <UiButton v-else variant="ghost" size="xs" @click="loadAllMarkets = true">{{ t('workbench.customers.allMarkets') }}</UiButton>
    </DefineScanControls>
    <div class="@container flex min-h-0 min-w-0 flex-1 flex-col bg-surface" :class="split && 'border-r border-border-subtle'">
      <CustomerDirectoryHeader :view="view" @view="switchView">
        <PopoverRoot v-if="leadsQuery.data.value || leadsQuery.isPending.value">
          <PopoverTrigger as-child>
            <UiButton size="xs" variant="outline" data-gs="customers-stats-trigger" :disabled="leadsQuery.isPending.value"
              class="min-w-0 gap-1 border-brand-border bg-brand-tint px-2 font-normal text-brand-ink tabular-nums @max-[40rem]:px-1.5"
              :aria-label="t('workbench.customers.stats.scope') + ' · ' + statsLabel" :title="statsLabel">
              <ChartColumn class="size-3.5 shrink-0" />
              <span class="truncate" :class="locale === 'en-US' ? '@max-[50rem]:hidden' : '@max-[40rem]:hidden'">{{ statsLabel }}</span>
              <span class="truncate" :class="locale === 'en-US' ? '@[50rem]:hidden' : '@[40rem]:hidden'">{{ summary.customers }}</span>
              <ChevronDown class="size-3.5 shrink-0 @max-[40rem]:hidden" />
            </UiButton>
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverContent align="end" :side-offset="6" :collision-padding="12" data-gs="customers-stats-popover"
              :aria-label="t('workbench.customers.stats.scope')"
              class="gs-motion-popover z-80 w-72 max-w-[calc(100vw-1.5rem)] space-y-3 rounded-xl border border-border-default bg-elevated p-4 text-xs text-ink-secondary shadow-warm-float">
              <p class="flex items-center gap-2"><span class="size-1.5 rounded-full bg-brand-vivid" />{{ t('workbench.customers.stats.scope') }}</p>
              <dl class="grid grid-cols-2 gap-3">
                <div v-for="(count, key) in summary" :key="key">
                  <dt>{{ t('workbench.customers.stats.' + key) }}</dt>
                  <dd class="font-display text-lg font-semibold text-ink-primary tabular-nums">{{ count?.toLocaleString(locale) }}</dd>
                </div>
              </dl>
              <div v-if="incomplete && !selectedOnly" class="flex items-center justify-between gap-1 border-t border-border-subtle pt-2">
                <span v-if="scanStatus" role="status">{{ scanStatus }}</span>
                <ScanControls />
              </div>
            </PopoverContent>
          </PopoverPortal>
        </PopoverRoot>
      </CustomerDirectoryHeader>
      <div :class="{ english: locale === 'en-US' }" class="toolbar flex min-h-11 shrink-0 flex-wrap items-center gap-1.5 border-b border-border-subtle bg-surface px-4 py-1.5" data-gs="customers-toolbar">
        <template v-if="!selectedOnly">
          <CustomerSegments :items="customerTabs" :active="activeTab" kind="tab" :label="t('workbench.customers.toolbarFilter')"
            @change="changeFilters({ tab: $event })">
            <template #default="{ item }">{{ t('workbench.customers.tabs.' + item) }}</template>
          </CustomerSegments>
          <div class="relative ml-auto flex-1 max-md:basis-full" :class="locale === 'en-US' ? 'min-w-52 md:max-w-52' : 'min-w-28 md:max-w-40 lg:w-40'">
            <Search class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted" />
            <UiInput v-model="searchInput" type="search" @update:model-value="debouncedSyncSearch"
              :aria-label="t('workbench.customers.searchPlaceholder')" :placeholder="t('workbench.customers.searchShort')"
              class="h-[30px] rounded-lg pr-1 pl-7 text-xs shadow-none md:text-xs" data-gs="customers-search-input" />
          </div>
          <PopoverRoot v-model:open="channelPopoverOpen">
            <PopoverTrigger as-child>
              <UiButton variant="outline" data-gs="customers-channels" size="xs" class="h-[30px] gap-1 rounded-lg px-2"
                :title="t('workbench.customers.channelFilter')" :aria-label="t('workbench.customers.channelFilter')"
                :class="reach.length ? 'border-brand-border bg-brand-tint text-brand-ink' : ''">
                <ContactRound class="compact-filter size-3.5" />
                <span class="filter-label">{{ t('workbench.customers.channels.label') }}<template v-if="reach.length"> {{ reach.length }}</template></span>
                <ChevronDown class="filter-label size-3.5" />
              </UiButton>
            </PopoverTrigger>
            <PopoverPortal>
              <PopoverContent align="end" :side-offset="6" :collision-padding="12" :aria-label="t('workbench.customers.channels.label')"
                class="gs-motion-popover z-80 w-52 rounded-xl border border-border-default bg-elevated p-2 text-[13px] text-ink-primary shadow-warm-float">
                <div class="flex items-center justify-between px-3 py-1.5 text-xs font-medium text-ink-secondary">
                  {{ t('workbench.customers.channelFilter') }}
                  <span class="tabular-nums">{{ reach.length }}</span>
                </div>
                <label v-for="key in channelOptions" :key="key" class="flex cursor-pointer items-center gap-2.5 rounded-md px-3 py-2 hover:bg-surface-hover">
                  <input type="checkbox" class="size-3.5 accent-cta" :data-reach="key" :checked="reach.includes(key)" @change="toggleChannel(key)" />
                  {{ t('workbench.customers.channels.' + key) }}
                </label>
                <UiButton v-if="reach.length" class="mt-1 w-full" variant="ghost" size="xs" @click="clearChannels">{{ t('workbench.customers.clearChannels') }}</UiButton>
              </PopoverContent>
            </PopoverPortal>
          </PopoverRoot>
          <div class="relative flex items-center">
            <Globe class="compact-filter pointer-events-none absolute left-1/2 size-3.5 -translate-x-1/2 text-ink-secondary" />
            <UiSelect :model-value="selectedCountry" @update:model-value="changeFilters({ country: $event })"
              class="h-[30px] min-w-0 max-w-28 gap-1 rounded-lg px-2 [&>span]:truncate"
              :title="countryLabels.get(selectedCountry)" :aria-label="t('workbench.customers.countryAll')" :options="countryOptions" />
          </div>
        </template>
        <UiButton variant="outline" size="xs" class="h-[30px] gap-1 rounded-lg px-2" :aria-label="activeSortLabel" :title="activeSortLabel" @click="cycleSortPreset">
          <ArrowUpDown class="size-3.5" /><span class="hidden @[50rem]:inline">{{ activeSortLabel }}</span>
        </UiButton>
        <span class="inline-flex size-7 shrink-0 items-center justify-center">
          <UiButton v-if="!showChips && hasActiveFilters" variant="ghost" class="size-7 shrink-0 px-0" data-gs="customers-clear-filters"
            :aria-label="t('workbench.customers.resetFilters')" :title="t('workbench.customers.resetFilters')" @click="resetFilters">
            <FilterX class="size-4" />
          </UiButton>
        </span>
        <UiButton variant="ghost" class="size-7 px-0 text-ink-secondary" :title="t('workbench.common.refresh')" :aria-label="t('workbench.common.refresh')"
          :disabled="leadsQuery.isFetching.value" data-gs="customers-refresh-btn" @click="leadsQuery.refetch()">
          <RefreshCw class="size-4" />
        </UiButton>
      </div>
      <div v-if="showChips" class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle px-4 py-1 text-xs">
        <template v-if="selectedCount">
          <span>{{ t('workbench.customers.selectedBadge', { count: selectedCount }) }}</span>
          <UiButton size="xs" variant="outline" :aria-pressed="selectedOnly" @click="showSelectedRows">
            {{ t(selectedOnly ? 'workbench.customers.backToResults' : 'workbench.customers.onlySelected') }}
          </UiButton>
          <UiButton size="xs" variant="ghost" @click="clearSelection">{{ t('workbench.customers.clearSelection') }}</UiButton>
        </template>
        <template v-if="hasActiveFilters && !selectedOnly">
          <span v-if="selectedCountry !== 'all'">{{ formatCountryLabel(selectedCountry, locale) }}</span>
          <button v-for="key in reach" :key="key" type="button" class="cursor-pointer rounded-md bg-surface-subtle px-2 py-1 text-ink-secondary" @click="toggleChannel(key)">
            {{ t('workbench.customers.channels.' + key) }} ×
          </button>
          <UiButton variant="ghost" size="xs" data-gs="customers-clear-filters" @click="resetFilters">
            {{ t('workbench.customers.resetFilters') }}
          </UiButton>
        </template>
      </div>
      <div v-if="activeDrawerKey && !activeDrawerRow && !incomplete && leadsQuery.isSuccess.value" class="flex items-center gap-2 px-4 py-1 text-xs text-ink-secondary" role="status">
        {{ t('workbench.customers.noLongerVisible') }}
        <UiButton variant="ghost" size="xs" @click="drawerOpen = false">{{ t('workbench.common.backToList') }}</UiButton>
      </div>

      <div ref="listPane" class="min-h-0 min-w-0 flex-auto overflow-y-auto pb-2 md:flex-1 md:[scrollbar-gutter:stable]"
        :class="split ? 'px-2.5 pt-1.5' : 'px-4 pt-2 md:px-6'" @keydown.tab="finishPage" @keydown.end="finishPage">
        <!-- 加载骨架 -->
        <div v-if="leadsQuery.isPending.value" class="space-y-3 p-5 sm:p-6">
          <div class="h-10 rounded-lg bg-shell" />
          <div class="h-12 rounded-lg bg-shell/70" />
          <div class="h-12 rounded-lg bg-shell/70" />
          <div class="h-12 rounded-lg bg-shell/70" />
        </div>

        <!-- 错误态 -->
        <div
          v-else-if="leadsQuery.isError.value && !leadsQuery.data.value"
          class="m-5 flex flex-col items-start justify-between gap-3 rounded-xl border border-cinnabar-border bg-cinnabar-bg px-5 py-4 text-xs text-cinnabar-ink sm:flex-row sm:items-center"
        >
          <div class="flex items-start gap-2.5">
            <span class="gs-dot gs-dot-cinnabar mt-1.5" />
            <div class="space-y-0.5">
              <p class="font-semibold">{{ t('workbench.common.loadFailed') }}</p>
              <p class="opacity-90">{{ t('workbench.common.loadFailedHint') }}</p>
            </div>
          </div>
          <UiButton variant="outline" size="xs" @click="leadsQuery.refetch()">
            {{ t('workbench.common.retry') }}
          </UiButton>
        </div>

        <div
          v-else-if="!visibleRows.length && incomplete && !selectedOnly"
          class="p-6 text-center text-xs text-ink-secondary"
        >{{ t('workbench.customers.incompleteHint') }}</div>

        <div
          v-else-if="filteredRows.length === 0"
          class="flex flex-col items-center gap-4 px-6 py-14 text-center"
          data-gs="customers-empty-state"
        >
          <VisualPrismArt variant="compass" class="size-40" />
          <div class="max-w-md space-y-1.5">
            <h2 class="font-display text-lg font-semibold text-ink-primary">
              {{
                hasActiveFilters
                  ? t('workbench.customers.emptyFilteredTitle')
                  : t('workbench.customers.emptyTitle')
              }}
            </h2>
            <p class="text-xs leading-relaxed text-ink-muted">
              {{
                hasActiveFilters
                  ? t('workbench.customers.emptyFilteredHint')
                  : t('workbench.customers.emptyHint')
              }}
            </p>
          </div>
          <div class="flex flex-wrap items-center justify-center gap-2.5">
            <UiButton
              v-if="hasActiveFilters"
              variant="outline"
              size="sm"
              @click="resetFilters"
            >
              {{ t('workbench.customers.resetFilters') }}
            </UiButton>
            <UiButton
              variant="primary"
              size="sm"
              data-gs="customers-empty-sourcing-cta"
              @click="router.push(ROUTES.SOURCING)"
            >
              {{ t('workbench.common.goToSourcing') }}
              <ArrowRight class="size-3.5" />
            </UiButton>
          </div>
        </div>

        <CustomerDirectoryRows v-else :progress="progress" :rows="paintedRows" :remaining="remainingRows" :desktop="desktop"
          :view="view" :compact="split" :active-id="drawerLeadId" :selected="selectedRowIds" :admin="isAdmin"
          @open="openRowDrawer" @profile="router.push(getFullDetailRoute($event))" @select="toggleRowSelection" />
      </div>
      <nav v-if="leadsQuery.data.value" class="pagination flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-surface px-4 py-1.5 text-xs whitespace-nowrap text-ink-secondary md:flex-nowrap"
        :aria-label="t('workbench.customers.pageTitle')">
        <div class="flex shrink-0 items-center gap-1">
          <span class="@max-[34rem]:sr-only">{{ t('workbench.customers.perPage') }}</span>
          <CustomerSegments :items="pageSizes" :active="pageSize" kind="size" :label="t('workbench.customers.perPage')" @change="changeFilters({ perPage: $event })" />
        </div>
        <div class="flex min-w-0 items-center justify-center gap-1 tabular-nums max-md:order-last max-md:w-full" role="status">
          <span v-if="visibleRows.length" class="shrink-0">{{ pageStart + 1 }}–{{ pageStart + visibleRows.length }} /</span>
          <span v-if="!selectedOnly && scanStatus" class="truncate" :title="scanStatus">{{ scanStatus }}</span>
          <template v-else>
            <span class="truncate">
              <template v-if="hasActiveFilters">{{ t('workbench.customers.pageMatches', { count: filteredRows.length }) }} · </template>
              {{ t('workbench.customers.statsLoaded', { count: rawLeads.length }) }}{{ incomplete ? '+' : '' }}
            </span>
            <span v-if="!scanPaused" class="hidden @[40rem]:inline">· {{ t('workbench.customers.statsPeople', { count: summary.people }) }} · {{ t('workbench.customers.statsChannels', { count: summary.channels }) }}</span>
          </template>
          <ScanControls v-if="!selectedOnly && incomplete && (scanStatus || scanPaused)" />
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <UiButton variant="outline" size="xs" class="h-6 px-2" :disabled="pageNumber <= 1" @click="goPage(pageNumber - 1)">{{ t('workbench.customers.prevPage') }}</UiButton>
          <span :aria-label="t('workbench.customers.page', { page: pageNumber })">{{ pageNumber }}</span>
          <UiButton variant="outline" size="xs" class="h-6 px-2" :disabled="!hasNextPage" @click="goPage(pageNumber + 1)">{{ t('workbench.customers.nextPage') }}</UiButton>
        </div>
      </nav>
    </div>
    <CustomerDetailDrawer v-if="drawerOpen"
      :page-progress="visibleRows.some(({ row }) => row.leadId === drawerLeadId && !row.paused) ? progress : undefined" v-model:open="drawerOpen" :embedded="canSplit" :has-more="incomplete" :locate-page="locatePage" :view="view"
      :index="drawerIndex" :total="orderedRows.length" :restricted="activeDrawerRow?.restricted"
      :preview-score="activeDrawerRow?.score" :lead-id="drawerLeadId" :company-id="drawerCompanyId"
      :preview-company-name="activeDrawerRow?.companyName ?? null"
      :preview-domain="activeDrawerRow?.domain ?? null" :preview-country="activeDrawerRow?.country ?? null"
      @step="stepDrawer" @locate="locateDrawer" />
  </section>
</template>

<style scoped>
@container (width >= 40rem) {
  .toolbar :deep([data-gs="customers-channels"]), .toolbar :deep([role=combobox]) { width: 7rem; }
}
.toolbar :deep([data-kind='tab'] button) { height: 1.5rem; padding-inline: .5rem; }
.pagination :deep([data-kind='size']) { padding: 0; border: 0; background: transparent; }
.pagination :deep([data-kind='size'] button) { width: 2.125rem; height: 1.5rem; }
.pagination :deep(button) { max-height: 1.625rem; }
.compact-filter { display: none; }
@container (width < 54rem) {
  .toolbar :deep([data-kind='tab'] button) { padding-inline: .35rem; }
}
@container (40rem <= width < 54rem) {
  .toolbar { padding-inline: .5rem; }
  .toolbar :deep([data-gs="customers-channels"]), .toolbar :deep([role=combobox]) { width: 4.5rem; }
  .english .compact-filter { display: block; }
  .english .filter-label, .english :deep([role=combobox] > *) { display: none; }
  .english :deep(button:not([data-tab])) { width: 1.875rem; padding-inline: 0; }
}
@container (26rem <= width < 40rem) {
  .toolbar { padding-inline: .5rem; gap: .25rem; }
  .compact-filter { display: block; }
  .filter-label, .toolbar :deep([role=combobox] > *) { display: none; }
  .toolbar :deep(button:not([data-tab])) { width: 1.875rem; padding-inline: 0; }
}
@container (26rem <= width < 34rem) {
  .toolbar { padding-inline: .375rem; gap: .125rem; }
  .toolbar :deep(button:not([data-tab])) { width: 1.5rem; }
  .toolbar :deep([data-kind='tab'] button) { padding-inline: .1875rem; }
  .english :deep([data-kind='tab']) { font-size: .6875rem; }
}

@media (prefers-reduced-motion: no-preference) {
  .directory-workspace.split > aside { animation: open-profile 210ms cubic-bezier(.22,1,.36,1); }
  .directory-workspace > div { animation: restore-directory 160ms ease-out; }
  .directory-workspace.split > div { animation-name: open-index; }
  @keyframes open-profile { from { opacity: .5; transform: translateX(.75rem); } }
  @keyframes open-index { from { opacity: .6; transform: translateX(-.375rem); } }
  @keyframes restore-directory { from { opacity: .65; } }
}
</style>
