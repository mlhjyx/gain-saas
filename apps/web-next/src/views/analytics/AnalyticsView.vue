<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Compass,
  Download,
  FileText,
  Info,
  RefreshCw,
  Search,
  ShieldCheck,
} from '@lucide/vue';
import { useEventListener } from '@vueuse/core';
import dayjs from 'dayjs';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import {
  createOutreachMetricSnapshot,
  fetchAnalyticsOverview,
  downloadAnalyticsReport,
  isReportProfileId,
  isReportWeek,
  getJudgmentStats,
  getMetricsCatalog,
  getOutreachReconciliation,
  getSourceYieldMetrics,
  getVricMetrics,
  type CohortRate,
  type MetricCatalogItem,
  type OutreachReconciliationReport,
  type ReportKind,
} from '@/api/domains/analytics';
import { sourcingApi } from '@/api/domains/sourcing';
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
  UiSelect,
  UiTabs,
  type TabOption,
} from '@/components/ui';
import { CountryFlagSvg, GainIcon } from '@/components/visual';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import AnalyticsTrendChart from './AnalyticsTrendChart.vue';
import WeeklySourcing from './WeeklySourcing.vue';
import { completeSourcingWeeks, countCompleteWeeks, loadWeeklySourcing } from './weekly-sourcing';

const { t, te, locale } = useI18n();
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

// Charts use inclusive UTC calendar days. Mail and snapshots use rolling windows.
const todayUtc = ref(dayjs.utc().format('YYYY-MM-DD'));
useEventListener('focus', () => { todayUtc.value = dayjs.utc().format('YYYY-MM-DD'); });
const sourcingPeriod = computed(() => completeSourcingWeeks(todayUtc.value));
const dateFrom = ref('');
const dateTo = ref('');
const hasDateFilter = computed(() => !!(dateFrom.value || dateTo.value));
const rangeError = computed(() => {
  if (!hasDateFilter.value) return '';
  if (!dateFrom.value || !dateTo.value) return t('analytics.controls.incompleteRange');
  if (dateFrom.value > dateTo.value) return t('analytics.controls.reversedRange');
  return '';
});
const chartDates = computed(() => hasDateFilter.value
  ? { from: dateFrom.value, to: dateTo.value }
  : { from: dayjs.utc(todayUtc.value).subtract(windowDays.value - 1, 'day').format('YYYY-MM-DD'), to: todayUtc.value });
const vricQueryParams = computed(() => ({
  ...chartDates.value, granularity: granularity.value, limit: 180,
}));
const sourceQueryParams = computed(() => ({
  ...chartDates.value, granularity: granularity.value === 'weekly' ? 'week' as const : 'day' as const, limit: 500,
}));

const reportProfileId = ref('');
const reportWeek = ref('');
const includeReviewable = ref(false);
watch(reportWeek, () => { includeReviewable.value = false; });
const weekInputIncomplete = ref(false);
const normalizedWeek = computed(() => reportWeek.value.trim());
const invalidWeek = computed(() => weekInputIncomplete.value ||
  (!!normalizedWeek.value && !isReportWeek(normalizedWeek.value)));

function checkWeekInput(event: Event) {
  weekInputIncomplete.value = (event.target as HTMLInputElement).validity.badInput;
}

const windowOptions = computed<TabOption[]>(() => [
  { value: '28', label: t('analytics.controls.window28') },
  { value: '30', label: t('analytics.controls.window30') },
]);

const granularityOptions = computed<TabOption[]>(() => [
  { value: 'daily', label: t('analytics.controls.granularityDaily') },
  { value: 'weekly', label: t('analytics.controls.granularityWeekly') },
]);

const reconciliationDate = ref<string>(dayjs.utc().subtract(1, 'day').format('YYYY-MM-DD'));
const activeReconciliationDate = ref<string>(reconciliationDate.value);

const explanationOpen = ref(false);
const advancedOpen = ref(false);
const showDetails = computed(() => isAdmin.value && advancedOpen.value);
const snapshotDialogOpen = ref(false);
const limitationsExpanded = ref(false);
const reportsOpen = ref(false);
const marketsOpen = ref(false);
const judgmentOpen = ref(false);
const trendsOpen = ref(false);
const reconciliationOpen = ref(false);
const catalogOpen = ref(false);
const catalogKeyword = ref('');

// ── 3. 全量受保护查询（100% 绑定 enabled: isAdmin，单桶独立容错） ──

const overviewQuery = useQuery({
  queryKey: computed(() => [...queryKeys.analytics.overview(windowDays.value), sessionStore.workspaceId]),
  queryFn: ({ signal }) => fetchAnalyticsOverview(windowDays.value, signal),
  enabled: isAdmin,
  staleTime: 30_000,
});

// Independent of the rolling email period and of the date filters in advanced statistics.
const weeklySourcingQuery = useQuery({
  queryKey: computed(() => [...queryKeys.analytics.metrics('source-yield'), 'complete-weeks',
    sessionStore.workspaceId, sourcingPeriod.value.from, sourcingPeriod.value.to]),
  queryFn: ({ signal }) => loadWeeklySourcing(sourcingPeriod.value, getSourceYieldMetrics, signal),
  enabled: isAdmin,
  staleTime: 30_000,
});

const judgmentStatsQuery = useQuery({
  queryKey: computed(() => [...queryKeys.analytics.judgmentStats(), windowDays.value]),
  queryFn: ({ signal }) => getJudgmentStats(windowDays.value, signal),
  enabled: computed(() => showDetails.value && judgmentOpen.value),
  staleTime: 30_000,
});

const vricQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.metricsQuery('vric', vricQueryParams.value)),
  queryFn: ({ signal }) => getVricMetrics(vricQueryParams.value, signal),
  enabled: computed(() => showDetails.value && trendsOpen.value && !rangeError.value),
  staleTime: 30_000,
});

const trendItems = computed(() => vricQuery.data.value?.items ?? []);
const trendPeriods = computed(() => new Set(trendItems.value.map(row => row.bucketStart)).size);
const trendSubtitle = computed(() => trendItems.value.length && !trendItems.value.some(row => 'strict' in row || 'plus' in row)
  ? t('analytics.charts.funnelSubtitle') : t('analytics.charts.vricSubtitle'));

const sourceQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.metricsQuery('source-yield', sourceQueryParams.value)),
  queryFn: ({ signal }) => getSourceYieldMetrics(sourceQueryParams.value, signal),
  enabled: computed(() => showDetails.value && !rangeError.value),
  staleTime: 30_000,
});
const sourceItems = computed(() => sourceQuery.data.value?.items ?? []);

const profilesQuery = useQuery({
  queryKey: computed(() => [...queryKeys.analytics.all, 'report-profiles', sessionStore.workspaceId]),
  queryFn: ({ signal }) => sourcingApi.listBuyerProfiles(undefined, signal),
  enabled: computed(() => isAdmin.value && (reportsOpen.value || marketsOpen.value)),
  staleTime: 30_000,
});

const reportProfiles = computed(() => (profilesQuery.data.value ?? [])
  .filter(profile => isReportProfileId(profile.id))
  .map(profile => ({ value: profile.id, label: profile.name })));
const regionName = computed(() => new Intl.DisplayNames([locale.value], { type: 'region', fallback: 'none' }));
const marketRows = computed(() => {
  const rows = new Map<string, Set<string>>();
  for (const profile of profilesQuery.data.value ?? []) {
    for (const market of profile.targetMarkets ?? []) {
      const label = market.trim();
      if (!label) continue;
      const key = /^[A-Za-z]{2}$/.test(label) ? label.toUpperCase().replace(/^UK$/, 'GB') : label;
      const names = rows.get(key) ?? new Set<string>();
      if (profile.name) names.add(profile.name);
      rows.set(key, names);
    }
  }
  return [...rows].map(([key, profiles]) => {
    const iso = /^[A-Z]{2}$/.test(key) ? key : null;
    return { key, iso, name: iso ? regionName.value.of(iso) ?? key : key, profiles: [...profiles] };
  }).sort((a, b) => a.name.localeCompare(b.name, locale.value));
});
const selectedProfile = computed({
  get: () => reportProfiles.value.find(profile => profile.value === reportProfileId.value)?.value
    ?? (reportProfiles.value.length === 1 ? reportProfiles.value[0]!.value : ''),
  set: (id: string) => { reportProfileId.value = id; },
});
function reportErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return t('analytics.weekly.downloadFailed');
  if (error.code === 'WEEKLY_REPORT_TOO_LARGE' || error.engineCode === 'WEEKLY_REPORT_TOO_LARGE') {
    return t('analytics.weekly.tooLarge');
  }
  if (error.status === 403) return t('analytics.weekly.noAccess');
  if (error.status === 404) return t('analytics.weekly.profileMissing');
  if (error.code === 'REPORT_PERIOD_MISMATCH') return t('analytics.weekly.periodMismatch');
  if (error.code === 'INVALID_CSV' || error.code === 'EMPTY_CSV') return t('analytics.weekly.invalidFile');
  if (error.isNetwork) return t('common.networkError');
  return error.userCopy?.title || t('analytics.weekly.downloadFailed');
}

const exportController = new AbortController();
onBeforeUnmount(() => exportController.abort());
watch(() => sessionStore.sessionGeneration, () => exportController.abort(), { flush: 'sync' });
const reportDownload = useMutation({
  retry: false,
  mutationFn: async (kind: ReportKind) => {
    const profile = reportProfiles.value.find(item => item.value === selectedProfile.value);
    if (!isAdmin.value || !profile || profilesQuery.isError.value || invalidWeek.value) {
      throw new Error('Report unavailable');
    }
    const receipt = await downloadAnalyticsReport(kind, profile.value, normalizedWeek.value || undefined,
      exportController.signal, kind === 'battle-csv' && includeReviewable.value);
    return { ...receipt, profile: profile.label };
  },
  onSuccess: () => {
    if (!exportController.signal.aborted) toast.success(t('analytics.weekly.downloadStarted'));
  },
  onError: (err) => {
    if (!exportController.signal.aborted) toast.error(reportErrorMessage(err));
  },
});
watch([selectedProfile, normalizedWeek], () => {
  if (reportDownload.isError.value) reportDownload.reset();
});
const canDownload = computed(() => isAdmin.value && !!selectedProfile.value && !invalidWeek.value &&
  !profilesQuery.isError.value && !reportDownload.isPending.value);
const lastDownload = computed(() => reportDownload.data.value);

const reconciliationQuery = useQuery({
  queryKey: computed(() => queryKeys.analytics.reconciliation(activeReconciliationDate.value)),
  queryFn: ({ signal }) =>
    getOutreachReconciliation(activeReconciliationDate.value || undefined, signal),
  enabled: computed(() => showDetails.value && reconciliationOpen.value),
  staleTime: 30_000,
});

const catalogQuery = useQuery({
  queryKey: queryKeys.analytics.metrics('catalog'),
  queryFn: ({ signal }) => getMetricsCatalog(signal),
  enabled: computed(() => showDetails.value && catalogOpen.value),
  staleTime: 120_000,
});

// ── 4. 冻结指标快照 Mutation ──

const snapshotMutation = useMutation({
  retry: false,
  mutationFn: (days: 28 | 30) => {
    if (!isAdmin.value) throw new Error(t('analytics.guard.title'));
    return createOutreachMetricSnapshot(days);
  },
  onSuccess: (rows, days) => {
    snapshotDialogOpen.value = false;
    toast.success(t('analytics.snapshot.successToast', { count: rows.length, days }));
    void queryClient.invalidateQueries({
      queryKey: queryKeys.analytics.overview(days),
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

const numberFormat = computed(() => new Intl.NumberFormat(locale.value === 'en-US' ? 'en-US' : 'zh-CN'));
const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const smallUsdFormat = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 6,
});

function formatInt(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return t('analytics.common.dash');
  return numberFormat.value.format(value);
}

function formatMicrosUsd(micros: number | null | undefined): string {
  if (typeof micros !== 'number' || !Number.isFinite(micros)) return t('analytics.common.dash');
  const usd = micros / 1_000_000;
  return (usd > 0 && usd < 0.01 ? smallUsdFormat : usdFormat).format(usd);
}

function formatRatePercent(ratio: number | null | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return t('analytics.common.dash');
  const normalized = ratio <= 1 && ratio >= 0 ? ratio * 100 : ratio;
  return `${normalized.toFixed(2)}%`;
}

// ── 6. 经营数据与派生视图状态（单桶隔离降级） ──

const costBucket = computed(() => overviewQuery.data.value?.costReport ?? null);
const usageBucket = computed(() => overviewQuery.data.value?.usageSummary ?? null);

const costReport = computed(() => {
  const report = costBucket.value?.ok ? costBucket.value.data : null;
  return report?.windowDays === windowDays.value && report.metrics ? report : null;
});
const usageSummary = computed(() => (usageBucket.value?.ok ? usageBucket.value.data : null));

const costError = computed<string | null>(() => {
  if (overviewQuery.isError.value) return formatErrorMessage(overviewQuery.error.value);
  if (costBucket.value && !costBucket.value.ok) return formatErrorMessage(costBucket.value.error);
  if (costBucket.value?.ok && !costReport.value) return t('analytics.common.bucketFailedTitle');
  return null;
});

const usageError = computed<string | null>(() => {
  if (overviewQuery.isError.value) return formatErrorMessage(overviewQuery.error.value);
  if (usageBucket.value && !usageBucket.value.ok) return formatErrorMessage(usageBucket.value.error);
  return null;
});

const teamPeriod = computed(() => {
  const end = costReport.value?.metrics.windowEnd;
  if (!end || !dayjs.utc(end).isValid()) return t('analytics.team.label');
  const date = new Intl.DateTimeFormat(locale.value, { timeZone: 'UTC', month: 'short', day: 'numeric' })
    .format(dayjs.utc(end).toDate());
  return t('analytics.team.through', { date });
});

const estimateFormat = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 6 }));
const teamMetrics = computed(() => {
  const metrics = costReport.value?.metrics;
  const micros = metrics?.costMicros;
  const estimate = typeof micros === 'number' && Number.isFinite(micros)
    ? estimateFormat.value.format(micros / 1_000_000) : t('analytics.common.dash');
  const count = (key: 'sent' | 'replies' | 'meetings', unitKey: string) => {
    const value = metrics?.[key];
    return { key, value: formatInt(value), unit: value == null ? '' : t(unitKey, value) };
  };
  return [
    count('sent', 'analytics.team.emails'),
    count('replies', 'analytics.team.replyUnit'),
    count('meetings', 'analytics.team.meetingUnit'),
    { key: 'estimate', value: estimate, unit: t('analytics.team.usd') },
  ];
});

const outcomeMetrics = computed(() => {
  const weekly = weeklySourcingQuery.data.value?.weeks ?? [];
  const mail = costReport.value?.metrics;
  const sourcingScope = t('analytics.editorial.completeWeeks');
  const teamScope = t('analytics.editorial.teamWindow', { days: windowDays.value });
  return [
    { key: 'found', value: countCompleteWeeks(weekly, 'found'), loading: weeklySourcingQuery.isPending.value, scope: sourcingScope },
    { key: 'qualified', value: countCompleteWeeks(weekly, 'qualified'), loading: weeklySourcingQuery.isPending.value, scope: sourcingScope },
    { key: 'replies', value: mail?.replies, loading: overviewQuery.isPending.value, scope: teamScope },
    { key: 'meetings', value: mail?.meetings, loading: overviewQuery.isPending.value, scope: teamScope },
  ];
});
const teamReplyRate = computed(() => {
  const rate = costReport.value?.metrics.rates?.replyRate;
  if (rate?.status !== 'MEASURED' || !Number.isFinite(rate.value) || rate.denominator <= 0) return t('analytics.finding.noData');
  return new Intl.NumberFormat(locale.value, { style: 'percent', maximumFractionDigits: 1 }).format(rate.value);
});

const judgmentStats = computed(() => judgmentStatsQuery.data.value ?? null);
const judgmentRateLabel = computed(() => {
  const stats = judgmentStats.value;
  if (stats?.kind === 'review') return t('analytics.overview.judgmentChangedRate', { days: stats.days });
  return t(stats?.kind === 'accuracy' ? 'analytics.overview.judgmentAccuracyLabel' : 'analytics.overview.judgmentAcceptanceLabel');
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

// These two reports supply prose, not message identifiers. Preserve any new or amended warnings verbatim.
const reportNoteKeys = new Map([
  ['成本按已观察到的合格发送摊销。合格发送排除已知沙箱、测试及人工回信批次。labor 工时未计入（laborHours=null）。', 'cost'],
  ['退信、投诉和退订按同窗发送尝试去重。投诉分母为已交接且截至窗末无已归因 DSN 的发送。', 'delivery'],
  ['oneClickUnsubscribes 按 token 使用时间计数，含过期链接重新发起。退订回复和同意台账行数分别保留。缺关联或分母时，比率不可测。', 'unsubscribe'],
  ['会议数为工作空间级 MEETING_BOOKED；campaign/账户归因需 QGO.campaignId 链（后续卡片）', 'meetings'],
  ['replies 为原始 REPLY 事件数。缺少去重人工回复归因、合格发送与分层投递证据，RR1 与 RR3 均不可测。', 'replies'],
  ['只核对本系统台账内部勾稽；信箱服务商/供应商侧已发送数需要真实收发凭据后接入（E5-12 外部半边）', 'internal'],
  ['SKIPPED 草稿不计入 DRAFT_SENT_WITHOUT_LEDGER（跳过不是发送）', 'skipped'],
]);

function reportNote(note: string) {
  const key = reportNoteKeys.get(note);
  return key ? t(`analytics.notes.${key}`) : note;
}

// ── 8. 每日发信对账归一化 ──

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

  const reportedCount = typeof report.diffCount === 'number' && Number.isSafeInteger(report.diffCount)
    && report.diffCount >= 0 ? report.diffCount : null;
  const hasResult = report.matched === true || report.ok === true || reportedCount !== null ||
    Array.isArray(report.gaps) || Array.isArray(report.discrepancies);
  const differences = Math.max(reportedCount ?? 0, gaps.length);
  const matched = hasResult && report.matched !== false && report.ok !== false && differences === 0;
  const diffCount = matched ? 0 : differences || null;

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

// The shared dictionary includes internal field names and draft calculation notes.
// Localize published entries, keeping the supplied explanation for other metrics.
function catalogText(group: 'definitions' | 'units', key?: string) {
  if (!key || !/^[a-z0-9_]+$/.test(key)) return undefined;
  const path = `analytics.catalog.${group}.${key}`;
  return te(path) ? t(path) : undefined;
}

function catalogRow(item: MetricCatalogItem) {
  const description = catalogText('definitions', item.name);
  const unit = catalogText('units', item.unit) ?? item.unit;
  const status = item.status === 'ACTIVE' ? t('analytics.catalog.active')
    : item.status === 'DRAFT' ? t('analytics.catalog.draft') : item.status;
  return {
    metricId: item.metricId,
    version: item.version,
    name: description ? undefined : item.name,
    definition: description ?? item.definition,
    unit,
    status,
  };
}

const filteredCatalogItems = computed(() => {
  const list = (catalogQuery.data.value ?? []).map(catalogRow);
  const q = catalogKeyword.value.trim().toLowerCase();
  if (!q) return list;
  return list.filter(item => [item.metricId, item.name, item.unit, item.definition, item.status]
    .filter(Boolean).join(' ').toLowerCase().includes(q));
});

// ── 10. 页面交互动作 ──

const isRefreshingAll = ref(false);

async function refreshAll() {
  if (!isAdmin.value || isRefreshingAll.value) return;
  isRefreshingAll.value = true;
  todayUtc.value = dayjs.utc().format('YYYY-MM-DD');
  try {
    await queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all });
    const failed = costError.value || usageError.value || weeklySourcingQuery.isError.value ||
      queryClient.getQueryCache().findAll({ queryKey: queryKeys.analytics.all, type: 'active' })
        .some(query => query.state.status === 'error');
    if (failed) toast.error(t('analytics.common.refreshFailed'));
    else toast.success(t('analytics.common.refreshedToast'));
  } finally {
    isRefreshingAll.value = false;
  }
}

function clearDateFilter() {
  todayUtc.value = dayjs.utc().format('YYYY-MM-DD');
  dateFrom.value = '';
  dateTo.value = '';
}

function applyReconciliationDate() {
  if (!isAdmin.value || !reconciliationDate.value) return;
  if (activeReconciliationDate.value === reconciliationDate.value) void reconciliationQuery.refetch();
  else activeReconciliationDate.value = reconciliationDate.value;
}

function goToday() {
  void router.push(ROUTES.TODAY);
}
</script>

<template>
  <div class="w-full min-w-0 bg-surface" data-gs-view="analytics">
    <!-- ══ 非 Admin 只读兜底守卫（零受保护接口请求） ══ -->
    <section
      v-if="!isAdmin"
      class="mx-auto my-10 flex max-w-xl flex-col items-center rounded-lg border border-border-default bg-surface px-8 py-10 text-center shadow-warm-sm"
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

    <div v-else>
      <header class="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-1 sm:px-6 lg:px-8">
        <h1 class="flex items-center gap-2 text-base font-semibold tracking-tight text-ink-primary">
          <GainIcon name="analytics" :size="17" class="text-ink-secondary" />{{ t('analytics.pageTitle') }}
        </h1>
        <div class="flex flex-wrap items-center gap-2">
          <UiSelect v-model="windowTab" :options="windowOptions" :aria-label="t('analytics.controls.windowLabel')" class="w-36" />
          <UiButton variant="primary" size="sm" aria-haspopup="dialog" @click="reportsOpen = true">
            <Download :size="15" aria-hidden="true" />{{ t('analytics.editorial.exportCsv') }}
          </UiButton>
        </div>
      </header>
      <div class="mx-auto max-w-[1440px] space-y-6 px-4 py-6 sm:px-6 lg:px-8">
      <section data-gs-section="executive-tray">
        <h2 class="text-[26px] font-semibold tracking-tight text-ink-primary">{{ t('analytics.editorial.outcomes') }}</h2>
        <p class="mt-1 text-sm text-ink-secondary">{{ t('analytics.pageSubtitle') }}</p>
        <dl class="mt-5 grid grid-cols-2 border-y border-border-subtle py-3 md:grid-cols-4">
          <div v-for="item in outcomeMetrics" :key="item.key" :data-gs-kpi="item.key"
            class="min-w-0 border-border-subtle px-3 py-2 odd:border-r even:pl-4 md:border-r md:px-5 md:even:pl-5 md:first:pl-0 md:last:border-r-0">
            <dt class="text-[13px] leading-5 text-ink-secondary">{{ t(`analytics.editorial.${item.key}`) }}</dt>
            <dd v-if="item.loading" class="mt-2 h-8 w-20 rounded-sm bg-surface-subtle">
              <span class="sr-only">{{ t('analytics.common.loading') }}</span>
            </dd>
            <dd v-else class="mt-1 min-h-10">
              <strong v-if="item.value !== null && item.value !== undefined" class="gs-tabular text-[32px] leading-tight font-semibold tracking-tight text-ink-primary">
                {{ formatInt(item.value) }}
              </strong>
              <span v-else class="text-sm text-ink-secondary">{{ t('analytics.finding.noData') }}</span>
            </dd>
            <dd class="mt-1 text-xs text-ink-secondary">
              <UiBadge tone="neutral">{{ item.scope }}</UiBadge>
            </dd>
          </div>
        </dl>
        <div v-if="costError || usageError" class="mt-4 flex flex-wrap items-center gap-2 text-sm text-cinnabar-ink" role="alert">
          <AlertCircle :size="16" aria-hidden="true" />
          <span v-if="costError">{{ t('analytics.team.failed') }}</span>
          <span v-if="usageError">{{ t('analytics.team.usageFailed') }}</span>
          <UiButton variant="outline" size="xs" :loading="overviewQuery.isFetching.value" @click="overviewQuery.refetch()">
            {{ t('analytics.common.retry') }}
          </UiButton>
        </div>
        <p v-if="usageSummary && usageAlertMeta.tone !== 'success'" role="status" class="mt-4 text-sm">
          <UiBadge :tone="usageAlertMeta.tone" dot>{{ usageAlertMeta.label }}</UiBadge>
          {{ t('analytics.team.quotaHint') }}
        </p>
      </section>

      <WeeklySourcing
        :from="sourcingPeriod.from"
        :to="sourcingPeriod.to"
        :loading="weeklySourcingQuery.isPending.value"
        :error-message="weeklySourcingQuery.isError.value ? t('analytics.finding.failed') : null"
        :summary="weeklySourcingQuery.data.value"
        @retry="weeklySourcingQuery.refetch()"
      />

      <section class="space-y-3" data-gs-section="team-and-markets">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="text-lg font-semibold tracking-tight text-ink-primary">{{ t('analytics.editorial.teamAndMarkets') }}</h2>
          <span class="text-xs text-ink-secondary">{{ teamPeriod }}</span>
        </div>
        <div class="overflow-x-auto border-y border-border-subtle">
          <table class="gs-tabular w-full min-w-[480px] text-sm">
            <thead class="gs-table-head text-xs">
              <tr>
                <th scope="col" class="px-3 py-2.5 text-start font-medium">{{ t('analytics.editorial.scope') }}</th>
                <th scope="col" class="px-3 py-2.5 text-end font-medium">{{ t('analytics.team.sent') }}</th>
                <th scope="col" class="px-3 py-2.5 text-end font-medium">{{ t('analytics.team.replies') }}</th>
                <th scope="col" class="px-3 py-2.5 text-end font-medium">{{ t('analytics.editorial.replyRate') }}</th>
                <th scope="col" class="px-3 py-2.5 text-end font-medium">{{ t('analytics.team.meetings') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr class="border-t border-border-subtle">
                <th scope="row" class="px-3 py-3 text-start font-medium text-ink-primary">{{ t('analytics.editorial.workspace') }}</th>
                <td class="px-3 py-3 text-end text-ink-secondary">{{ formatInt(costReport?.metrics.sent) }}</td>
                <td class="px-3 py-3 text-end text-ink-secondary">{{ formatInt(costReport?.metrics.replies) }}</td>
                <td class="px-3 py-3 text-end text-ink-secondary">{{ teamReplyRate }}</td>
                <td class="px-3 py-3 text-end text-ink-secondary">{{ formatInt(costReport?.metrics.meetings) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <button type="button" class="inline-flex cursor-pointer items-center gap-2 py-2 text-sm font-medium text-brand-ink hover:underline focus-visible:outline-focus-ring"
          :aria-expanded="marketsOpen" aria-controls="analytics-target-markets" @click="marketsOpen = !marketsOpen">
          <ChevronRight :size="15" :class="{ 'rotate-90': marketsOpen }" aria-hidden="true" />{{ t('analytics.editorial.marketList') }}
        </button>
        <div v-if="marketsOpen" id="analytics-target-markets" class="space-y-2">
          <p class="text-xs text-ink-secondary">{{ t('analytics.editorial.marketScope') }}</p>
          <p v-if="profilesQuery.isPending.value" role="status" class="text-sm text-ink-secondary">{{ t('analytics.common.loading') }}</p>
          <div v-else-if="profilesQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm text-cinnabar-ink">
            {{ t('analytics.weekly.profileFailed') }}
            <UiButton variant="outline" size="xs" @click="profilesQuery.refetch()">{{ t('analytics.common.retry') }}</UiButton>
          </div>
          <p v-else-if="!marketRows.length" class="text-sm text-ink-secondary">{{ t('analytics.editorial.noMarkets') }}</p>
          <table v-else class="w-full table-fixed border-y border-border-subtle text-sm">
            <thead class="gs-table-head text-xs">
              <tr>
                <th scope="col" class="w-1/3 px-3 py-2.5 text-start font-medium">{{ t('analytics.editorial.market') }}</th>
                <th scope="col" class="px-3 py-2.5 text-start font-medium">{{ t('analytics.weekly.profile') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in marketRows" :key="row.key" class="border-t border-border-subtle">
                <th scope="row" class="px-3 py-2.5 text-start font-medium text-ink-primary">
                  <span class="flex items-center gap-2 wrap-anywhere">
                    <CountryFlagSvg v-if="row.iso" :iso="row.iso" decorative />{{ row.name }}
                  </span>
                </th>
                <td class="wrap-anywhere px-3 py-2.5 text-ink-secondary">{{ row.profiles.join(' · ') || t('analytics.common.dash') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <div class="divide-y divide-border-subtle border-t border-border-subtle pt-3">
        <button type="button" class="report-link" aria-haspopup="dialog" @click="explanationOpen = true">
          <span class="report-icon bg-surface-subtle text-ink-secondary"><FileText :size="17" aria-hidden="true" /></span>
          <span class="min-w-0 flex-1">
            <strong class="block font-medium">{{ t('analytics.team.explanation') }}</strong>
            <span class="mt-0.5 block text-xs leading-5 text-ink-secondary">{{ t('analytics.team.explanationHint') }}</span>
          </span>
          <ChevronRight :size="16" class="shrink-0 text-ink-muted" aria-hidden="true" />
        </button>
        <RouterLink :to="ROUTES.SOURCING" class="report-link">
          <span class="report-icon bg-tray-warm text-brand-ink"><Compass :size="17" aria-hidden="true" /></span>
          <span class="min-w-0 flex-1">
            <strong class="block font-medium">{{ t('analytics.team.continue') }}</strong>
            <span class="mt-0.5 block text-xs leading-5 text-ink-secondary">{{ t('analytics.team.continueHint') }}</span>
          </span>
          <ChevronRight :size="16" class="shrink-0 text-ink-muted" aria-hidden="true" />
        </RouterLink>
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3">
          <button type="button" class="inline-flex min-h-9 cursor-pointer items-center gap-2 text-sm font-medium text-ink-primary hover:text-brand-ink focus-visible:outline-focus-ring"
            :aria-expanded="advancedOpen" aria-controls="advanced-statistics" @click="advancedOpen = !advancedOpen">
            <ChevronDown :size="16" :class="{ 'rotate-180': advancedOpen }" aria-hidden="true" />
            {{ t('analytics.team.advanced') }}
          </button>
          <UiButton variant="ghost" size="sm" :loading="isRefreshingAll" @click="refreshAll">
            <RefreshCw :size="14" aria-hidden="true" />
            {{ isRefreshingAll ? t('analytics.controls.refreshing') : t('analytics.controls.refreshAll') }}
          </UiButton>
        </div>
      </div>

      <UiDialog v-model:open="reportsOpen" :title="t('analytics.editorial.exportCsv')"
        :description="t('analytics.editorial.exportHint')">
        <div class="space-y-3" data-gs-kpi="weekly-pulse">
          <div class="flex flex-wrap items-end gap-3">
            <label class="grid min-w-0 gap-1 text-xs text-ink-secondary">
              {{ t('analytics.weekly.profile') }}
              <UiSelect
                v-model="selectedProfile"
                :options="reportProfiles"
                :placeholder="t('analytics.weekly.chooseProfile')"
                :disabled="!reportProfiles.length || reportDownload.isPending.value"
                class="max-w-72"
              />
            </label>
            <label class="grid gap-1 text-xs text-ink-secondary">
              {{ t('analytics.weekly.week') }}
              <UiInput v-model="reportWeek" type="week" min="2000-W01" placeholder="2026-W42"
                :invalid="invalidWeek" :aria-describedby="invalidWeek ? 'report-week-error' : undefined"
                @input="checkWeekInput" class="h-8 w-44 text-xs"
                :disabled="!reportProfiles.length || reportDownload.isPending.value" />
            </label>
            <UiButton variant="outline" size="sm" data-gs-action="export-weekly-csv" :disabled="!canDownload"
              :loading="reportDownload.isPending.value && reportDownload.variables.value === 'weekly'"
              @click="reportDownload.mutate('weekly')">
              <Download :size="14" aria-hidden="true" />
              {{ t('analytics.weekly.exportWeekly') }}
            </UiButton>
            <UiButton variant="outline" size="sm" data-gs-action="export-battle-csv" :disabled="!canDownload"
              :loading="reportDownload.isPending.value && reportDownload.variables.value === 'battle-csv'"
              @click="reportDownload.mutate('battle-csv')">
              <Download :size="14" aria-hidden="true" />
              {{ t('analytics.controls.exportBattleCsv') }}
            </UiButton>
          </div>
          <label v-if="!invalidWeek && !normalizedWeek" class="flex items-center gap-2 text-xs text-ink-secondary">
            <input v-model="includeReviewable" type="checkbox" :disabled="!canDownload" />
            {{ t('analytics.weekly.includeReviewable') }}
          </label>
          <p v-if="invalidWeek" id="report-week-error" role="alert" class="text-xs text-cinnabar-ink">
            {{ t('analytics.weekly.invalidWeek') }}
          </p>
          <p v-else-if="reportDownload.isError.value" role="alert" class="text-xs text-cinnabar-ink">
            {{ reportErrorMessage(reportDownload.error.value) }}
          </p>
          <div v-if="profilesQuery.isError.value" class="flex items-center gap-2 text-xs text-cinnabar-ink">
            {{ t('analytics.weekly.profileFailed') }}
            <UiButton variant="outline" size="xs" @click="profilesQuery.refetch()">{{ t('analytics.common.retry') }}</UiButton>
          </div>
          <p v-else class="text-xs text-ink-secondary">
            {{ profilesQuery.isPending.value ? t('analytics.common.loading') :
              !reportProfiles.length ? t('analytics.weekly.noProfileHint') :
                invalidWeek ? '' : normalizedWeek ? t('analytics.weekly.selectedScope', { week: normalizedWeek }) : includeReviewable ? t('analytics.weekly.reviewScope') : t('analytics.weekly.scopeHint') }}
          </p>
        </div>
        <template #footer>
          <UiButton variant="outline" @click="reportsOpen = false">{{ t('common.close') }}</UiButton>
        </template>
      </UiDialog>

      <UiDialog v-model:open="explanationOpen" :title="t('analytics.team.helpTitle')"
        :description="t('analytics.team.helpPeriod', { days: windowDays })">
        <dl class="space-y-4">
          <div v-for="item in teamMetrics" :key="item.key">
            <dt class="font-semibold">{{ t(`analytics.team.${item.key}`) }}</dt>
            <dd class="mt-1 leading-relaxed text-ink-secondary">{{ t(`analytics.team.help.${item.key}`) }}</dd>
          </div>
          <div>
            <dt class="font-semibold">{{ t('analytics.finding.title') }}</dt>
            <dd class="mt-1 leading-relaxed text-ink-secondary">{{ t('analytics.team.help.finding') }}</dd>
          </div>
        </dl>
        <template #footer>
          <UiButton @click="explanationOpen = false">{{ t('common.close') }}</UiButton>
        </template>
      </UiDialog>

      <div id="advanced-statistics" v-if="advancedOpen" class="space-y-6">
      <section class="border-b border-border-subtle bg-surface pb-4" data-gs-section="advanced-overview">
        <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 class="text-base font-semibold text-ink-primary">{{ t('analytics.overview.sectionTitle') }}</h2>
            <p class="mt-1 text-xs leading-5 text-ink-secondary">{{ t('analytics.overview.sectionHint', { days: windowDays }) }}</p>
          </div>
          <UiButton variant="secondary" size="sm" @click="snapshotDialogOpen = true">
            <Camera :size="14" aria-hidden="true" />
            {{ t('analytics.controls.freezeSnapshot', { days: windowDays }) }}
          </UiButton>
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
                  {{ formatInt(usageSummary?.saas.outreachSentInWindow ?? (windowDays === 30 ? usageSummary?.saas.outreachSent30d : null)) }}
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
                          used: formatInt(usageSummary.sellerDocuments?.total),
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

          <!-- KPI 4: 买家复核结果（judgmentStats 独立查询） -->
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
                  {{ formatRatePercent(judgmentStats?.rate) }}
                </span>
                <span class="text-xs text-ink-muted">
                  {{ judgmentRateLabel }}
                </span>
              </div>
              <div class="mt-2.5 flex flex-wrap gap-x-2.5 gap-y-1 text-xs text-ink-secondary gs-tabular">
                <template v-if="judgmentStats?.kind === 'review'">
                  <span>{{ t('analytics.overview.judgmentResolved', { count: formatInt(judgmentStats.resolved) }) }}</span>
                  <span>{{ t('analytics.overview.judgmentChanged', { count: formatInt(judgmentStats.overturned) }) }}</span>
                </template>
                <template v-else>
                  <span>{{ t('analytics.overview.judgmentAccepted', { count: formatInt(judgmentStats?.accepted) }) }}</span>
                  <span>{{ t('analytics.overview.judgmentRejected', { count: formatInt(judgmentStats?.rejected) }) }}</span>
                </template>
                <span>{{ t('analytics.overview.judgmentPending', { count: formatInt(judgmentStats?.pending) }) }}</span>
              </div>
            </div>
          </article>

        </div>
      </section>

      <!-- ══ 第二层：惰性 ECharts 6 双图表区 ══ -->
      <section class="grid grid-cols-1 gap-5 xl:grid-cols-2" data-gs-section="charts">
        <div class="col-span-full space-y-2">
          <div class="flex flex-wrap items-center gap-3">
            <h2 class="text-sm font-semibold text-ink-primary">{{ t('analytics.controls.granularityLabel') }}</h2>
            <UiTabs v-model="granularityTab" :items="granularityOptions" />
            <label class="flex items-center gap-1.5 text-xs text-ink-secondary">
              <span>{{ t('analytics.controls.dateFromLabel') }}</span>
              <UiInput v-model="dateFrom" type="date" class="h-8 w-36 px-2.5 text-xs"
                :invalid="!!rangeError" :aria-describedby="rangeError ? 'chart-range-error' : undefined" />
            </label>
            <label class="flex items-center gap-1.5 text-xs text-ink-secondary">
              <span>{{ t('analytics.controls.dateToLabel') }}</span>
              <UiInput v-model="dateTo" type="date" class="h-8 w-36 px-2.5 text-xs"
                :invalid="!!rangeError" :aria-describedby="rangeError ? 'chart-range-error' : undefined" />
            </label>
            <UiButton v-if="hasDateFilter" variant="ghost" size="xs" @click="clearDateFilter">
              {{ t('analytics.controls.clearDates') }}
            </UiButton>
          </div>
          <p v-if="rangeError" id="chart-range-error" role="alert" class="text-xs text-cinnabar-ink">{{ rangeError }}</p>
          <p v-else class="text-xs text-ink-secondary" role="status">
            {{ t('analytics.controls.activeRangeTag', chartDates) }}
            <span v-if="granularity === 'weekly'">{{ t('analytics.controls.weeklyScope') }}</span>
          </p>
          <p v-if="!rangeError && (sourceQuery.data.value?.hasMore || (trendsOpen && vricQuery.data.value?.hasMore))"
            role="status" class="text-xs text-brass-ink">{{ t('analytics.controls.truncated') }}</p>
        </div>
        <template v-if="!rangeError">
          <UiButton v-if="!trendsOpen" variant="outline" @click="trendsOpen = true">
            {{ t('analytics.charts.vricTitle') }} · {{ t('common.loadPanel') }}
          </UiButton>
          <AnalyticsTrendChart v-else
            mode="vric"
            :title="t('analytics.charts.vricTitle')"
            :subtitle="trendSubtitle"
            :loading="vricQuery.isPending.value"
            :error-message="vricQuery.isError.value ? formatErrorMessage(vricQuery.error.value) : null"
            :vric-buckets="trendItems"
            :badge-text="
              trendPeriods > 0
                ? t('analytics.charts.vricBucketsCount', { count: trendPeriods })
                : ''
            "
            @retry="vricQuery.refetch()"
          />

          <AnalyticsTrendChart
            mode="source-yield"
            :title="t('analytics.charts.sourceYieldTitle')"
            :subtitle="t('analytics.charts.sourceYieldSubtitle')"
            :loading="sourceQuery.isPending.value"
            :error-message="sourceQuery.isError.value ? formatErrorMessage(sourceQuery.error.value) : null"
            :source-yield-buckets="sourceItems"
            :badge-text="
              sourceItems.length > 0
                ? t('analytics.charts.sourceYieldCount', { count: sourceItems.length })
                : ''
            "
            @retry="sourceQuery.refetch()"
          />
        </template>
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
            v-if="costReport?.limitations?.length"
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
                <span>{{ reportNote(note) }}</span>
              </li>
            </ul>
          </div>
        </div>
      </section>

      <!-- ══ 第四层：报表下载 + 每日发信对账 ══ -->
      <section class="grid grid-cols-1 gap-5 xl:grid-cols-12" data-gs-section="weekly-and-reconciliation">
        <article class="min-w-0 space-y-3 border-t border-border-subtle py-5 xl:col-span-6" data-gs-panel="weekly-report">
          <h2 class="font-display text-sm font-semibold text-ink-primary">{{ t('analytics.weekly.receiptTitle') }}</h2>
          <div v-if="lastDownload" class="space-y-2 text-sm text-ink-primary">
            <p>{{ lastDownload.profile }} · {{ lastDownload.kind === 'weekly' ? t('analytics.weekly.weeklyName') : lastDownload.includeReviewable ? t('analytics.weekly.reviewName') : t('analytics.weekly.battleName') }}</p>
            <p class="text-xs text-ink-secondary">
              {{ lastDownload.period === 'all' ? t('analytics.weekly.allWeeks') : lastDownload.period || t('analytics.weekly.currentWeek') }}
              · {{ t('analytics.weekly.rowCount', { count: formatInt(lastDownload.rows) }) }}
            </p>
          </div>
          <p v-else class="text-xs text-ink-secondary">{{ t('analytics.weekly.receiptHint') }}</p>
          <p class="text-xs text-ink-muted">{{ t('analytics.weekly.scopeDesc') }}</p>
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
                  type="date" required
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
                      : reconciliationView.diffCount === null
                        ? t('analytics.reconciliation.statusUnconfirmed')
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
                  <strong :class="!reconciliationView.matched ? 'font-semibold text-cinnabar-ink' : 'font-semibold text-pine-ink'">
                    {{ formatInt(reconciliationView.diffCount) }}
                  </strong>
                </span>
              </div>
            </div>

            <!-- 零缺口确认卡 -->
            <div
              v-if="reconciliationView.matched && reconciliationView.gaps.length === 0"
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

            <p v-else-if="!reconciliationView.gaps.length" role="alert" class="text-sm text-cinnabar-ink">
              {{ t('analytics.reconciliation.missingDetails') }}
            </p>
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
              <span>{{ reconciliationView.limitations.map(reportNote).join(' ') }}</span>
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
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colName') }}</th>
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colUnit') }}</th>
                    <th class="px-3.5 py-2.5 font-medium">{{ t('analytics.catalog.colStatus') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="metric in filteredCatalogItems"
                    :key="metric.metricId + '-' + metric.version"
                    class="gs-table-row"
                  >
                    <td class="px-3.5 py-2.5 align-top">
                      <p class="font-medium text-ink-primary">
                        {{ metric.name || metric.definition || t('analytics.common.dash') }}
                      </p>
                      <p v-if="metric.name && metric.definition" class="mt-0.5 text-[11px] leading-relaxed text-ink-muted">
                        {{ metric.definition }}
                      </p>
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
      </div>
    </div>

    <!-- ══ 冻结指标快照确认弹窗（UiDialog） ══ -->
    <UiDialog
      v-if="isAdmin"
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
          @click="snapshotMutation.mutate(windowDays)"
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

<style scoped>
.report-link {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 12px;
  padding-block: 13px;
  color: var(--gs-ink-primary);
  text-align: left;
  font-size: 14px;
  cursor: pointer;
}
.report-link:hover { background: var(--gs-bg-surface-hover); }
.report-link:focus-visible { outline: 2px solid var(--gs-focus-ring); outline-offset: 2px; }
.report-icon {
  display: grid;
  flex: none;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: var(--gs-radius-md);
}
</style>
