<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import {
  createColumnHelper,
  FlexRender,
  getCoreRowModel,
  getSortedRowModel,
  useVueTable,
  type SortingState,
} from '@tanstack/vue-table';
import { useDebounceFn } from '@vueuse/core';
import dayjs from 'dayjs';
import {
  ArrowRight,
  ArrowUpDown,
  ArrowUpRight,
  Check,
  Filter,
  Plus,
  RefreshCw,
  Search,
} from '@lucide/vue';
import { CheckboxIndicator, CheckboxRoot, TabsList, TabsRoot, TabsTrigger } from 'reka-ui';
import { computed, defineAsyncComponent, h, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { buyerEligible, sanctionsHeld } from '@/domains/customers/lead-eligibility';
import { customersApi, type LeadListItem } from '@/api/domains/customers';
import { queryKeys } from '@/api/query-keys';
import {
  companyAvatarProps,
  EntityAvatar,
  ChannelBrandIcon,
  GainosOpticalIcon,
  RedactedLockIcon,
} from '@/assets/brand';
import { atelierMedia } from '@/assets/generated';
import { formatCountryLabel } from '@/utils/country';
import { UiButton, UiInput, UiSelect, type SelectOption } from '@/components/ui';
import { routeBuilders, ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';

// 异步懒加载右侧详情抽屉，保持客户列表首屏轻量
const CustomerDetailDrawer = defineAsyncComponent(() => import('./CustomerDetailDrawer.vue'));

type CustomerTab = 'all' | 'active' | 'verified' | 'paused';
const VALID_TABS = new Set<CustomerTab>(['all', 'active', 'verified', 'paused']);

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const sessionStore = useSessionStore();

const isAdmin = computed(() => sessionStore.isAdmin);

// ── URL Query 同步状态：主筛选 Tab / 搜索关键词 / 右侧抽屉主键 ──

function parseTab(raw: unknown): CustomerTab {
  const val = typeof raw === 'string' ? raw : '';
  return VALID_TABS.has(val as CustomerTab) ? (val as CustomerTab) : 'all';
}

const activeTab = ref<CustomerTab>(parseTab(route.query.tab));
const searchInput = ref<string>(typeof route.query.q === 'string' ? route.query.q : '');
const appliedSearch = ref<string>(searchInput.value.trim().toLowerCase());
const activeDrawerKey = ref<string | null>(
  typeof route.query.drawer === 'string' && route.query.drawer.trim()
    ? route.query.drawer.trim()
    : null,
);

// 局部 UI 状态：行勾选、国家筛选、排序模式严格保留在组件 ref，不污染 URL 或 Pinia
const selectedRowIds = ref<Set<string>>(new Set());
const selectedCountry = ref<string>('all');
const showFilterBar = ref<boolean>(true);
const sorting = ref<SortingState>([{ id: 'score', desc: true }]);

type SortPreset = 'score' | 'updatedAt' | 'companyName';
const sortPreset = ref<SortPreset>('score');

function cycleSortPreset() {
  if (sortPreset.value === 'score') {
    sortPreset.value = 'updatedAt';
    sorting.value = [{ id: 'updatedAt', desc: true }];
  } else if (sortPreset.value === 'updatedAt') {
    sortPreset.value = 'companyName';
    sorting.value = [{ id: 'companyName', desc: false }];
  } else {
    sortPreset.value = 'score';
    sorting.value = [{ id: 'score', desc: true }];
  }
}

const activeSortLabel = computed(() => {
  if (sortPreset.value === 'updatedAt') return t('workbench.customers.toolbarSortUpdated');
  if (sortPreset.value === 'companyName') return t('workbench.customers.toolbarSortName');
  return t('workbench.customers.toolbarSortScore');
});

function syncUrlQuery(patch: { tab?: CustomerTab; q?: string; drawer?: string | null }) {
  const nextQuery: Record<string, string> = {};
  for (const [k, v] of Object.entries(route.query)) {
    if (typeof v === 'string' && v) nextQuery[k] = v;
  }

  const nextTab = patch.tab ?? activeTab.value;
  if (nextTab === 'all') delete nextQuery.tab;
  else nextQuery.tab = nextTab;

  const nextQ = patch.q !== undefined ? patch.q.trim() : searchInput.value.trim();
  if (!nextQ) delete nextQuery.q;
  else nextQuery.q = nextQ;

  const nextDrawer = patch.drawer !== undefined ? patch.drawer : activeDrawerKey.value;
  if (!nextDrawer) delete nextQuery.drawer;
  else nextQuery.drawer = nextDrawer;

  void router.replace({ query: nextQuery });
}

watch(
  () => route.query,
  (q) => {
    const urlTab = parseTab(q.tab);
    if (urlTab !== activeTab.value) activeTab.value = urlTab;

    const urlSearch = typeof q.q === 'string' ? q.q : '';
    if (urlSearch !== searchInput.value) {
      searchInput.value = urlSearch;
      appliedSearch.value = urlSearch.trim().toLowerCase();
    }

    const urlDrawer = typeof q.drawer === 'string' && q.drawer.trim() ? q.drawer.trim() : null;
    if (urlDrawer !== activeDrawerKey.value) activeDrawerKey.value = urlDrawer;
  },
);

const debouncedSyncSearch = useDebounceFn((value: string) => {
  appliedSearch.value = value.trim().toLowerCase();
  syncUrlQuery({ q: value });
}, 220);

watch(searchInput, (val) => {
  debouncedSyncSearch(val);
});

function handleTabChange(next: string) {
  const normalized = parseTab(next);
  activeTab.value = normalized;
  syncUrlQuery({ tab: normalized });
}

// ── TanStack Vue Query：共用零 403 客户列表接口（单页并行 = 1） ──

const leadsQuery = useQuery({
  queryKey: queryKeys.customers.leads({ limit: 50 }),
  queryFn: ({ signal }) => customersApi.listLeads({ limit: 50 }, signal),
  enabled: computed(() => sessionStore.isAuthenticated && !sessionStore.isIdentityOnly),
  staleTime: 30_000,
});

const rawLeads = computed<LeadListItem[]>(() => leadsQuery.data.value?.data ?? []);

// ── 表格行归一化模型 ──

interface CustomerTableRow {
  leadId: string;
  companyId: string | null;
  companyName: string;
  avatar: ReturnType<typeof companyAvatarProps>;
  domain: string | null;
  country: string | null;
  status: string;
  score: number | null;
  hasVerifiedFact: boolean;
  hasNamedContact: boolean;
  hasWrittenChannel: boolean;
  updatedAt: string | null;
}

function customerStatus(lead: LeadListItem): string {
  const status = lead.status?.toLowerCase() ?? 'pending';
  const queue = lead.queue?.toLowerCase();
  if (lead.sanctionsHold || sanctionsHeld(lead.sanctions?.status) || queue === 'sanctions_hold') return 'sanctions_hold';
  for (const denied of ['suppressed', 'sanctions_hold', 'rejected', 'excluded']) {
    if (status === denied || queue === denied) return denied;
  }
  if (lead.fitReasons?.buyerVerification?.status === 'excluded') return 'excluded';
  return buyerEligible(lead) ? status : 'pending';
}

const normalizedRows = computed<CustomerTableRow[]>(() =>
  rawLeads.value.map((lead) => {
    const companyId =
      lead.canonicalCompanyId ?? lead.canonical_company_id ??
      lead.company?.canonicalCompanyId ??
      lead.company?.canonical_company_id ??
      null;
    const hasWrittenChannel = Boolean(lead.hasCompanyWrittenChannel);
    const hasNamedContact = Boolean(lead.hasNamedContactEmail);
    const hasVerifiedFact = buyerEligible(lead) && lead.fitReasons?.buyerVerification?.status === 'verified';
    const companyName = lead.company?.name?.trim() || t('workbench.common.unknownCompany');
    return {
      leadId: lead.id,
      companyId,
      companyName,
      avatar: companyAvatarProps(lead),
      domain: lead.company?.domain?.trim() || null,
      country: lead.company?.country?.trim().toUpperCase() || null,
      status: customerStatus(lead),
      score: typeof lead.totalScore === 'number' ? Math.round(lead.totalScore) : null,
      hasVerifiedFact,
      hasNamedContact,
      hasWrittenChannel,
      updatedAt: lead.updatedAt ?? lead.createdAt ?? null,
    };
  }),
);

// 市场筛选下拉选项（仅本地 ref 状态）
const countryOptions = computed<SelectOption[]>(() => {
  const codes = new Set<string>();
  for (const row of normalizedRows.value) {
    if (row.country) codes.add(row.country);
  }
  const sorted = [...codes].sort();
  return [
    { value: 'all', label: t('workbench.customers.countryAll') },
    ...sorted.map((code) => ({ value: code, label: formatCountryLabel(code, locale.value) })),
  ];
});

function matchesTab(row: CustomerTableRow, tab: CustomerTab): boolean {
  if (tab === 'all') return true;
  if (tab === 'paused') return ['rejected', 'excluded', 'suppressed', 'sanctions_hold', 'paused', 'snoozed', 'archived'].includes(row.status);
  if (tab === 'verified') {
    return row.status === 'accepted' || row.status === 'verified' || row.hasVerifiedFact;
  }
  return !['rejected', 'excluded', 'suppressed', 'sanctions_hold', 'paused', 'snoozed', 'archived'].includes(row.status);
}

const filteredRows = computed<CustomerTableRow[]>(() => {
  const q = appliedSearch.value;
  return normalizedRows.value.filter((row) => {
    if (!matchesTab(row, activeTab.value)) return false;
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
    activeTab.value !== 'all' ||
    appliedSearch.value.length > 0 ||
    selectedCountry.value !== 'all',
);

function resetFilters() {
  activeTab.value = 'all';
  searchInput.value = '';
  appliedSearch.value = '';
  selectedCountry.value = 'all';
  syncUrlQuery({ tab: 'all', q: '' });
}

// ── 局部勾选控制（纯 ref） ──

function toggleRowSelection(leadId: string, checked: boolean) {
  const next = new Set(selectedRowIds.value);
  if (checked) next.add(leadId);
  else next.delete(leadId);
  selectedRowIds.value = next;
}

const selectedCount = computed(() => selectedRowIds.value.size);

// ── 右侧详情抽屉状态与主键解析 ──

const drawerOpen = computed({
  get: () => Boolean(activeDrawerKey.value),
  set: (val: boolean) => {
    if (!val) {
      activeDrawerKey.value = null;
      syncUrlQuery({ drawer: null });
    }
  },
});

const activeDrawerRow = computed<CustomerTableRow | null>(() => {
  if (!activeDrawerKey.value) return null;
  return (
    normalizedRows.value.find(
      (r) => r.leadId === activeDrawerKey.value || r.companyId === activeDrawerKey.value,
    ) ?? null
  );
});

const drawerLeadId = computed(() => activeDrawerRow.value?.leadId ?? null);
const drawerCompanyId = computed(() => activeDrawerRow.value?.companyId ?? null);

function openRowDrawer(row: CustomerTableRow) {
  const key = row.leadId;
  activeDrawerKey.value = key;
  syncUrlQuery({ drawer: key });
}

function getFullDetailRoute(row: CustomerTableRow): string {
  if (isAdmin.value && row.companyId) {
    return routeBuilders.customerCompany(row.companyId, row.leadId);
  }
  return routeBuilders.customerLead(row.leadId);
}

// ── 展示格式化工具（Attio 同色系三元组方润微芯片：薄荷翡翠 / 暖琥珀 / 暖灰板） ──

function formatStatusLabel(status: string): string {
  const key = `workbench.customers.statusLabels.${status}`;
  const translated = t(key);
  return translated === key ? t('workbench.customers.statusLabels.pending') : translated;
}

function formatStatusTriadClass(status: string): string {
  if (['accepted', 'verified', 'qualified', 'ready', 'active'].includes(status)) {
    return 'gs-triad-mint';
  }
  if (status === 'contacted' || status === 'sanctions_hold') {
    return 'gs-triad-amber';
  }
  return 'gs-triad-slate';
}

function formatScoreTriadClass(score: number): string {
  if (score >= 80) return 'gs-triad-mint';
  if (score >= 60) return 'gs-triad-amber';
  return 'gs-triad-slate';
}

function channelLabel(row: CustomerTableRow) {
  if (row.hasNamedContact) return t('workbench.customers.namedEmail');
  if (row.hasWrittenChannel) return t('workbench.customers.writtenChannel');
  return t('workbench.customers.contactNeedLookup');
}

function formatUpdatedDate(iso: string | null): string {
  if (!iso) return '—';
  const d = dayjs(iso);
  return d.isValid() ? d.format('MM-DD HH:mm') : '—';
}

// ── TanStack Vue Table 列定义（复刻炽橙暖瓷「买家实证库」纯白极细线表） ──

const columnHelper = createColumnHelper<CustomerTableRow>();

const columns = computed(() => [
  columnHelper.display({
    id: 'select',
    header: () => '',
    cell: (ctx) => {
      const row = ctx.row.original;
      const checked = selectedRowIds.value.has(row.leadId);
      return h(
        'div',
        {
          onClick: (e: MouseEvent) => e.stopPropagation(),
        },
        [
          h(
            CheckboxRoot,
            {
              modelValue: checked,
              'onUpdate:modelValue': (val: unknown) =>
                toggleRowSelection(row.leadId, val === true),
              'aria-label': row.companyName,
              class:
                'flex size-4 items-center justify-center rounded-[5px] border border-border-control bg-surface text-cta-ink transition-colors duration-150 data-[state=checked]:border-cta data-[state=checked]:bg-cta',
            },
            {
              default: () =>
                h(CheckboxIndicator, { class: 'flex items-center justify-center' }, () =>
                  h(Check, { class: 'size-3 stroke-[2.5]' }),
                ),
            },
          ),
        ],
      );
    },
  }),
  columnHelper.accessor('companyName', {
    header: () => t('workbench.customers.columns.company'),
    cell: (info) => {
      const row = info.row.original;
      return h('div', { class: 'flex min-w-0 items-center gap-3' }, [
        h(EntityAvatar, { ...row.avatar, kind: 'company', name: row.companyName, country: row.country, size: 'sm' }),
        h('div', { class: 'min-w-0 space-y-0.5' }, [
          h('div', { class: 'flex items-center gap-2' }, [
            h('span', { class: 'truncate text-[13.5px] font-semibold text-ink-primary' }, row.companyName),
            !isAdmin.value
              ? h(RedactedLockIcon, {
                  size: 12,
                  class: 'shrink-0 text-ink-muted',
                })
              : null,
          ]),
          h(
            'p',
            { class: 'truncate text-xs text-ink-muted' },
            [formatCountryLabel(row.country, locale.value), row.domain].filter(Boolean).join(' · ') || t('workbench.common.noDomain'),
          ),
        ]),
      ]);
    },
  }),
  columnHelper.accessor('score', {
    header: () => t('workbench.customers.columns.score'),
    cell: (info) => {
      const val = info.getValue();
      if (val === null) {
        return h('span', { class: 'gs-triad-slate text-[11px]' }, t('workbench.customers.scorePending'));
      }
      return h(
        'span',
        { class: `${formatScoreTriadClass(val)} gs-tabular min-w-[36px] font-mono text-xs` },
        `${val}`,
      );
    },
  }),
  columnHelper.display({
    id: 'contacts',
    header: () => t('workbench.customers.columns.contacts'),
    cell: ({ row: { original: row } }) =>
      h('div', { class: 'flex items-center gap-2 text-xs text-ink-secondary' }, [
        row.hasNamedContact
          ? h(ChannelBrandIcon, { name: 'email', size: 16 })
          : h(GainosOpticalIcon, { name: row.hasWrittenChannel ? 'outreach' : 'contacts', size: 16 }),
        channelLabel(row),
      ]),
  }),
  columnHelper.display({
    id: 'status',
    header: () => t('workbench.customers.columns.status'),
    cell: (ctx) => {
      const row = ctx.row.original;
      return h(
        'span',
        { class: `${formatStatusTriadClass(row.status)} text-xs` },
        formatStatusLabel(row.status),
      );
    },
  }),
  columnHelper.accessor('updatedAt', {
    header: () => t('workbench.customers.columns.updated'),
    cell: (ctx) =>
      h(
        'span',
        { class: 'gs-tabular whitespace-nowrap font-mono text-xs text-ink-muted' },
        formatUpdatedDate(ctx.row.original.updatedAt),
      ),
  }),
  columnHelper.display({
    id: 'actions',
    header: () => t('workbench.customers.columns.actions'),
    cell: (ctx) => {
      const row = ctx.row.original;
      return h(
        'div',
        {
          class: 'flex items-center justify-end gap-1',
          onClick: (e: MouseEvent) => e.stopPropagation(),
        },
        [
          h(
            UiButton,
            {
              variant: 'ghost',
              size: 'xs',
              class: 'font-medium text-ink-secondary hover:text-brand-ink',
              'data-gs': 'customer-row-drawer-btn',
              onClick: () => openRowDrawer(row),
            },
            {
              default: () => [h('span', t('workbench.customers.rowOpenDrawer'))],
            },
          ),
          h(
            UiButton,
            {
              variant: 'ghost',
              size: 'xs',
              class: 'px-1.5 text-ink-muted hover:text-ink-primary',
              'aria-label': t('workbench.customers.rowFullDetail'),
              'data-gs': 'customer-row-detail-btn',
              onClick: () => router.push(getFullDetailRoute(row)),
            },
            {
              default: () => [h(ArrowUpRight, { class: 'size-3.5' })],
            },
          ),
        ],
      );
    },
  }),
]);

const table = useVueTable({
  get data() {
    return filteredRows.value;
  },
  get columns() {
    return columns.value;
  },
  state: {
    get sorting() {
      return sorting.value;
    },
  },
  onSortingChange: (updater) => {
    sorting.value = typeof updater === 'function' ? updater(sorting.value) : updater;
  },
  getRowId: (row) => row.leadId,
  getCoreRowModel: getCoreRowModel(),
  getSortedRowModel: getSortedRowModel(),
});

// Follow the order actually displayed after filtering and TanStack sorting.
const orderedRows = computed(() => table.getRowModel().rows.map((row) => row.original));
const drawerIndex = computed(() => orderedRows.value.findIndex((row) => row.leadId === drawerLeadId.value));
const listPane = ref<HTMLElement | null>(null);

function stepDrawer(delta: -1 | 1) {
  if (drawerIndex.value < 0) return;
  const next = orderedRows.value[drawerIndex.value + delta];
  if (next) openRowDrawer(next);
}

watch(drawerLeadId, (id) => {
  if (id) listPane.value?.querySelector('tr[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}, { flush: 'post' });

const tabItems = computed<Array<{ value: CustomerTab; label: string }>>(() => [
  { value: 'all', label: t('workbench.customers.tabs.all') },
  { value: 'active', label: t('workbench.customers.tabs.active') },
  { value: 'verified', label: t('workbench.customers.tabs.verified') },
  { value: 'paused', label: t('workbench.customers.tabs.paused') },
]);
</script>

<template>
  <section
    class="grid min-w-0 grid-cols-1 bg-surface md:h-[calc(100dvh-var(--gs-topbar-h))]"
    :class="{ 'md:grid-cols-[minmax(0,1fr)_minmax(21rem,39%)]': drawerOpen }"
    data-gs="customers-view"
  >
    <div ref="listPane" class="@container min-w-0 px-4 py-5 md:overflow-y-auto md:px-6">
      <header class="flex flex-wrap items-center justify-between gap-3 pb-3">
        <div class="flex flex-wrap items-baseline gap-2.5">
          <h1 class="font-display text-[19px] leading-tight font-semibold tracking-[-0.02em] text-ink-primary sm:text-[21px]">
            {{ t('workbench.customers.pageTitle') }}
          </h1>
          <span class="gs-tabular font-mono text-xs text-ink-muted">
            {{ t('workbench.customers.totalBadge', { count: filteredRows.length }) }}
          </span>
          <span v-if="selectedCount > 0" class="gs-triad-mint text-[11px]">
            <span class="gs-tabular">{{ t('workbench.customers.selectedBadge', { count: selectedCount }) }}</span>
          </span>
        </div>

        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <UiButton
            variant="outline"
            size="sm"
            :class="showFilterBar ? 'border-brand-border bg-brand-tint/55 text-brand-ink' : ''"
            :aria-expanded="showFilterBar"
            @click="showFilterBar = !showFilterBar"
          >
            <Filter class="size-3.5" />
            <span>{{ t('workbench.customers.toolbarFilter') }}</span>
          </UiButton>

          <UiButton
            variant="outline"
            size="sm"
            :title="activeSortLabel"
            @click="cycleSortPreset"
          >
            <ArrowUpDown class="size-3.5" />
            <span>{{ t('workbench.customers.toolbarSort') }}</span>
          </UiButton>

          <UiButton
            variant="outline"
            size="sm"
            class="size-8.5 px-0 text-ink-secondary hover:text-ink-primary"
            :title="t('workbench.common.refresh')"
            data-gs="customers-refresh-btn"
            @click="leadsQuery.refetch()"
          >
            <RefreshCw class="size-3.5" />
            <span class="sr-only">{{ t('workbench.common.refresh') }}</span>
          </UiButton>

          <UiButton
            variant="primary"
            size="sm"
            data-gs="customers-sourcing-cta"
            @click="router.push(ROUTES.SOURCING)"
          >
            <Plus class="size-3.5" />
            <span>{{ t('workbench.common.goToSourcing') }}</span>
          </UiButton>
        </div>
      </header>

      <!-- 二级底线 Tab + 紧凑搜索/市场筛选微栏 -->
      <div
        v-show="showFilterBar"
        class="space-y-3 pb-3"
        data-gs="customers-toolbar"
      >
        <TabsRoot :model-value="activeTab" @update:model-value="handleTabChange">
          <TabsList class="gs-underline-tabs">
            <TabsTrigger
              v-for="tab in tabItems"
              :key="tab.value"
              :value="tab.value"
              class="gs-underline-tab"
              data-gs="customers-tab"
              :data-tab="tab.value"
            >
              {{ tab.label }}
            </TabsTrigger>
          </TabsList>
        </TabsRoot>

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative min-w-[12rem] flex-1">
            <Search class="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ink-muted" />
            <UiInput
              v-model="searchInput"
              :aria-label="t('workbench.customers.searchPlaceholder')"
              :placeholder="t('workbench.customers.searchPlaceholder')"
              class="h-8 rounded-lg pl-8.5 text-xs shadow-none"
              data-gs="customers-search-input"
            />
          </div>

          <UiSelect
            v-model="selectedCountry"
            :aria-label="t('workbench.customers.countryAll')"
            :options="countryOptions"
            :placeholder="t('workbench.customers.countryAll')"
          />

          <UiButton
            v-if="hasActiveFilters"
            variant="ghost"
            size="xs"
            data-gs="customers-clear-filters"
            @click="resetFilters"
          >
            {{ t('workbench.common.clearFilters') }}
          </UiButton>
        </div>
      </div>

      <!-- 加载骨架 -->
      <div v-if="leadsQuery.isPending.value" class="space-y-3 p-5 sm:p-6">
        <div class="h-10 rounded-lg bg-shell" />
        <div class="h-12 rounded-lg bg-shell/70" />
        <div class="h-12 rounded-lg bg-shell/70" />
        <div class="h-12 rounded-lg bg-shell/70" />
      </div>

      <!-- 错误态 -->
      <div
        v-else-if="leadsQuery.isError.value"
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
        v-else-if="filteredRows.length === 0"
        class="flex flex-col items-center gap-4 px-6 py-14 text-center"
        data-gs="customers-empty-state"
      >
        <img :src="atelierMedia.emptyCustomersDesk" alt="" class="h-48 w-full max-w-xs object-contain" />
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
            {{ t('workbench.common.clearFilters') }}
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

      <template v-else>
        <!-- 纯白零斑马纹极细线高密度桌面端数据表（TanStack Vue Table） -->
        <div class="hidden overflow-x-auto md:block" data-gs="customers-table">
          <table class="w-full border-collapse bg-surface text-left text-[13px]">
            <thead class="gs-table-head bg-surface">
              <tr
                v-for="headerGroup in table.getHeaderGroups()"
                :key="headerGroup.id"
              >
                <th
                  v-for="header in headerGroup.headers"
                  :key="header.id"
                  :data-column="header.column.id"
                  class="whitespace-nowrap px-2 py-3 font-medium select-none last:text-right"
                  :class="header.column.getCanSort() ? 'cursor-pointer hover:text-ink-primary' : ''"
                  @click="header.column.getToggleSortingHandler()?.($event)"
                >
                  <FlexRender
                    v-if="!header.isPlaceholder"
                    :render="header.column.columnDef.header"
                    :props="header.getContext()"
                  />
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in table.getRowModel().rows"
                :key="row.id"
                class="gs-table-row cursor-pointer"
                :data-selected="drawerLeadId === row.original.leadId || selectedRowIds.has(row.original.leadId) ? 'true' : undefined"
                :aria-current="drawerLeadId === row.original.leadId ? 'true' : undefined"
                :class="{ 'gs-row-selected': drawerLeadId === row.original.leadId || selectedRowIds.has(row.original.leadId) }"
                data-gs="customer-table-row"
                @click="openRowDrawer(row.original)"
              >
                <td
                  v-for="cell in row.getVisibleCells()"
                  :key="cell.id"
                  :data-column="cell.column.id"
                  class="px-2 py-3 align-middle"
                >
                  <FlexRender
                    :render="cell.column.columnDef.cell"
                    :props="cell.getContext()"
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 390px 移动端极净卡片行（桌面端 md:hidden 严守完全隐藏不叠字！） -->
        <ul class="gs-clean-list py-2 md:hidden" data-gs="customers-mobile-list">
          <li
            v-for="row in orderedRows"
            :class="{ 'gs-row-selected': drawerLeadId === row.leadId }"
            :key="row.leadId"
            class="space-y-2.5 px-2 py-3.5 transition-colors duration-150 hover:bg-surface-hover"
            data-gs="customer-mobile-card"
            @click="openRowDrawer(row)"
          >
            <div class="flex items-start justify-between gap-3">
              <div class="flex min-w-0 items-center gap-2.5">
                <EntityAvatar kind="company" v-bind="row.avatar" :name="row.companyName" :country="row.country" size="sm" />
                <div class="min-w-0">
                  <p class="truncate text-sm font-semibold text-ink-primary">{{ row.companyName }}</p>
                  <p class="truncate text-xs text-ink-muted">
                    {{ [formatCountryLabel(row.country, locale), row.domain].filter(Boolean).join(' · ') || t('workbench.common.noDomain') }}
                  </p>
                </div>
              </div>
              <span
                v-if="row.score !== null"
                :class="formatScoreTriadClass(row.score)"
                class="gs-tabular shrink-0 font-mono text-xs"
              >
                {{ row.score }}
              </span>
            </div>

            <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-10 text-xs">
              <span class="inline-flex items-center gap-1.5 font-medium text-ink-primary">
                <ChannelBrandIcon v-if="row.hasNamedContact" name="email" :size="16" />
                <GainosOpticalIcon v-else :name="row.hasWrittenChannel ? 'outreach' : 'contacts'" :size="16" />
                {{ channelLabel(row) }}
              </span>
              <span :class="formatStatusTriadClass(row.status)" class="text-[11px]">
                {{ formatStatusLabel(row.status) }}
              </span>
            </div>

            <div class="flex items-center justify-between pl-10 text-xs">
              <span class="gs-tabular font-mono text-[11px] text-ink-muted">
                {{ formatUpdatedDate(row.updatedAt) }}
              </span>
              <div class="flex items-center gap-1" @click.stop>
                <UiButton variant="ghost" size="xs" @click="openRowDrawer(row)">
                  {{ t('workbench.customers.rowOpenDrawer') }}
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="xs"
                  @click="router.push(getFullDetailRoute(row))"
                >
                  {{ t('workbench.customers.rowFullDetail') }}
                  <ArrowUpRight class="size-3.5" />
                </UiButton>
              </div>
            </div>
          </li>
        </ul>
      </template>
    </div>

    <!-- 异步懒加载右侧实证核验抽屉（仅激活时加载并挂载） -->
    <CustomerDetailDrawer
      v-if="drawerOpen"
      v-model:open="drawerOpen"
      :lead-id="drawerLeadId"
      :has-previous="drawerIndex > 0"
      :has-next="drawerIndex >= 0 && drawerIndex + 1 < orderedRows.length"
      @step="stepDrawer"
      :company-id="drawerCompanyId"
      :preview-company-name="activeDrawerRow?.companyName ?? null"
      :preview-avatar="activeDrawerRow?.avatar"
      :preview-domain="activeDrawerRow?.domain ?? null"
      :preview-country="activeDrawerRow?.country ?? null"
    />
  </section>
</template>

<style scoped>
[data-column='companyName'] { max-width: 18rem; }
@container (max-width: 54rem) {
  [data-column='updatedAt'] { display: none; }
}
@container (max-width: 45rem) {
  [data-column='contacts'] { display: none; }
  [data-column='companyName'] { max-width: 12rem; }
}
@container (max-width: 34rem) {
  [data-column='score'], [data-column='status'] { display: none; }
  [data-column='companyName'] { max-width: 9rem; }
}
</style>
