<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Info,
  RefreshCw,
  Search,
  ShieldCheck,
} from '@lucide/vue';
import dayjs from 'dayjs';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import {
  createOutreachMetricSnapshot,
  fetchAnalyticsOverview,
  getBattleCsvExportUrl,
  getJudgmentStats,
  getMetricsCatalog,
  getOutreachReconciliation,
  getSourceYieldMetrics,
  getVricMetrics,
  getWeeklyBusinessReport,
  type CohortRate,
  type MetricCatalogItem,
  type OutreachReconciliationReport,
  type SourceYieldBucket,
  type WeeklyReportSummary,
} from '@/api/domains/analytics';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import {
  EmptyRestrictedSeal,
  EmptySourcingCompass,
  GainosOpticalIcon,
} from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiTabs,
  type TabOption,
} from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import AnalyticsTrendChart from './AnalyticsTrendChart.vue';

const { t, locale } = useI18n();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

// ── 1. Admin 专属零 403 纵深防御（非 Admin 绝不发起任何受保护请求） ──

const isAdmin = computed(
  () => sessionStore.snapshot?.role === 'admin' && !sessionStore.snapshot?.identityOnly,
);

// ── 2. 筛选控件状态 ──

const windowTab = ref<string>('30');
const windowDays = computed<28 | 30>(() => (windowTab.value === '28' ? 28 : 30));

const granularityTab = ref<string>('daily');
const granularity = computed<'daily' | 'weekly'>(() =>
  granularityTab.value === 'weekly' ? 'weekly' : 'daily',
);

const dateFrom = ref<string>('');
const dateTo = ref<string>('');

const hasDateFilter = computed(() => Boolean(dateFrom.value.trim() || dateTo.value.trim()));

const dateFilterParams = computed<{ from?: string; to?: string }>(() => {
  const params: { from?: string; to?: string } = {};
  if (dateFrom.value.trim()) params.from = dateFrom.value.trim();
  if (dateTo.value.trim()) params.to = dateTo.value.trim();
  return params;
});

const vricQueryParams = computed(() => ({
  granularity: granularity.value,
  ...dateFilterParams.value,
}));

const battleCsvUrl = computed(() => getBattleCsvExportUrl(dateFilterParams.value));

const windowOptions = computed<TabOption[]>(() => [
  { value: '28', label: t('analytics.controls.window28') },
  { value: '30', label: t('analytics.controls.window30') },
]);

const granularityOptions = computed<TabOption[]>(() => [
  { value: 'daily', label: t('analytics.controls.granularityDaily') },
  { value: 'weekly', label: t('analytics.controls.granularityWeekly') },
]);

const reconciliationDate = ref<string>(dayjs().subtract(1, 'day').format('YYYY-MM-DD'));
const activeReconciliationDate = ref<string>(reconciliationDate.value);

const snapshotDialogOpen = ref(false);
const limitationsExpanded = ref(false);
const judgmentOpen = ref(false);
const trendsOpen = ref(false);
const reconciliationOpen = ref(false);
const catalogOpen = ref(false);
const catalogKeyword = ref('');

// ── 3. 全量受保护查询（100% 绑定 enabled: isAdmin，单桶独立容错） ──

const overviewQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.overview(windowDays.value)),
  queryFn: ({ signal }) => fetchAnalyticsOverview(windowDays.value, signal),
  enabled: isAdmin,
  staleTime: 30_000,
});

const judgmentStatsQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.judgmentStats(dateFilterParams.value)),
  queryFn: ({ signal }) => getJudgmentStats(dateFilterParams.value, signal),
  enabled: computed(() => isAdmin.value && judgmentOpen.value),
  staleTime: 30_000,
});

const vricQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.metricsQuery('vric', vricQueryParams.value)),
  queryFn: ({ signal }) => getVricMetrics(vricQueryParams.value, signal),
  enabled: computed(() => isAdmin.value && trendsOpen.value),
  staleTime: 30_000,
});

// 日期自定义时按需查筛选后的渠道产出与周报；默认窗口直接复用 overview 桶，杜绝重复请求
const sourceYieldFilteredQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.metricsQuery('source-yield', dateFilterParams.value)),
  queryFn: ({ signal }) => getSourceYieldMetrics(dateFilterParams.value, signal),
  enabled: computed(() => isAdmin.value && hasDateFilter.value),
  staleTime: 30_000,
});

const weeklyFilteredQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.weeklyReport(dateFilterParams.value)),
  queryFn: ({ signal }) => getWeeklyBusinessReport(dateFilterParams.value, signal),
  enabled: computed(() => isAdmin.value && hasDateFilter.value),
  staleTime: 30_000,
});

const reconciliationQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.reconciliation(activeReconciliationDate.value)),
  queryFn: ({ signal }) =>
    getOutreachReconciliation(activeReconciliationDate.value || undefined, signal),
  enabled: computed(() => isAdmin.value && reconciliationOpen.value),
  staleTime: 30_000,
});

const catalogQuery = useQuery({
  queryKey: queryKeys.analytics.metrics('catalog'),
  queryFn: ({ signal }) => getMetricsCatalog(signal),
  enabled: computed(() => isAdmin.value && catalogOpen.value),
  staleTime: 120_000,
});

// ── 4. 冻结指标快照 Mutation ──

const snapshotMutation = useMutation({
  mutationFn: () => createOutreachMetricSnapshot(windowDays.value),
  onSuccess: (rows) => {
    snapshotDialogOpen.value = false;
    toast.success(t('analytics.snapshot.successToast', { count: rows.length }));
    void queryClient.invalidateQueries({
      queryKey: queryKeys.analytics.overview(windowDays.value),
    });
  },
  onError: (err) => {
    const message = formatErrorMessage(err);
    toast.error(t('analytics.snapshot.failedToast', { message }));
  },
});

// ── 5. 格式化与缺侧空值工具（严格保留 null -> "—"，绝不伪造 0） ──

function formatErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    return err.userCopy?.title || err.message || err.code;
  }
  if (err instanceof Error) return err.message;
  return t('analytics.common.bucketFailedDesc');
}

function formatInt(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return t('analytics.common.dash');
  return new Intl.NumberFormat(locale.value === 'en-US' ? 'en-US' : 'zh-CN').format(value);
}

function formatMicrosUsd(micros: number | null | undefined): string {
  if (typeof micros !== 'number' || !Number.isFinite(micros)) return t('analytics.common.dash');
  const usd = micros / 1_000_000;
  const digits = usd > 0 && usd < 0.01 ? 4 : 2;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(usd);
}

function formatRatePercent(ratio: number | null | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return t('analytics.common.dash');
  const normalized = ratio <= 1 && ratio >= 0 ? ratio * 100 : ratio;
  return `${normalized.toFixed(2)}%`;
}

// ── 6. 四大数据桶与派生视图状态（单桶隔离降级） ──

const costBucket = computed(() => overviewQuery.data.value?.costReport ?? null);
const usageBucket = computed(() => overviewQuery.data.value?.usageSummary ?? null);

const costReport = computed(() => (costBucket.value?.ok ? costBucket.value.data : null));
const usageSummary = computed(() => (usageBucket.value?.ok ? usageBucket.value.data : null));

const weeklyState = computed<{
  loading: boolean;
  error: string | null;
  data: WeeklyReportSummary | null;
}>(() => {
  if (hasDateFilter.value) {
    return {
      loading: weeklyFilteredQuery.isPending.value,
      error: weeklyFilteredQuery.isError.value
        ? formatErrorMessage(weeklyFilteredQuery.error.value)
        : null,
      data: weeklyFilteredQuery.data.value ?? null,
    };
  }
  const bucket = overviewQuery.data.value?.weeklyReport;
  return {
    loading: overviewQuery.isPending.value,
    error: overviewQuery.isError.value
      ? formatErrorMessage(overviewQuery.error.value)
      : bucket && !bucket.ok
        ? formatErrorMessage(bucket.error)
        : null,
    data: bucket?.ok ? bucket.data : null,
  };
});

const sourceYieldState = computed<{
  loading: boolean;
  error: string | null;
  items: SourceYieldBucket[];
}>(() => {
  if (hasDateFilter.value) {
    return {
      loading: sourceYieldFilteredQuery.isPending.value,
      error: sourceYieldFilteredQuery.isError.value
        ? formatErrorMessage(sourceYieldFilteredQuery.error.value)
        : null,
      items: sourceYieldFilteredQuery.data.value ?? [],
    };
  }
  const bucket = overviewQuery.data.value?.sourceYield;
  return {
    loading: overviewQuery.isPending.value,
    error: overviewQuery.isError.value
      ? formatErrorMessage(overviewQuery.error.value)
      : bucket && !bucket.ok
        ? formatErrorMessage(bucket.error)
        : null,
    items: bucket?.ok && Array.isArray(bucket.data) ? bucket.data : [],
  };
});

const costError = computed<string | null>(() => {
  if (overviewQuery.isError.value) return formatErrorMessage(overviewQuery.error.value);
  if (costBucket.value && !costBucket.value.ok) return formatErrorMessage(costBucket.value.error);
  return null;
});

const usageError = computed<string | null>(() => {
  if (overviewQuery.isError.value) return formatErrorMessage(overviewQuery.error.value);
  if (usageBucket.value && !usageBucket.value.ok) return formatErrorMessage(usageBucket.value.error);
  return null;
});

const judgmentStats = computed(() => judgmentStatsQuery.data.value ?? null);
const judgmentAccuracyText = computed(() => {
  const stats = judgmentStats.value;
  if (!stats) return t('analytics.common.dash');
  if (typeof stats.accuracyRate === 'number' && Number.isFinite(stats.accuracyRate)) {
    return formatRatePercent(stats.accuracyRate);
  }
  if (
    typeof stats.total === 'number' &&
    stats.total > 0 &&
    typeof stats.accepted === 'number'
  ) {
    return formatRatePercent(stats.accepted / stats.total);
  }
  return t('analytics.common.dash');
});

const usageAlertMeta = computed(() => {
  const level = usageSummary.value?.saas.alertLevel;
  if (level === 'critical') {
    return { tone: 'danger' as const, label: t('analytics.overview.alertCritical') };
  }
  if (level === 'warning') {
    return { tone: 'warning' as const, label: t('analytics.overview.alertWarning') };
  }
  return { tone: 'success' as const, label: t('analytics.overview.alertOk') };
});

// ── 7. 合规健康率（Wilson 95% 区间 + UNAVAILABLE 自然语言映射） ──

type RateKey = 'hardBounceRate' | 'complaintRate' | 'replyRate' | 'optOutRate' | 'rr1' | 'rr3';

interface ComplianceRateCard {
  key: RateKey;
  slug: string;
  label: string;
  desc: string;
  rate: CohortRate;
  badgeTone: 'success' | 'warning' | 'danger' | 'info' | 'neutral';
}

const RATE_SLUG_MAP: Record<RateKey, string> = {
  hardBounceRate: 'hard-bounce-rate',
  complaintRate: 'complaint-rate',
  replyRate: 'reply-rate',
  optOutRate: 'opt-out-rate',
  rr1: 'rr1',
  rr3: 'rr3',
};

const KNOWN_UNAVAILABLE_REASONS = new Set([
  'MISSING_SEND_EVIDENCE',
  'MISSING_EVENT_ATTRIBUTION',
  'NO_ELIGIBLE_SENDS',
  'INVALID_COUNTS',
  'MISSING_REPLY_ATTRIBUTION_AND_DELIVERY_EVIDENCE',
]);

function resolveUnavailableReason(reason: string | undefined): string {
  if (reason && KNOWN_UNAVAILABLE_REASONS.has(reason)) {
    return t(`analytics.compliance.reasons.${reason}`);
  }
  return t('analytics.compliance.reasons.UNKNOWN');
}

function resolveRateTone(
  key: RateKey,
  rate: CohortRate,
): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (rate.status !== 'MEASURED') return 'warning';
  if (key === 'hardBounceRate') {
    if (rate.value <= 0.02) return 'success';
    if (rate.value <= 0.05) return 'warning';
    return 'danger';
  }
  if (key === 'complaintRate') {
    if (rate.value <= 0.001) return 'success';
    if (rate.value <= 0.003) return 'warning';
    return 'danger';
  }
  if (key === 'optOutRate') {
    if (rate.value <= 0.02) return 'success';
    if (rate.value <= 0.05) return 'warning';
    return 'danger';
  }
  return 'info';
}

function wilsonBarStyle(rate: Extract<CohortRate, { status: 'MEASURED' }>) {
  const low = Math.max(0, Math.min(100, rate.wilson95.low * 100));
  const high = Math.max(low, Math.min(100, rate.wilson95.high * 100));
  const width = Math.max(2, high - low);
  return {
    left: `${low.toFixed(2)}%`,
    width: `${Math.min(100 - low, width).toFixed(2)}%`,
  };
}

function wilsonPointStyle(rate: Extract<CohortRate, { status: 'MEASURED' }>) {
  const pos = Math.max(0, Math.min(100, rate.value * 100));
  return { left: `${pos.toFixed(2)}%` };
}

const primaryRateCards = computed<ComplianceRateCard[]>(() => {
  const rates = costReport.value?.metrics.rates;
  if (!rates) return [];
  const keys: Array<'hardBounceRate' | 'complaintRate' | 'replyRate' | 'optOutRate'> = [
    'hardBounceRate',
    'complaintRate',
    'replyRate',
    'optOutRate',
  ];
  return keys.map((key) => ({
    key,
    slug: RATE_SLUG_MAP[key],
    label: t(`analytics.compliance.rates.${key}.label`),
    desc: t(`analytics.compliance.rates.${key}.desc`),
    rate: rates[key],
    badgeTone: resolveRateTone(key, rates[key]),
  }));
});

const extendedRateCards = computed<ComplianceRateCard[]>(() => {
  const rates = costReport.value?.metrics.rates;
  if (!rates) return [];
  const list: ComplianceRateCard[] = [];
  if (rates.rr1) {
    list.push({
      key: 'rr1',
      slug: RATE_SLUG_MAP.rr1,
      label: t('analytics.compliance.rates.rr1.label'),
      desc: t('analytics.compliance.rates.rr1.desc'),
      rate: rates.rr1,
      badgeTone: resolveRateTone('rr1', rates.rr1),
    });
  }
  if (rates.rr3) {
    list.push({
      key: 'rr3',
      slug: RATE_SLUG_MAP.rr3,
      label: t('analytics.compliance.rates.rr3.label'),
      desc: t('analytics.compliance.rates.rr3.desc'),
      rate: rates.rr3,
      badgeTone: resolveRateTone('rr3', rates.rr3),
    });
  }
  return list;
});

// ── 8. 周报漏斗与每日发信对账归一化 ──

const weeklyStages = computed(() => {
  const w = weeklyState.value.data;
  if (!w) return [];
  return [
    { key: 'discovered', label: t('analytics.weekly.stageLabels.discovered'), value: w.discovered },
    { key: 'qualified', label: t('analytics.weekly.stageLabels.qualified'), value: w.qualified },
    {
      key: 'verifiedContacts',
      label: t('analytics.weekly.stageLabels.verifiedContacts'),
      value: w.verifiedContacts,
    },
    {
      key: 'outreachSent',
      label: t('analytics.weekly.stageLabels.outreachSent'),
      value: w.outreachSent,
    },
    { key: 'replied', label: t('analytics.weekly.stageLabels.replied'), value: w.replied },
    {
      key: 'opportunities',
      label: t('analytics.weekly.stageLabels.opportunities'),
      value: w.opportunities,
    },
    { key: 'won', label: t('analytics.weekly.stageLabels.won'), value: w.won },
  ];
});

interface NormalizedReconciliationGap {
  code: string;
  description: string;
  batchId: string;
  draftId: string;
  sendRef: string;
}

const KNOWN_RECON_CODES = new Set([
  'HANDOFF_UNCONFIRMED',
  'SENT_WITHOUT_MESSAGE_ID',
  'SEND_WITHOUT_AUTHORIZATION_USE',
  'DRAFT_MISSING',
  'LEDGER_SENT_DRAFT_NOT_SENT',
  'DRAFT_SENT_WITHOUT_LEDGER',
  'DUPLICATE_SENT_ATTEMPTS',
  'SKIPPED_WITHOUT_REASON',
]);

function normalizeReconciliation(report: OutreachReconciliationReport | undefined) {
  if (!report) return null;
  const rawGaps = Array.isArray(report.gaps)
    ? report.gaps
    : Array.isArray(report.discrepancies)
      ? (report.discrepancies as Array<Record<string, unknown>>)
      : [];

  const gaps: NormalizedReconciliationGap[] = rawGaps.map((row) => {
    const code = typeof row.code === 'string' ? row.code : 'UNKNOWN';
    const description = KNOWN_RECON_CODES.has(code)
      ? t(`analytics.reconciliation.codes.${code}`)
      : t('analytics.reconciliation.codes.UNKNOWN');
    const batchId =
      typeof row.batchId === 'string' && row.batchId ? row.batchId : t('analytics.common.dash');
    const draftId =
      typeof row.draftId === 'string' && row.draftId ? row.draftId : t('analytics.common.dash');
    const sendId = typeof row.sendId === 'string' ? row.sendId : '';
    const messageId = typeof row.messageId === 'string' ? row.messageId : '';
    const sendRef = [sendId, messageId].filter(Boolean).join(' / ') || t('analytics.common.dash');
    return { code, description, batchId, draftId, sendRef };
  });

  const diffCount = typeof report.diffCount === 'number' ? report.diffCount : gaps.length;
  const matched =
    typeof report.matched === 'boolean'
      ? report.matched
      : typeof report.ok === 'boolean'
        ? report.ok
        : diffCount === 0;

  const countsNode =
    report.counts && typeof report.counts === 'object'
      ? (report.counts as { sends?: unknown; draftsInScope?: unknown })
      : null;

  const sendsCount = typeof countsNode?.sends === 'number' ? countsNode.sends : null;
  const draftsCount =
    typeof countsNode?.draftsInScope === 'number' ? countsNode.draftsInScope : null;

  const limitations = Array.isArray(report.limitations)
    ? report.limitations.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];

  return {
    day: report.day || report.date || activeReconciliationDate.value || t('analytics.common.dash'),
    matched,
    diffCount,
    sendsCount,
    draftsCount,
    gaps,
    limitations,
  };
}

const reconciliationView = computed(() => normalizeReconciliation(reconciliationQuery.data.value));

// ── 9. 指标目录筛选 ──

const filteredCatalogItems = computed<MetricCatalogItem[]>(() => {
  const list = catalogQuery.data.value ?? [];
  const q = catalogKeyword.value.trim().toLowerCase();
  if (!q) return list;
  return list.filter((item) => {
    const haystack = [item.code, item.name, item.tier, item.unit, item.description]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
});

// ── 10. 页面交互动作 ──

const isRefreshingAll = ref(false);

async function refreshAll() {
  if (!isAdmin.value || isRefreshingAll.value) return;
  isRefreshingAll.value = true;
  try {
    await queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all });
    toast.success(t('analytics.common.refreshedToast'));
  } finally {
    isRefreshingAll.value = false;
  }
}

function clearDateFilter() {
  dateFrom.value = '';
  dateTo.value = '';
}

function applyReconciliationDate() {
  activeReconciliationDate.value = reconciliationDate.value;
  void reconciliationQuery.refetch();
}

function retrySourceYield() {
  if (hasDateFilter.value) void sourceYieldFilteredQuery.refetch();
  else void overviewQuery.refetch();
}

function retryWeeklyReport() {
  if (hasDateFilter.value) void weeklyFilteredQuery.refetch();
  else void overviewQuery.refetch();
}

function goToday() {
  void router.push(ROUTES.TODAY);
}
</script>

<template>
  <div class="mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8" data-gs-view="analytics">
    <!-- ══ 非 Admin 只读兜底守卫（零受保护接口请求） ══ -->
    <section
      v-if="!isAdmin"
      class="mx-auto mt-10 flex max-w-xl flex-col items-center rounded-lg border border-border-default bg-surface px-8 py-10 text-center shadow-warm-sm"
      data-gs-guard="admin-only"
    >
      <EmptyRestrictedSeal :width="192" :height="122" />
      <div class="mt-3 inline-flex items-center gap-1.5 rounded-xs border border-brass-border bg-brass-bg px-2.5 py-0.5 text-xs font-medium text-brass-ink">
        <GainosOpticalIcon name="vault" :size="15" />
        <span>{{ t('analytics.adminOnlyBadge') }}</span>
      </div>
      <h1 class="mt-3 font-display text-lg font-semibold text-ink-primary">
        {{ t('analytics.guard.title') }}
      </h1>
      <p class="mt-2 text-sm leading-relaxed text-ink-secondary">
        {{ t('analytics.guard.description') }}
      </p>
      <UiButton variant="primary" size="md" class="mt-6" @click="goToday">
        <ArrowLeft :size="15" aria-hidden="true" />
        {{ t('analytics.guard.backToToday') }}
      </UiButton>
    </section>

    <!-- ══ Admin 经营复盘主视图 ══ -->
    <div v-else class="space-y-6">
      <!-- ── 顶栏与全局筛选控制条 ── -->
      <header class="flex flex-col gap-4 border-b border-border-subtle pb-5">
        <div class="flex flex-wrap items-start justify-between gap-4">
          <div class="flex min-w-0 items-start gap-3">
            <div class="flex size-10 shrink-0 items-center justify-center rounded-md border border-border-tray-warm bg-tray-warm">
              <GainosOpticalIcon name="analytics" :size="22" />
            </div>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <h1 class="font-display text-[24px] sm:text-[28px] font-semibold tracking-[-0.025em] text-ink-primary">
                  {{ t('analytics.pageTitle') }}
                </h1>
                <UiBadge tone="info">{{ t('analytics.adminOnlyBadge') }}</UiBadge>
                <UiBadge v-if="costReport?.definitionVersion" tone="neutral">
                  {{ t('analytics.definitionVersion', { version: costReport.definitionVersion }) }}
                </UiBadge>
              </div>
              <p class="mt-1 text-sm text-ink-secondary">
                {{ t('analytics.pageSubtitle') }}
              </p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <UiButton
              variant="outline"
              size="sm"
              :loading="isRefreshingAll"
              @click="refreshAll"
            >
              <RefreshCw :size="14" aria-hidden="true" />
              {{ isRefreshingAll ? t('analytics.controls.refreshing') : t('analytics.controls.refreshAll') }}
            </UiButton>

            <UiButton
              variant="secondary"
              size="sm"
              @click="snapshotDialogOpen = true"
            >
              <Camera :size="14" aria-hidden="true" />
              {{ t('analytics.controls.freezeSnapshot') }}
            </UiButton>

            <a
              :href="battleCsvUrl"
              download
              class="gs-pressable inline-flex h-8.5 items-center justify-center gap-1.5 rounded-sm border border-border-default bg-surface px-3 text-[13px] font-medium whitespace-nowrap text-ink-primary transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
              data-gs-action="export-battle-csv"
            >
              <Download :size="14" aria-hidden="true" />
              <span>{{ t('analytics.controls.exportBattleCsv') }}</span>
            </a>
          </div>
        </div>

        <!-- 筛选条：窗口切换 / 粒度切换 / 日期区间 -->
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-4">
            <div class="flex items-center gap-2">
              <span class="text-xs font-medium text-ink-muted">
                {{ t('analytics.controls.windowLabel') }}
              </span>
              <UiTabs variant="underline" v-model="windowTab" :items="windowOptions" />
            </div>

            <div class="flex items-center gap-2">
              <span class="text-xs font-medium text-ink-muted">
                {{ t('analytics.controls.granularityLabel') }}
              </span>
              <UiTabs v-model="granularityTab" :items="granularityOptions" />
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <label class="flex items-center gap-1.5 text-xs text-ink-muted">
              <span>{{ t('analytics.controls.dateFromLabel') }}</span>
              <UiInput
                v-model="dateFrom"
                type="date"
                class="h-8 w-36 px-2.5 text-xs"
              />
            </label>
            <label class="flex items-center gap-1.5 text-xs text-ink-muted">
              <span>{{ t('analytics.controls.dateToLabel') }}</span>
              <UiInput
                v-model="dateTo"
                type="date"
                class="h-8 w-36 px-2.5 text-xs"
              />
            </label>
            <UiButton
              v-if="hasDateFilter"
              variant="ghost"
              size="xs"
              @click="clearDateFilter"
            >
              {{ t('analytics.controls.clearDates') }}
            </UiButton>
            <span class="gs-triad-slate text-xs">
              {{
                hasDateFilter
                  ? t('analytics.controls.activeRangeTag', {
                      from: dateFrom || '…',
                      to: dateTo || '…',
                    })
                  : t('analytics.controls.defaultRangeTag', { days: windowDays })
              }}
            </span>
          </div>
        </div>
      </header>

      <!-- ══ 第一层：四项经营指标与独立周报摘要 ══ -->
      <section class="border-b border-border-subtle bg-surface pb-4" data-gs-section="executive-tray">
        <div class="mb-3.5 flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="font-display text-sm font-semibold text-ink-primary">
            {{ t('analytics.overview.sectionTitle') }}
          </h2>
          <p class="text-xs text-ink-muted">
            {{ t('analytics.overview.sectionHint') }}
          </p>
        </div>

        <div class="grid grid-cols-1 gap-x-6 gap-y-5 border-b border-border-subtle pb-5 md:grid-cols-2 xl:grid-cols-4">
          <!-- KPI 1: 外联触达与互动（costReport 桶） -->
          <article class="flex min-w-0 flex-col" data-gs-kpi="outreach-delivery">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-ink-secondary">
                {{ t('analytics.overview.deliveryTitle') }}
              </span>
              <GainosOpticalIcon name="outreach" :size="18" />
            </div>

            <div v-if="overviewQuery.isPending.value" class="mt-3 space-y-2">
              <div class="h-7 w-24 animate-pulse rounded-xs bg-surface-subtle" />
              <div class="h-4 w-32 animate-pulse rounded-xs bg-surface-subtle" />
            </div>
            <div v-else-if="costError" class="mt-3 space-y-2">
              <p class="text-xs font-medium text-cinnabar-ink">
                {{ t('analytics.common.bucketFailedTitle') }}
              </p>
              <UiButton variant="outline" size="xs" @click="overviewQuery.refetch()">
                <RefreshCw :size="12" aria-hidden="true" />
                {{ t('analytics.common.retry') }}
              </UiButton>
            </div>
            <div v-else class="mt-2.5">
              <div class="flex flex-wrap items-baseline gap-2">
                <span class="gs-tabular font-display text-[30px] leading-tight font-semibold tracking-[-0.025em] text-ink-primary">
                  {{ formatInt(costReport?.metrics.eligibleSent) }}
                </span>
                <span class="text-xs text-ink-muted">
                  {{ t('analytics.overview.deliveryEligible') }}
                </span>
              </div>
              <div class="mt-2.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-secondary gs-tabular">
                <span>{{ t('analytics.overview.deliverySentRaw', { count: formatInt(costReport?.metrics.sent) }) }}</span>
                <span>{{ t('analytics.overview.deliveryReplies', { count: formatInt(costReport?.metrics.replies) }) }}</span>
                <span class="font-medium text-brand-ink">
                  {{ t('analytics.overview.deliveryMeetings', { count: formatInt(costReport?.metrics.meetings) }) }}
                </span>
              </div>
            </div>
          </article>

          <!-- KPI 2: 单位触达与会面成本（costReport 桶） -->
          <article class="flex min-w-0 flex-col" data-gs-kpi="unit-cost">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-ink-secondary">
                {{ t('analytics.overview.costTitle') }}
              </span>
              <GainosOpticalIcon name="quotes" :size="18" />
            </div>

            <div v-if="overviewQuery.isPending.value" class="mt-3 space-y-2">
              <div class="h-7 w-24 animate-pulse rounded-xs bg-surface-subtle" />
              <div class="h-4 w-32 animate-pulse rounded-xs bg-surface-subtle" />
            </div>
            <div v-else-if="costError" class="mt-3 space-y-2">
              <p class="text-xs font-medium text-cinnabar-ink">
                {{ t('analytics.common.bucketFailedTitle') }}
              </p>
              <UiButton variant="outline" size="xs" @click="overviewQuery.refetch()">
                <RefreshCw :size="12" aria-hidden="true" />
                {{ t('analytics.common.retry') }}
              </UiButton>
            </div>
            <div v-else class="mt-2.5">
              <div class="flex flex-wrap items-baseline justify-between gap-2">
                <span class="gs-tabular font-display text-[30px] leading-tight font-semibold tracking-[-0.025em] text-ink-primary">
                  {{ formatMicrosUsd(costReport?.costPerMeetingMicros) }}
                </span>
                <span class="text-xs text-ink-muted">
                  {{ t('analytics.overview.costPerMeetingLabel') }}
                </span>
              </div>
              <div class="mt-2.5 space-y-1 text-xs text-ink-secondary gs-tabular">
                <div class="flex items-center justify-between">
                  <span>{{ t('analytics.overview.costPerSentLabel') }}</span>
                  <span class="font-medium text-ink-primary">
                    {{ formatMicrosUsd(costReport?.costPerSentMicros) }}
                  </span>
                </div>
                <p class="text-[11px] text-ink-muted">
                  {{
                    costReport?.costPerMeetingMicros === null
                      ? t('analytics.overview.costNoMeetingHint')
                      : t('analytics.overview.costTotalLabel', {
                          amount: formatMicrosUsd(costReport?.metrics.costMicros),
                        })
                  }}
                </p>
              </div>
            </div>
          </article>

          <!-- KPI 3: 空间实体库与配额水位（usageSummary 桶） -->
          <article class="flex min-w-0 flex-col" data-gs-kpi="usage-quota">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-ink-secondary">
                {{ t('analytics.overview.usageTitle') }}
              </span>
              <UiBadge v-if="usageSummary" :tone="usageAlertMeta.tone" dot>
                {{ usageAlertMeta.label }}
              </UiBadge>
            </div>

            <div v-if="overviewQuery.isPending.value" class="mt-3 space-y-2">
              <div class="h-7 w-24 animate-pulse rounded-xs bg-surface-subtle" />
              <div class="h-4 w-32 animate-pulse rounded-xs bg-surface-subtle" />
            </div>
            <div v-else-if="usageError" class="mt-3 space-y-2">
              <p class="text-xs font-medium text-cinnabar-ink">
                {{ t('analytics.common.bucketFailedTitle') }}
              </p>
              <UiButton variant="outline" size="xs" @click="overviewQuery.refetch()">
                <RefreshCw :size="12" aria-hidden="true" />
                {{ t('analytics.common.retry') }}
              </UiButton>
            </div>
            <div v-else class="mt-2.5">
              <div class="flex flex-wrap items-baseline gap-2">
                <span class="gs-tabular font-display text-[30px] leading-tight font-semibold tracking-[-0.025em] text-ink-primary">
                  {{ formatInt(usageSummary?.saas.outreachSentInWindow ?? usageSummary?.saas.outreachSent30d) }}
                </span>
                <span class="text-xs text-ink-muted">
                  {{ t('analytics.overview.usageSentWindow') }}
                </span>
              </div>
              <div class="mt-2.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-secondary gs-tabular">
                <span>{{ t('analytics.overview.usageMembers', { count: formatInt(usageSummary?.saas.activeMembers) }) }}</span>
                <span>{{ t('analytics.overview.usageCampaigns', { count: formatInt(usageSummary?.saas.campaigns) }) }}</span>
                <span class="w-full text-[11px] text-ink-muted">
                  {{
                    usageSummary?.saas.storageQuota?.maxDocumentsPerWorkspace
                      ? t('analytics.overview.usageDocs', {
                          used: formatInt(usageSummary.sellerDocuments?.total ?? 0),
                          max: formatInt(usageSummary.saas.storageQuota.maxDocumentsPerWorkspace),
                        })
                      : t('analytics.overview.usageDocsNoLimit', {
                          used: formatInt(usageSummary?.sellerDocuments?.total),
                        })
                  }}
                </span>
              </div>
            </div>
          </article>

          <!-- KPI 4: AI 判定通过率（judgmentStats 独立查询） -->
          <article class="flex min-w-0 flex-col" data-gs-kpi="judgment-stats">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-ink-secondary">
                {{ t('analytics.overview.judgmentTitle') }}
              </span>
              <GainosOpticalIcon name="ai" :size="18" />
            </div>

            <UiButton v-if="!judgmentOpen" variant="outline" size="xs" @click="judgmentOpen = true">{{ t('common.loadPanel') }}</UiButton>
            <div v-else-if="judgmentStatsQuery.isPending.value" class="mt-3 space-y-2">
              <div class="h-7 w-24 animate-pulse rounded-xs bg-surface-subtle" />
              <div class="h-4 w-32 animate-pulse rounded-xs bg-surface-subtle" />
            </div>
            <div v-else-if="judgmentStatsQuery.isError.value" class="mt-3 space-y-2">
              <p class="text-xs font-medium text-cinnabar-ink">
                {{ t('analytics.common.bucketFailedTitle') }}
              </p>
              <UiButton variant="outline" size="xs" @click="judgmentStatsQuery.refetch()">
                <RefreshCw :size="12" aria-hidden="true" />
                {{ t('analytics.common.retry') }}
              </UiButton>
            </div>
            <div v-else class="mt-2.5">
              <div class="flex flex-wrap items-baseline gap-2">
                <span class="gs-tabular font-display text-[30px] leading-tight font-semibold tracking-[-0.025em] text-ink-primary">
                  {{ judgmentAccuracyText }}
                </span>
                <span class="text-xs text-ink-muted">
                  {{ t('analytics.overview.judgmentAccuracyLabel') }}
                </span>
              </div>
              <div class="mt-2.5 flex flex-wrap gap-x-2.5 gap-y-1 text-xs text-ink-secondary gs-tabular">
                <span class="text-pine-ink">{{ t('analytics.overview.judgmentAccepted', { count: formatInt(judgmentStats?.accepted) }) }}</span>
                <span>{{ t('analytics.overview.judgmentRejected', { count: formatInt(judgmentStats?.rejected) }) }}</span>
                <span>{{ t('analytics.overview.judgmentPending', { count: formatInt(judgmentStats?.pendingReview) }) }}</span>
              </div>
            </div>
          </article>

        </div>
        <!-- KPI 5: 周报转化速览（weeklyReport 桶） -->
        <article class="grid items-center gap-4 pt-4 sm:grid-cols-[minmax(0,1fr)_3fr]" data-gs-kpi="weekly-pulse">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-ink-secondary">
              {{ t('analytics.overview.weeklyMiniTitle') }}
            </span>
            <GainosOpticalIcon name="sourcing" :size="18" />
          </div>

          <div v-if="weeklyState.loading" class="mt-3 space-y-2">
            <div class="h-7 w-24 animate-pulse rounded-xs bg-surface-subtle" />
            <div class="h-4 w-32 animate-pulse rounded-xs bg-surface-subtle" />
          </div>
          <div v-else-if="weeklyState.error" class="mt-3 space-y-2">
            <p class="text-xs font-medium text-cinnabar-ink">
              {{ t('analytics.common.bucketFailedTitle') }}
            </p>
            <UiButton variant="outline" size="xs" @click="retryWeeklyReport">
              <RefreshCw :size="12" aria-hidden="true" />
              {{ t('analytics.common.retry') }}
            </UiButton>
          </div>
          <div v-else class="grid grid-cols-3 gap-2">
            <div>
              <p class="text-[11px] text-ink-muted">{{ t('analytics.overview.weeklyMiniDiscovered') }}</p>
              <p class="gs-tabular mt-0.5 font-display text-lg font-semibold text-ink-primary">
                {{ formatInt(weeklyState.data?.discovered) }}
              </p>
            </div>
            <div>
              <p class="text-[11px] text-ink-muted">{{ t('analytics.overview.weeklyMiniQualified') }}</p>
              <p class="gs-tabular mt-0.5 font-display text-lg font-semibold text-brand-ink">
                {{ formatInt(weeklyState.data?.qualified) }}
              </p>
            </div>
            <div>
              <p class="text-[11px] text-ink-muted">{{ t('analytics.overview.weeklyMiniWon') }}</p>
              <p class="gs-tabular mt-0.5 font-display text-lg font-semibold text-pine-ink">
                {{ formatInt(weeklyState.data?.won) }}
              </p>
            </div>
          </div>
        </article>
      </section>

      <!-- ══ 第二层：惰性 ECharts 6 双图表区 ══ -->
      <section class="grid grid-cols-1 gap-5 xl:grid-cols-2" data-gs-section="charts">
        <UiButton v-if="!trendsOpen" variant="outline" @click="trendsOpen = true">
          {{ t('analytics.charts.vricTitle') }} · {{ t('common.loadPanel') }}
        </UiButton>
        <AnalyticsTrendChart v-else
          mode="vric"
          :title="t('analytics.charts.vricTitle')"
          :subtitle="t('analytics.charts.vricSubtitle')"
          :loading="vricQuery.isPending.value"
          :error-message="vricQuery.isError.value ? formatErrorMessage(vricQuery.error.value) : null"
          :vric-buckets="vricQuery.data.value?.items ?? []"
          :badge-text="
            (vricQuery.data.value?.items.length ?? 0) > 0
              ? t('analytics.charts.vricBucketsCount', { count: vricQuery.data.value?.items.length ?? 0 })
              : ''
          "
          @retry="vricQuery.refetch()"
        />

        <AnalyticsTrendChart
          mode="source-yield"
          :title="t('analytics.charts.sourceYieldTitle')"
          :subtitle="t('analytics.charts.sourceYieldSubtitle')"
          :loading="sourceYieldState.loading"
          :error-message="sourceYieldState.error"
          :source-yield-buckets="sourceYieldState.items"
          :badge-text="
            sourceYieldState.items.length > 0
              ? t('analytics.charts.sourceYieldCount', { count: sourceYieldState.items.length })
              : ''
          "
          @retry="retrySourceYield"
        />
      </section>

      <!-- ══ 第三层：外联合规健康率（Wilson 95% 置信区间 + UNAVAILABLE 诚实披露） ══ -->
      <section class="border-t border-border-subtle py-5" data-gs-section="compliance-health">
        <header class="flex flex-wrap items-start justify-between gap-3">
          <div class="flex items-start gap-2.5">
            <GainosOpticalIcon name="shield" :size="20" class="mt-0.5" />
            <div>
              <h2 class="font-display text-sm font-semibold text-ink-primary">
                {{ t('analytics.compliance.sectionTitle') }}
              </h2>
              <p class="mt-0.5 text-xs text-ink-secondary">
                {{ t('analytics.compliance.sectionSubtitle') }}
              </p>
            </div>
          </div>
          <UiBadge v-if="costReport" tone="neutral">
            {{ t('analytics.controls.defaultRangeTag', { days: costReport.windowDays }) }}
          </UiBadge>
        </header>

        <div v-if="overviewQuery.isPending.value" class="mt-4 grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-4">
          <div
            v-for="idx in 4"
            :key="idx"
            class="h-36 animate-pulse rounded-md border border-border-subtle bg-shell/70"
          />
        </div>

        <div
          v-else-if="costError"
          class="mt-4 flex flex-col items-center justify-center rounded-md border border-cinnabar-border bg-cinnabar-bg/45 px-5 py-8 text-center"
        >
          <AlertCircle :size="22" class="text-cinnabar-accent" aria-hidden="true" />
          <p class="mt-2 text-sm font-semibold text-cinnabar-ink">
            {{ t('analytics.common.bucketFailedTitle') }}
          </p>
          <p class="mt-1 text-xs text-ink-secondary">{{ costError }}</p>
          <UiButton variant="outline" size="xs" class="mt-3" @click="overviewQuery.refetch()">
            <RefreshCw :size="12" aria-hidden="true" />
            {{ t('analytics.common.retry') }}
          </UiButton>
        </div>

        <div v-else class="mt-4 space-y-4">
          <!-- 4 个核心合规健康率 -->
          <div class="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-4">
            <article
              v-for="card in primaryRateCards"
              :key="card.key"
              class="flex flex-col justify-between rounded-md border border-border-subtle bg-shell/55 p-4"
              :data-gs-rate="card.slug"
              :data-gs-rate-status="card.rate.status === 'MEASURED' ? 'measured' : 'unavailable'"
            >
              <div>
                <div class="flex items-center justify-between gap-2">
                  <h3 class="text-xs font-semibold text-ink-primary">{{ card.label }}</h3>
                  <UiBadge :tone="card.badgeTone" dot>
                    {{
                      card.rate.status === 'MEASURED'
                        ? t('analytics.compliance.measuredBadge')
                        : t('analytics.compliance.unavailableBadge')
                    }}
                  </UiBadge>
                </div>
                <p class="mt-1 text-[11px] leading-relaxed text-ink-muted">
                  {{ card.desc }}
                </p>
              </div>

              <!-- 已实测：精确百分比 + Wilson 95% 区间 + 样本比 -->
              <div v-if="card.rate.status === 'MEASURED'" class="mt-3.5">
                <p class="gs-tabular font-display text-2xl font-semibold text-ink-primary">
                  {{ formatRatePercent(card.rate.value) }}
                </p>

                <!-- Wilson 95% 视觉区间标尺 -->
                <div class="relative mt-2.5 h-1.5 w-full overflow-hidden rounded-pill bg-surface-subtle">
                  <div
                    class="absolute top-0 h-full rounded-pill bg-brand-vivid/35"
                    :style="wilsonBarStyle(card.rate)"
                  />
                  <div
                    class="absolute top-0 h-full w-1 -translate-x-1/2 rounded-pill bg-brand-vivid"
                    :style="wilsonPointStyle(card.rate)"
                  />
                </div>

                <div class="mt-2 flex flex-wrap items-center justify-between gap-1 text-[11px] text-ink-secondary gs-tabular">
                  <span>
                    {{
                      t('analytics.compliance.wilsonRange', {
                        low: formatRatePercent(card.rate.wilson95.low),
                        high: formatRatePercent(card.rate.wilson95.high),
                      })
                    }}
                  </span>
                  <span class="font-mono text-ink-muted">
                    {{
                      t('analytics.compliance.sampleRatio', {
                        numerator: formatInt(card.rate.numerator),
                        denominator: formatInt(card.rate.denominator),
                      })
                    }}
                  </span>
                </div>
              </div>

              <!-- 口径未就绪：严禁显示 0%，以自然人话说明原因 -->
              <div v-else class="mt-3.5">
                <p class="gs-tabular font-display text-xl font-semibold text-ink-muted">
                  {{ t('analytics.common.dash') }}
                </p>
                <p class="mt-2 rounded-xs border border-brass-border/70 bg-brass-bg/55 px-2.5 py-1.5 text-[11px] leading-relaxed text-brass-ink">
                  {{ resolveUnavailableReason(card.rate.reason) }}
                </p>
              </div>
            </article>
          </div>

          <!-- 可选分层回复口径（RR1 / RR3） -->
          <div v-if="extendedRateCards.length > 0" class="grid grid-cols-1 gap-3.5 md:grid-cols-2">
            <article
              v-for="card in extendedRateCards"
              :key="card.key"
              class="flex flex-col justify-between rounded-md border border-border-subtle bg-surface p-3.5"
              :data-gs-rate="card.slug"
              :data-gs-rate-status="card.rate.status === 'MEASURED' ? 'measured' : 'unavailable'"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                  <h3 class="text-xs font-semibold text-ink-primary">{{ card.label }}</h3>
                  <p class="mt-0.5 text-[11px] text-ink-muted">{{ card.desc }}</p>
                </div>
                <UiBadge :tone="card.badgeTone" dot>
                  {{
                    card.rate.status === 'MEASURED'
                      ? t('analytics.compliance.measuredBadge')
                      : t('analytics.compliance.unavailableBadge')
                  }}
                </UiBadge>
              </div>

              <div v-if="card.rate.status === 'MEASURED'" class="mt-2.5 flex flex-wrap items-baseline justify-between gap-2 gs-tabular">
                <span class="font-display text-xl font-semibold text-ink-primary">
                  {{ formatRatePercent(card.rate.value) }}
                </span>
                <span class="text-[11px] text-ink-secondary">
                  {{
                    t('analytics.compliance.wilsonRange', {
                      low: formatRatePercent(card.rate.wilson95.low),
                      high: formatRatePercent(card.rate.wilson95.high),
                    })
                  }}
                  ·
                  {{
                    t('analytics.compliance.sampleRatio', {
                      numerator: formatInt(card.rate.numerator),
                      denominator: formatInt(card.rate.denominator),
                    })
                  }}
                </span>
              </div>
              <p v-else class="mt-2 text-xs leading-relaxed text-brass-ink">
                {{ resolveUnavailableReason(card.rate.reason) }}
              </p>
            </article>
          </div>

          <!-- limitations 口径局限披露条 -->
          <div
            v-if="costReport && costReport.limitations.length > 0"
            class="rounded-md border border-border-subtle bg-shell/75 px-4 py-3"
            data-gs-disclosure="limitations"
          >
            <button
              type="button"
              class="flex w-full cursor-pointer items-center justify-between gap-2 text-left text-xs font-medium text-ink-secondary transition-colors hover:text-ink-primary"
              :aria-expanded="limitationsExpanded"
              @click="limitationsExpanded = !limitationsExpanded"
            >
              <span class="inline-flex items-center gap-1.5">
                <Info :size="14" class="text-brand-vivid" aria-hidden="true" />
                {{ t('analytics.compliance.limitationsTitle', { count: costReport.limitations.length }) }}
              </span>
              <span class="inline-flex items-center gap-1 text-[11px] text-ink-muted">
                {{
                  limitationsExpanded
                    ? t('analytics.compliance.limitationsToggleHide')
                    : t('analytics.compliance.limitationsToggleShow')
                }}
                <ChevronUp v-if="limitationsExpanded" :size="14" aria-hidden="true" />
                <ChevronDown v-else :size="14" aria-hidden="true" />
              </span>
            </button>
            <ul
              v-if="limitationsExpanded"
              class="mt-2.5 space-y-1.5 border-t border-border-subtle pt-2.5 text-xs leading-relaxed text-ink-secondary"
            >
              <li
                v-for="(note, idx) in costReport.limitations"
                :key="idx"
                class="flex items-start gap-2"
              >
                <span class="gs-dot gs-dot-neutral mt-1.5" aria-hidden="true" />
                <span>{{ note }}</span>
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- ══ 第四层：周报摘要 + 每日发信对账 ══ -->
      <section class="grid grid-cols-1 gap-5 xl:grid-cols-12" data-gs-section="weekly-and-reconciliation">
        <!-- 周报漏斗与亮点（占 6 列） -->
        <article class="flex min-w-0 flex-col border-t border-border-subtle py-5 xl:col-span-6" data-gs-panel="weekly-report">
          <header class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 class="font-display text-sm font-semibold text-ink-primary">
                {{ t('analytics.weekly.sectionTitle') }}
              </h2>
              <p class="mt-0.5 text-xs text-ink-secondary">
                {{ t('analytics.weekly.sectionSubtitle') }}
              </p>
            </div>
            <UiBadge
              v-if="weeklyState.data?.weekStart && weeklyState.data?.weekEnd"
              tone="neutral"
            >
              {{
                t('analytics.weekly.periodLabel', {
                  start: weeklyState.data.weekStart,
                  end: weeklyState.data.weekEnd,
                })
              }}
            </UiBadge>
          </header>

          <div v-if="weeklyState.loading" class="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div v-for="idx in 7" :key="idx" class="h-16 animate-pulse rounded-sm bg-surface-subtle" />
          </div>

          <div
            v-else-if="weeklyState.error"
            class="mt-4 flex flex-col items-center justify-center rounded-sm border border-cinnabar-border bg-cinnabar-bg/45 px-4 py-8 text-center"
          >
            <AlertCircle :size="20" class="text-cinnabar-accent" aria-hidden="true" />
            <p class="mt-2 text-xs font-semibold text-cinnabar-ink">
              {{ t('analytics.common.bucketFailedTitle') }}
            </p>
            <p class="mt-1 text-xs text-ink-secondary">{{ weeklyState.error }}</p>
            <UiButton variant="outline" size="xs" class="mt-3" @click="retryWeeklyReport">
              <RefreshCw :size="12" aria-hidden="true" />
              {{ t('analytics.common.retry') }}
            </UiButton>
          </div>

          <div
            v-else-if="!weeklyState.data"
            class="mt-4 flex flex-1 flex-col items-center justify-center rounded-sm border border-border-subtle bg-shell/65 px-5 py-8 text-center"
          >
            <EmptySourcingCompass :width="136" :height="88" />
            <p class="mt-2 text-sm font-semibold text-ink-primary">
              {{ t('analytics.weekly.emptyTitle') }}
            </p>
            <p class="mt-1 max-w-sm text-xs text-ink-secondary">
              {{ t('analytics.weekly.emptyDesc') }}
            </p>
          </div>

          <div v-else class="mt-4 flex flex-1 flex-col justify-between gap-4">
            <!-- 7 阶段漏斗（严守 null 显示 "—"） -->
            <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div
                v-for="stage in weeklyStages"
                :key="stage.key"
                class="rounded-sm border border-border-subtle bg-shell/60 px-3 py-2.5"
              >
                <p class="text-[11px] text-ink-muted">{{ stage.label }}</p>
                <p class="gs-tabular mt-1 font-display text-lg font-semibold text-ink-primary">
                  {{ formatInt(stage.value) }}
                </p>
              </div>
            </div>

            <!-- 周期亮点 -->
            <div class="rounded-sm border border-border-subtle bg-shell/45 p-3.5">
              <h3 class="text-xs font-semibold text-ink-primary">
                {{ t('analytics.weekly.highlightsTitle') }}
              </h3>
              <ul
                v-if="weeklyState.data.highlights && weeklyState.data.highlights.length > 0"
                class="mt-2 space-y-1.5 text-xs leading-relaxed text-ink-secondary"
              >
                <li
                  v-for="(item, idx) in weeklyState.data.highlights"
                  :key="idx"
                  class="flex items-start gap-2"
                >
                  <span class="gs-dot gs-dot-brand mt-1.5" aria-hidden="true" />
                  <span>{{ item }}</span>
                </li>
              </ul>
              <p v-else class="mt-1.5 text-xs text-ink-muted">
                {{ t('analytics.weekly.highlightsEmpty') }}
              </p>
            </div>
          </div>
        </article>

        <!-- 每日发信台账对账（占 6 列） -->
        <UiButton v-if="!reconciliationOpen" class="xl:col-span-6" variant="outline" @click="reconciliationOpen = true">
          {{ t('analytics.reconciliation.sectionTitle') }} · {{ t('common.loadPanel') }}
        </UiButton>
        <article v-else class="flex min-w-0 flex-col border-t border-border-subtle py-5 xl:col-span-6" data-gs-panel="reconciliation">
          <header class="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 class="font-display text-sm font-semibold text-ink-primary">
                {{ t('analytics.reconciliation.sectionTitle') }}
              </h2>
              <p class="mt-0.5 text-xs text-ink-secondary">
                {{ t('analytics.reconciliation.sectionSubtitle') }}
              </p>
            </div>

            <form
              class="flex flex-wrap items-center gap-2"
              @submit.prevent="applyReconciliationDate"
            >
              <label class="flex items-center gap-1.5 text-xs text-ink-muted">
                <Calendar :size="13" aria-hidden="true" />
                <span class="sr-only">{{ t('analytics.reconciliation.dateLabel') }}</span>
                <UiInput
                  v-model="reconciliationDate"
                  type="date"
                  class="h-8 w-36 px-2.5 text-xs"
                />
              </label>
              <UiButton
                type="submit"
                variant="outline"
                size="xs"
                :loading="reconciliationQuery.isFetching.value"
              >
                {{ t('analytics.reconciliation.queryBtn') }}
              </UiButton>
            </form>
          </header>

          <div v-if="reconciliationQuery.isPending.value" class="mt-4 space-y-3">
            <div class="h-14 animate-pulse rounded-sm bg-surface-subtle" />
            <div class="h-28 animate-pulse rounded-sm bg-surface-subtle" />
          </div>

          <div
            v-else-if="reconciliationQuery.isError.value"
            class="mt-4 flex flex-col items-center justify-center rounded-sm border border-cinnabar-border bg-cinnabar-bg/45 px-4 py-8 text-center"
          >
            <AlertCircle :size="20" class="text-cinnabar-accent" aria-hidden="true" />
            <p class="mt-2 text-xs font-semibold text-cinnabar-ink">
              {{ t('analytics.common.bucketFailedTitle') }}
            </p>
            <p class="mt-1 text-xs text-ink-secondary">
              {{ formatErrorMessage(reconciliationQuery.error.value) }}
            </p>
            <UiButton variant="outline" size="xs" class="mt-3" @click="reconciliationQuery.refetch()">
              <RefreshCw :size="12" aria-hidden="true" />
              {{ t('analytics.common.retry') }}
            </UiButton>
          </div>

          <div v-else-if="reconciliationView" class="mt-4 flex flex-1 flex-col gap-3.5">
            <!-- 对账状态摘要条 -->
            <div class="flex flex-wrap items-center justify-between gap-3 rounded-sm border border-border-subtle bg-shell/65 px-3.5 py-2.5">
              <div class="flex flex-wrap items-center gap-2">
                <UiBadge :tone="reconciliationView.matched ? 'success' : 'danger'" dot>
                  {{
                    reconciliationView.matched
                      ? t('analytics.reconciliation.statusMatched')
                      : t('analytics.reconciliation.statusMismatch', { count: reconciliationView.diffCount })
                  }}
                </UiBadge>
                <span class="font-mono text-xs text-ink-muted">
                  {{ reconciliationView.day }}
                </span>
              </div>

              <div class="flex flex-wrap items-center gap-4 text-xs text-ink-secondary gs-tabular">
                <span v-if="reconciliationView.sendsCount !== null">
                  {{ t('analytics.reconciliation.sendsCountLabel') }}：
                  <strong class="font-semibold text-ink-primary">{{ formatInt(reconciliationView.sendsCount) }}</strong>
                </span>
                <span v-if="reconciliationView.draftsCount !== null">
                  {{ t('analytics.reconciliation.draftsCountLabel') }}：
                  <strong class="font-semibold text-ink-primary">{{ formatInt(reconciliationView.draftsCount) }}</strong>
                </span>
                <span>
                  {{ t('analytics.reconciliation.diffCountLabel') }}：
                  <strong :class="reconciliationView.diffCount > 0 ? 'font-semibold text-cinnabar-ink' : 'font-semibold text-pine-ink'">
                    {{ formatInt(reconciliationView.diffCount) }}
                  </strong>
                </span>
              </div>
            </div>

            <!-- 零缺口确认卡 -->
            <div
              v-if="reconciliationView.gaps.length === 0"
              class="flex flex-1 flex-col items-center justify-center rounded-sm border border-pine-border/70 bg-pine-bg/45 px-5 py-7 text-center"
              data-gs-state="reconciliation-matched"
            >
              <CheckCircle2 :size="26" class="text-pine-accent" aria-hidden="true" />
              <p class="mt-2 text-sm font-semibold text-pine-ink">
                {{ t('analytics.reconciliation.emptyMatchedTitle', { day: reconciliationView.day }) }}
              </p>
              <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
                {{ t('analytics.reconciliation.emptyMatchedDesc') }}
              </p>
            </div>

            <!-- 异常缺口列表 -->
            <div v-else class="overflow-x-auto border-y border-border-subtle">
              <table class="w-full min-w-[480px] border-collapse text-left text-xs">
                <thead class="gs-table-head">
                  <tr>
                    <th class="px-3 py-2 font-medium">{{ t('analytics.reconciliation.colCode') }}</th>
                    <th class="px-3 py-2 font-medium">{{ t('analytics.reconciliation.colBatch') }}</th>
                    <th class="px-3 py-2 font-medium">{{ t('analytics.reconciliation.colDraft') }}</th>
                    <th class="px-3 py-2 font-medium">{{ t('analytics.reconciliation.colSend') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="(gap, idx) in reconciliationView.gaps"
                    :key="`${gap.code}-${gap.draftId}-${idx}`"
                    class="gs-table-row"
                  >
                    <td class="px-3 py-2.5 align-top">
                      <span class="font-medium text-cinnabar-ink">{{ gap.description }}</span>
                    </td>
                    <td class="px-3 py-2.5 align-top font-mono text-[11px] text-ink-secondary">
                      {{ gap.batchId }}
                    </td>
                    <td class="px-3 py-2.5 align-top font-mono text-[11px] text-ink-secondary">
                      {{ gap.draftId }}
                    </td>
                    <td class="px-3 py-2.5 align-top font-mono text-[11px] text-ink-muted">
                      {{ gap.sendRef }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <!-- 对账范围局限说明 -->
            <div
              v-if="reconciliationView.limitations.length > 0"
              class="rounded-sm border border-border-subtle bg-shell/55 px-3 py-2 text-[11px] leading-relaxed text-ink-muted"
            >
              <span class="font-medium text-ink-secondary">{{ t('analytics.reconciliation.limitationsTitle') }}：</span>
              <span>{{ reconciliationView.limitations.join(' ') }}</span>
            </div>
          </div>
        </article>
      </section>

      <!-- ══ 指标目录与观测口径折叠查阅卡（按需懒查询） ══ -->
      <section class="overflow-hidden border-t border-border-subtle" data-gs-section="metrics-catalog">
        <button
          type="button"
          class="flex w-full cursor-pointer items-center justify-between gap-4 px-5 py-4 text-left transition-colors hover:bg-surface-hover/70"
          :aria-expanded="catalogOpen"
          @click="catalogOpen = !catalogOpen"
        >
          <div class="flex min-w-0 items-center gap-3">
            <GainosOpticalIcon name="catalog" :size="20" />
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="font-display text-sm font-semibold text-ink-primary">
                  {{ t('analytics.catalog.sectionTitle') }}
                </h2>
                <UiBadge v-if="catalogQuery.data.value" tone="neutral">
                  {{ t('analytics.catalog.countBadge', { count: catalogQuery.data.value.length }) }}
                </UiBadge>
              </div>
              <p class="mt-0.5 text-xs text-ink-secondary">
                {{ t('analytics.catalog.sectionSubtitle') }}
              </p>
            </div>
          </div>

          <span class="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-brand-ink">
            <span>
              {{ catalogOpen ? t('analytics.catalog.collapseBtn') : t('analytics.catalog.expandBtn') }}
            </span>
            <ChevronUp v-if="catalogOpen" :size="15" aria-hidden="true" />
            <ChevronDown v-else :size="15" aria-hidden="true" />
          </span>
        </button>

        <div v-if="catalogOpen" class="border-t border-border-subtle px-5 py-4">
          <div v-if="catalogQuery.isPending.value" class="space-y-2.5">
            <div v-for="idx in 4" :key="idx" class="h-10 animate-pulse rounded-sm bg-surface-subtle" />
          </div>

          <div
            v-else-if="catalogQuery.isError.value"
            class="flex flex-col items-center justify-center rounded-sm border border-cinnabar-border bg-cinnabar-bg/45 px-4 py-7 text-center"
          >
            <AlertCircle :size="20" class="text-cinnabar-accent" aria-hidden="true" />
            <p class="mt-2 text-xs font-semibold text-cinnabar-ink">
              {{ t('analytics.common.bucketFailedTitle') }}
            </p>
            <p class="mt-1 text-xs text-ink-secondary">
              {{ formatErrorMessage(catalogQuery.error.value) }}
            </p>
            <UiButton variant="outline" size="xs" class="mt-3" @click="catalogQuery.refetch()">
              <RefreshCw :size="12" aria-hidden="true" />
              {{ t('analytics.common.retry') }}
            </UiButton>
          </div>

          <div
            v-else-if="(catalogQuery.data.value?.length ?? 0) === 0"
            class="flex flex-col items-center justify-center rounded-sm border border-border-subtle bg-shell/65 px-5 py-8 text-center"
          >
            <EmptySourcingCompass :width="136" :height="88" />
            <p class="mt-2 text-sm font-semibold text-ink-primary">
              {{ t('analytics.catalog.emptyTitle') }}
            </p>
            <p class="mt-1 max-w-md text-xs text-ink-secondary">
              {{ t('analytics.catalog.emptyDesc') }}
            </p>
          </div>

          <div v-else class="space-y-3">
            <div class="relative max-w-sm">
              <Search
                :size="14"
                class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted"
                aria-hidden="true"
              />
              <UiInput
                v-model="catalogKeyword"
                type="search"
                :placeholder="t('analytics.catalog.searchPlaceholder')"
                class="h-8.5 pl-8.5 text-xs"
              />
            </div>

            <div
              v-if="filteredCatalogItems.length === 0"
              class="rounded-sm border border-border-subtle bg-shell/60 px-4 py-6 text-center"
            >
              <p class="text-xs font-semibold text-ink-primary">
                {{ t('analytics.catalog.emptyFilteredTitle') }}
              </p>
              <p class="mt-1 text-xs text-ink-secondary">
                {{ t('analytics.catalog.emptyFilteredDesc') }}
              </p>
            </div>

            <div v-else class="overflow-x-auto border-y border-border-subtle">
              <table class="w-full min-w-[600px] border-collapse text-left text-xs">
                <thead class="gs-table-head">
                  <tr>
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colCode') }}</th>
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colName') }}</th>
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colTier') }}</th>
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colUnit') }}</th>
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colStatus') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="metric in filteredCatalogItems"
                    :key="metric.code"
                    class="gs-table-row"
                  >
                    <td class="px-3.5 py-2.5 align-top font-mono font-medium text-brand-ink">
                      {{ metric.code }}
                    </td>
                    <td class="px-3.5 py-2.5 align-top">
                      <p class="font-medium text-ink-primary">
                        {{ metric.name || t('analytics.common.dash') }}
                      </p>
                      <p v-if="metric.description" class="mt-0.5 text-[11px] leading-relaxed text-ink-muted">
                        {{ metric.description }}
                      </p>
                    </td>
                    <td class="px-3.5 py-2.5 align-top text-ink-secondary">
                      {{ metric.tier || t('analytics.common.dash') }}
                    </td>
                    <td class="px-3.5 py-2.5 align-top font-mono text-ink-secondary">
                      {{ metric.unit || t('analytics.common.dash') }}
                    </td>
                    <td class="px-3.5 py-2.5 align-top">
                      <UiBadge tone="neutral">
                        {{ metric.status || t('analytics.common.dash') }}
                      </UiBadge>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- ══ 冻结指标快照确认弹窗（UiDialog） ══ -->
    <UiDialog
      v-model:open="snapshotDialogOpen"
      :title="t('analytics.snapshot.dialogTitle')"
      :description="t('analytics.snapshot.dialogDesc', { days: windowDays })"
    >
      <div class="space-y-3">
        <div class="rounded-md border border-border-subtle bg-shell/80 p-3.5 text-xs">
          <div class="flex items-center justify-between py-1">
            <span class="text-ink-muted">{{ t('analytics.snapshot.windowSummaryLabel') }}</span>
            <span class="font-semibold text-ink-primary">
              {{ t('analytics.snapshot.windowSummaryValue', { days: windowDays }) }}
            </span>
          </div>
          <div class="flex items-center justify-between border-t border-border-subtle py-1 pt-2">
            <span class="text-ink-muted">{{ t('analytics.snapshot.versionLabel') }}</span>
            <span class="font-mono text-ink-primary">
              {{ costReport?.definitionVersion || t('analytics.common.dash') }}
            </span>
          </div>
        </div>

        <p class="flex items-start gap-2 text-xs leading-relaxed text-ink-secondary">
          <ShieldCheck :size="15" class="mt-0.5 shrink-0 text-pine-accent" aria-hidden="true" />
          <span>{{ t('analytics.snapshot.note') }}</span>
        </p>
      </div>

      <template #footer>
        <UiButton
          variant="outline"
          size="sm"
          :disabled="snapshotMutation.isPending.value"
          @click="snapshotDialogOpen = false"
        >
          {{ t('analytics.snapshot.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="snapshotMutation.isPending.value"
          @click="snapshotMutation.mutate()"
        >
          {{
            snapshotMutation.isPending.value
              ? t('analytics.snapshot.submitting')
              : t('analytics.snapshot.confirmBtn')
          }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
