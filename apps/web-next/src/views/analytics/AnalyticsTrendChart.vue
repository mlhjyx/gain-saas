<script setup lang="ts">
import type { ECharts, EChartsCoreOption } from 'echarts/core';
import { AlertCircle, RefreshCw } from '@lucide/vue';
import { useDebounceFn, useIntersectionObserver, useMediaQuery } from '@vueuse/core';
import dayjs from 'dayjs';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SourceYieldBucket, VricBucket } from '@/api/domains/analytics';
import { ChannelBrandIcon, type ChannelName, EmptySourcingCompass } from '@/assets/brand';
import { UiBadge, UiButton } from '@/components/ui';
import { useUiPrefsStore } from '@/stores/uiPrefs';

type ChartMode = 'vric' | 'source-yield';

const props = withDefaults(
  defineProps<{
    mode: ChartMode;
    title: string;
    subtitle: string;
    loading?: boolean;
    errorMessage?: string | null;
    vricBuckets?: VricBucket[];
    sourceYieldBuckets?: SourceYieldBucket[];
    badgeText?: string;
    weekly?: boolean;
  }>(),
  {
    loading: false,
    errorMessage: null,
    vricBuckets: () => [],
    sourceYieldBuckets: () => [],
    badgeText: '',
  },
);

const emit = defineEmits<{
  retry: [];
}>();

const { t, locale } = useI18n();
const uiPrefs = useUiPrefsStore();
const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)');

const chartHostRef = ref<HTMLDivElement | null>(null);
// The data and accessible table are independent of the graphics engine.
// Load it as the chart approaches the viewport, then keep the chart mounted.
const chartRequested = ref(typeof IntersectionObserver === 'undefined');
const { stop: stopObservingChart } = useIntersectionObserver(chartHostRef, entries => {
  if (!entries.some(entry => entry.isIntersecting && entry.target === chartHostRef.value)) return;
  chartRequested.value = true;
  stopObservingChart();
}, { rootMargin: '180px 0px' });
const engineLoading = ref(false);
const engineFailed = ref(false);

let chartInstance: ECharts | null = null;
let resizeObserver: ResizeObserver | null = null;
let disposed = false;

function toNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const numberFormatter = computed(() => new Intl.NumberFormat(locale.value === 'en-US' ? 'en-US' : 'zh-CN'));
function formatNumber(value: number): string {
  return numberFormatter.value.format(value);
}

function formatPercent(value: number): string {
  const normalized = value <= 1 && value >= 0 ? value * 100 : value;
  return `${normalized.toFixed(1)}%`;
}

function formatBucketLabel(raw: string): string {
  const parsed = dayjs(raw);
  if (!parsed.isValid()) return raw;
  return parsed.format('MM-DD');
}

function resolveChannelLabel(bucket: SourceYieldBucket): string {
  const candidate =
    bucket.label?.trim() ||
    bucket.providerKey?.trim() ||
    bucket.sourceKey?.trim() ||
    bucket.sourceClass?.trim();
  const label = candidate || t('analytics.charts.sourceUnknownLabel');
  if (props.weekly && bucket.bucket) return formatBucketLabel(bucket.bucket);
  return bucket.bucket ? `${label} · ${bucket.bucket}` : label;
}

function sourceMetrics(bucket?: SourceYieldBucket) {
  const discovered = bucket ? toNullableNumber(bucket.discoveredCount) : null;
  const qualified = bucket ? toNullableNumber(bucket.qualifiedCount) : null;
  const yieldRate = bucket ? toNullableNumber(bucket.yieldRate) : null;

  const computedRate =
    yieldRate !== null
      ? yieldRate
      : discovered !== null && discovered > 0 && qualified !== null
        ? qualified / discovered
        : null;

  return { discovered, qualified, computedRate };
}

function channelIcon(bucket: SourceYieldBucket): ChannelName | undefined {
  const key = (bucket.providerKey || bucket.sourceKey || bucket.label)?.trim().toLowerCase();
  switch (key) {
    case 'email': case 'phone': case 'whatsapp': case 'linkedin':
    case 'instagram': case 'facebook': case 'tiktok': case 'x': return key;
    default: return undefined;
  }
}

const channelRows = computed(() => props.sourceYieldBuckets.map((bucket) => {
  const { discovered, qualified, computedRate } = sourceMetrics(bucket);
  const dash = t('analytics.common.dash');
  return {
    label: resolveChannelLabel(bucket),
    icon: channelIcon(bucket),
    discovered: discovered === null ? dash : formatNumber(discovered),
    qualified: qualified === null ? dash : formatNumber(qualified),
    rate: computedRate === null ? dash : formatPercent(computedRate),
  };
}));

// ── VRIC 缺测语义与空态判定（严禁将 null 补零） ──

const trend = computed(() => {
  const rows = props.vricBuckets;
  const dates = [...new Set(rows.map(row => row.bucketStart))];
  const reach = rows.some(row => 'strict' in row || 'plus' in row);
  if (!reach) {
    const fields = ['discovered', 'verified', 'reachable', 'inquired', 'converted'] as const;
    return {
      dates: rows.map(row => row.bucketStart),
      lines: fields.map(field => ({
        name: t(`analytics.charts.vricSeries.${field}`),
        data: rows.map(row => toNullableNumber(row[`${field}Count`])),
      })),
    };
  }

  // Multiple groups can share a date. Never connect two different populations.
  const groups = new Map<string, Map<string, VricBucket>>();
  for (const row of rows) {
    const key = row.stratumKey ?? '';
    const group = groups.get(key) ?? new Map<string, VricBucket>();
    group.set(row.bucketStart, row);
    groups.set(key, group);
  }
  const lines = [...groups.entries()].flatMap(([key, group], index) => {
    // Channel breakdowns contain only the expanded series.
    let channel: unknown;
    try {
      channel = key ? JSON.parse(key)?.channel : undefined;
    } catch {
      // Older sources may return an opaque group key.
    }
    if (channel === 'email_only' || channel === 'phone_only' || channel === 'both') {
      return [{
        name: t(`analytics.charts.vricSeries.${channel}`),
        data: dates.map(date => toNullableNumber(group.get(date)?.plus)),
      }];
    }
    const suffix = groups.size > 1 && !key.startsWith('{') ? t('analytics.charts.groupSuffix', { number: index + 1 }) : '';
    return (['strict', 'plus'] as const).map(side => ({
      name: t(`analytics.charts.vricSeries.${side}`) + suffix,
      data: dates.map(date => toNullableNumber(group.get(date)?.[side])),
    }));
  });
  return { dates, lines };
});

const vricSeriesStats = computed(() => ({
  hasBuckets: trend.value.dates.length > 0,
  hasAnyValue: trend.value.lines.some(line => line.data.some(value => value !== null)),
  hasNullGap: trend.value.lines.some(line => line.data.includes(null)),
}));

const sourceYieldStats = computed(() => {
  if (props.mode !== 'source-yield') return { hasBuckets: false, hasAnyValue: false };
  const rows = props.sourceYieldBuckets;
  if (rows.length === 0) return { hasBuckets: false, hasAnyValue: false };

  const hasAnyValue = rows.some(
    (row) =>
      toNullableNumber(row.discoveredCount) !== null ||
      toNullableNumber(row.qualifiedCount) !== null,
  );
  return { hasBuckets: true, hasAnyValue };
});

const isEmptyState = computed(() => {
  if (props.loading || props.errorMessage) return false;
  if (props.mode === 'vric') {
    return !vricSeriesStats.value.hasBuckets || !vricSeriesStats.value.hasAnyValue;
  }
  return !sourceYieldStats.value.hasBuckets || !sourceYieldStats.value.hasAnyValue;
});

const isAllNullVric = computed(
  () =>
    props.mode === 'vric' &&
    vricSeriesStats.value.hasBuckets &&
    !vricSeriesStats.value.hasAnyValue,
);

const shouldMountCanvas = computed(
  () => !props.loading && !props.errorMessage && !isEmptyState.value && !engineFailed.value,
);

// ── 安全 DOM Tooltip 构造（纯文本节点，零硬编码色值） ──

function buildSourceYieldTooltipEl(index: number): HTMLElement {
  const bucket = props.sourceYieldBuckets[index];
  const root = document.createElement('div');
  root.style.minWidth = '184px';
  root.style.fontFamily = 'var(--gs-font-sans)';
  root.style.fontSize = '12px';
  root.style.lineHeight = '1.5';
  root.style.color = 'var(--gs-ink-primary)';

  const heading = document.createElement('div');
  heading.style.fontWeight = '600';
  heading.style.marginBottom = '6px';
  heading.style.paddingBottom = '4px';
  heading.style.borderBottom = '1px solid var(--gs-border-subtle)';
  heading.textContent = bucket ? resolveChannelLabel(bucket) : t('analytics.common.dash');
  root.appendChild(heading);

  const { discovered, qualified, computedRate } = sourceMetrics(bucket);

  const rows: Array<{ label: string; value: string; dotVar?: string }> = [
    {
      label: t('analytics.charts.sourceYieldSeries.discovered'),
      value: discovered === null ? t('analytics.common.dash') : formatNumber(discovered),
      dotVar: 'var(--gs-brand-glow)',
    },
    {
      label: t('analytics.charts.sourceYieldSeries.qualified'),
      value: qualified === null ? t('analytics.common.dash') : formatNumber(qualified),
      dotVar: 'var(--gs-pine-accent)',
    },
    {
      label: t('analytics.charts.sourceYieldSeries.yieldRate'),
      value: computedRate === null ? t('analytics.common.dash') : formatPercent(computedRate),
    },
  ];

  for (const item of rows) {
    const line = document.createElement('div');
    line.style.display = 'flex';
    line.style.alignItems = 'center';
    line.style.justifyContent = 'space-between';
    line.style.gap = '12px';
    line.style.marginTop = '3px';

    const left = document.createElement('span');
    left.style.display = 'inline-flex';
    left.style.alignItems = 'center';
    left.style.gap = '6px';
    left.style.color = 'var(--gs-ink-secondary)';

    if (item.dotVar) {
      const dot = document.createElement('span');
      dot.style.width = '7px';
      dot.style.height = '7px';
      dot.style.borderRadius = '9999px';
      dot.style.backgroundColor = item.dotVar;
      dot.style.display = 'inline-block';
      left.appendChild(dot);
    }

    const labelText = document.createElement('span');
    labelText.textContent = item.label;
    left.appendChild(labelText);

    const val = document.createElement('span');
    val.style.fontFamily = 'var(--gs-font-mono)';
    val.style.fontWeight = '600';
    val.style.color = 'var(--gs-ink-primary)';
    val.textContent = item.value;

    line.appendChild(left);
    line.appendChild(val);
    root.appendChild(line);
  }

  return root;
}

// ── 图表专用日光橙与暖灰网格，深色模式跟随主题令牌 ──

function buildChartOption(): EChartsCoreOption {
  const tokens = getComputedStyle(document.documentElement);
  const readCssToken = (name: string, fallback = 'currentColor') => tokens.getPropertyValue(name).trim() || fallback;
  const motion = { animation: !reduceMotion.value, animationDuration: 180, animationDurationUpdate: 140 };
  const inkPrimary = readCssToken('--gs-ink-primary');
  const inkSecondary = readCssToken('--gs-ink-secondary');
  const inkMuted = readCssToken('--gs-ink-muted');
  const borderSubtle = readCssToken('--gs-chart-grid');
  const borderDefault = readCssToken('--gs-border-default');
  const bgElevated = readCssToken('--gs-bg-elevated');
  const fontSans = readCssToken('--gs-font-sans', 'sans-serif');

  const colorMaritime = readCssToken('--gs-maritime-accent');
  const colorBrandVivid = readCssToken('--gs-chart-bar-primary');
  const colorBrandGlow = readCssToken('--gs-brand-glow');
  const colorBrandInk = readCssToken('--gs-brand-ink');
  const colorBrass = readCssToken('--gs-brass-metal');
  const colorPine = readCssToken('--gs-pine-accent');

  const dash = t('analytics.common.dash');

  if (props.mode === 'vric') {
    const categories = trend.value.dates.map(formatBucketLabel);
    const pointSize = categories.length > 24 ? 4 : 7;

    return {
      ...motion,
      color: [colorBrandVivid, colorMaritime, colorBrass, colorBrandInk, colorPine],
      grid: {
        top: 18,
        right: 18,
        bottom: 54,
        left: 14,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: bgElevated,
        borderColor: colorBrandVivid,
        borderWidth: 1,
        textStyle: {
          color: inkPrimary,
          fontFamily: fontSans,
          fontSize: 12,
        },
        axisPointer: {
          type: 'line',
          lineStyle: {
            color: borderDefault,
            type: 'dashed',
          },
        },
        valueFormatter: (value: unknown) => {
          const numeric = toNullableNumber(value);
          return numeric === null ? dash : formatNumber(numeric);
        },
      },
      legend: {
        type: 'scroll',
        bottom: 0,
        left: 'center',
        itemWidth: 12,
        itemHeight: 8,
        itemGap: 14,
        pageIconColor: inkSecondary,
        pageIconInactiveColor: borderDefault,
        pageTextStyle: { color: inkMuted, fontSize: 12, fontFamily: fontSans },
        textStyle: { color: inkSecondary, fontSize: 12, fontFamily: fontSans },
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: categories,
        axisLine: { lineStyle: { color: borderDefault } },
        axisTick: { show: false },
        axisLabel: {
          color: inkMuted,
          fontSize: 11,
          fontFamily: fontSans,
          hideOverlap: true,
          margin: 10,
        },
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: borderSubtle, type: 'solid' } },
        axisLabel: { color: inkMuted, fontSize: 12, fontFamily: fontSans },
      },
      series: trend.value.lines.map(line => ({
        ...line,
        type: 'line',
        smooth: false,
        symbol: 'emptyCircle',
        connectNulls: false,
        showSymbol: true,
        showAllSymbol: true,
        symbolSize: pointSize,
        lineStyle: { width: 2 },
      })),
    };
  }

  // mode === 'source-yield'
  const channels = props.sourceYieldBuckets.map((b) => resolveChannelLabel(b));

  return {
    ...motion,
    color: [props.weekly ? colorBrandVivid : colorBrandGlow, colorPine],
    grid: {
      top: 18,
      right: 18,
      bottom: 54,
      left: 14,
      containLabel: true,
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: bgElevated,
      borderColor: colorBrandVivid,
      borderWidth: 1,
      axisPointer: {
        type: 'shadow',
        shadowStyle: { opacity: 0.08 },
      },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0] as { dataIndex?: number } | undefined;
        const idx = typeof first?.dataIndex === 'number' ? first.dataIndex : 0;
        return buildSourceYieldTooltipEl(idx);
      },
    },
    legend: {
      type: 'scroll',
      bottom: 0,
      left: 'center',
      itemWidth: 12,
      itemHeight: 8,
      itemGap: 16,
      pageIconColor: inkSecondary,
      pageIconInactiveColor: borderDefault,
      pageTextStyle: { color: inkMuted, fontSize: 12, fontFamily: fontSans },
      textStyle: { color: inkSecondary, fontSize: 12, fontFamily: fontSans },
    },
    xAxis: {
      type: 'category',
      data: channels,
      axisLine: { lineStyle: { color: borderDefault } },
      axisTick: { show: false },
      axisLabel: {
        color: inkMuted,
        fontSize: 11,
        fontFamily: fontSans,
        hideOverlap: true,
        width: 96,
        overflow: 'truncate',
        margin: 10,
      },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: borderSubtle, type: 'solid' } },
      axisLabel: { color: inkMuted, fontSize: 12, fontFamily: fontSans },
    },
    series: [
      {
        name: t('analytics.charts.sourceYieldSeries.discovered'),
        type: 'bar',
        barMaxWidth: 26,
        barGap: '22%',
        itemStyle: { borderRadius: [5, 5, 0, 0] },
        data: props.sourceYieldBuckets.map((b) => toNullableNumber(b.discoveredCount)),
      },
      {
        name: t('analytics.charts.sourceYieldSeries.qualified'),
        type: 'bar',
        barMaxWidth: 26,
        itemStyle: { borderRadius: [5, 5, 0, 0] },
        data: props.sourceYieldBuckets.map((b) => toNullableNumber(b.qualifiedCount)),
      },
    ],
  };
}

// Collapse a sidebar transition into one redraw. The maximum wait keeps a
// continuous window drag responsive without re-running layout on every frame.
const resizeChart = useDebounceFn((width: number, height: number) => {
  if (disposed || !chartInstance || width <= 0 || height <= 0) return;
  if (chartInstance.getWidth() === width && chartInstance.getHeight() === height) return;
  chartInstance.resize({ width, height, silent: true });
}, 48, { maxWait: 180 });

function disposeChart() {
  resizeChart.cancel();
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (chartInstance) {
    chartInstance.dispose();
    chartInstance = null;
  }
}

async function syncChart() {
  if (disposed) return;

  if (!shouldMountCanvas.value) {
    disposeChart();
    return;
  }

  if (!chartRequested.value || !chartHostRef.value || engineLoading.value) return;

  try {
    if (!chartInstance) {
      engineLoading.value = true;
      engineFailed.value = false;
      const echarts = await import('./chart-engine');
      if (disposed || !chartHostRef.value || !shouldMountCanvas.value) return;

      chartInstance = echarts.init(chartHostRef.value, undefined, { renderer: 'canvas' });
      resizeObserver = new ResizeObserver(([entry]) => {
        if (!entry || entry.target !== chartHostRef.value) return;
        const { width, height } = entry.contentRect;
        void resizeChart(Math.round(width), Math.round(height));
      });
      resizeObserver.observe(chartHostRef.value);
    }

    chartInstance.setOption(buildChartOption(), { notMerge: true });
  } catch {
    disposeChart();
    engineFailed.value = true;
  } finally {
    engineLoading.value = false;
  }
}

function retryEngine() {
  engineFailed.value = false;
}

onMounted(() => {
  void syncChart();
});

watch(
  [
    shouldMountCanvas,
    chartRequested,
    () => props.mode,
    () => props.vricBuckets,
    () => props.sourceYieldBuckets,
    () => uiPrefs.theme,
    () => locale.value,
    reduceMotion,
  ],
  () => {
    void syncChart();
  },
  { flush: 'post' },
);

onUnmounted(() => {
  disposed = true;
  disposeChart();
});
</script>

<template>
  <section
    class="flex min-w-0 flex-col bg-surface py-2"
    :data-gs-chart="mode"
  >
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="font-display text-sm font-semibold tracking-[-0.015em] text-ink-primary">
            {{ title }}
          </h3>
          <UiBadge v-if="badgeText" tone="neutral">
            {{ badgeText }}
          </UiBadge>
        </div>
        <p class="mt-1 text-xs leading-relaxed text-ink-secondary">
          {{ subtitle }}
        </p>
      </div>
    </header>

    <!-- 缺测断线声明条（仅当 VRIC 存在缺测分桶且仍有有效数据时展示） -->
    <div
      v-if="mode === 'vric' && shouldMountCanvas && vricSeriesStats.hasNullGap"
      class="mt-2 flex items-center gap-2 text-xs text-ink-muted"
      data-gs-chart-notice="vric-null-gap"
    >
      <span>{{ t('analytics.charts.vricNullGapNotice') }}</span>
    </div>

    <!-- 主体区：加载态 / 接口异常态 / 引擎异常态 / 空态 / ECharts 6 画布 -->
    <div class="relative mt-4 min-h-72 flex-1">
      <!-- 1. 数据加载骨架 -->
      <div
        v-if="loading"
        class="flex h-72 flex-col justify-between rounded-sm border border-border-subtle bg-shell/60 p-4"
        aria-busy="true"
      >
        <div class="flex items-center gap-2 text-xs text-ink-muted">
          <span class="size-3.5 animate-spin rounded-full border-2 border-brand-vivid border-t-transparent" />
          <span>{{ t('analytics.common.loading') }}</span>
        </div>
        <div class="grid flex-1 grid-cols-6 items-end gap-3 pt-6">
          <div class="h-24 animate-pulse rounded-xs bg-surface-subtle" />
          <div class="h-36 animate-pulse rounded-xs bg-surface-subtle" />
          <div class="h-28 animate-pulse rounded-xs bg-surface-subtle" />
          <div class="h-44 animate-pulse rounded-xs bg-surface-subtle" />
          <div class="h-32 animate-pulse rounded-xs bg-surface-subtle" />
          <div class="h-40 animate-pulse rounded-xs bg-surface-subtle" />
        </div>
      </div>

      <!-- 2. 单桶接口降级隔离卡片 -->
      <div
        v-else-if="errorMessage"
        class="flex h-72 flex-col items-center justify-center rounded-sm border border-cinnabar-border bg-cinnabar-bg/50 px-5 text-center"
        data-gs-state="bucket-error"
      >
        <AlertCircle :size="24" class="text-cinnabar-accent" aria-hidden="true" />
        <p class="mt-2.5 text-sm font-semibold text-cinnabar-ink">
          {{ t('analytics.common.bucketFailedTitle') }}
        </p>
        <p class="mt-1 max-w-md text-xs text-ink-secondary">
          {{ errorMessage || t('analytics.common.bucketFailedDesc') }}
        </p>
        <UiButton variant="outline" size="xs" class="mt-3.5" @click="emit('retry')">
          <RefreshCw :size="13" aria-hidden="true" />
          {{ t('analytics.common.retry') }}
        </UiButton>
      </div>

      <!-- 3. 图表引擎懒加载异常兜底 -->
      <div
        v-else-if="engineFailed"
        class="flex h-72 flex-col items-center justify-center rounded-sm border border-border-default bg-shell px-5 text-center"
        data-gs-state="engine-error"
      >
        <AlertCircle :size="24" class="text-brass-accent" aria-hidden="true" />
        <p class="mt-2.5 text-sm font-semibold text-ink-primary">
          {{ t('analytics.charts.engineErrorTitle') }}
        </p>
        <p class="mt-1 max-w-md text-xs text-ink-secondary">
          {{ t('analytics.charts.engineErrorDesc') }}
        </p>
        <UiButton variant="outline" size="xs" class="mt-3.5" @click="retryEngine">
          <RefreshCw :size="13" aria-hidden="true" />
          {{ t('analytics.common.retry') }}
        </UiButton>
      </div>

      <!-- 4. 清晰空态 / 全缺测说明 -->
      <div
        v-else-if="isEmptyState"
        class="flex h-72 flex-col items-center justify-center rounded-sm border border-border-subtle bg-shell/65 px-5 text-center"
        data-gs-state="empty"
      >
        <EmptySourcingCompass :width="148" :height="96" />
        <p class="mt-2 text-sm font-semibold text-ink-primary">
          {{
            mode === 'vric'
              ? isAllNullVric
                ? t('analytics.charts.vricAllNullTitle')
                : t('analytics.charts.vricEmptyTitle')
              : t('analytics.charts.sourceYieldEmptyTitle')
          }}
        </p>
        <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
          {{
            mode === 'vric'
              ? isAllNullVric
                ? t('analytics.charts.vricAllNullDesc')
                : t('analytics.charts.vricEmptyDesc')
              : t('analytics.charts.sourceYieldEmptyDesc')
          }}
        </p>
      </div>

      <!-- 5. ECharts 6 画布 -->
      <div v-else class="relative h-72 w-full">
        <div
          v-if="engineLoading"
          class="absolute inset-0 z-10 flex items-center justify-center rounded-sm bg-surface/80 text-xs text-ink-muted"
        >
          <span class="mr-2 size-3.5 animate-spin rounded-full border-2 border-brand-vivid border-t-transparent" />
          {{ t('analytics.charts.loadingEngine') }}
        </div>
        <div
          ref="chartHostRef"
          class="gs-chart-canvas h-72 w-full"
          role="img"
          :aria-label="title"
        />
      </div>
    </div>
    <div v-if="mode === 'source-yield' && !loading && !errorMessage && channelRows.length"
      class="mt-5 max-h-72 overflow-auto border-y border-border-subtle" :class="{ 'sr-only': weekly && !engineFailed }">
      <table class="gs-tabular w-full min-w-[420px] border-collapse text-right text-xs" :aria-label="title">
        <thead class="sticky top-0 bg-surface text-ink-muted">
          <tr>
            <th scope="col" class="py-3 text-left font-medium">{{ t(weekly ? 'analytics.finding.weekOf' : 'analytics.charts.channel') }}</th>
            <th scope="col" class="px-2 font-medium">{{ t('analytics.charts.sourceYieldSeries.discovered') }}</th>
            <th scope="col" class="px-2 font-medium">{{ t('analytics.charts.sourceYieldSeries.qualified') }}</th>
            <th scope="col" class="font-medium">{{ t('analytics.charts.sourceYieldSeries.yieldRate') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, index) in channelRows" :key="index" class="gs-table-row border-t border-border-subtle">
            <th scope="row" class="py-3 text-left font-medium text-ink-primary">
              <span class="inline-flex items-center gap-2">
                <ChannelBrandIcon v-if="row.icon && !weekly" :name="row.icon" :size="16" /> {{ row.label }}
              </span>
            </th>
            <td class="px-2">{{ row.discovered }}</td>
            <td class="px-2">{{ row.qualified }}</td>
            <td>{{ row.rate }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.gs-chart-canvas {
  contain: layout style;
}
</style>
