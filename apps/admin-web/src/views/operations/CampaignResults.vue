<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { operationsError, useOperationsApi } from '../../api/operations';

interface ApprovalCounts {
  approved: number;
  declined: number;
  expired: number;
  pending: number;
  approvalRate: number | null;
}

interface CampaignMetricsResult {
  window: { from: string; to: string };
  workspaceId: string | null;
  approvals: ApprovalCounts & { rateDenominator: number };
  weekly: (ApprovalCounts & { weekStart: string })[];
  modification: {
    approvedPlans: number;
    meanDistance: number | null;
    zeroDistanceCount: number;
    perCampaign: { campaignId: string; distance: number }[];
  };
  replans: {
    distribution: { rounds0: number; rounds1: number; rounds2: number; rounds3plus: number };
    perCampaign: { campaignId: string; rounds: number }[];
  };
  cost: {
    status: 'ok' | 'pending';
    totalCostMicros: number | null;
    costPerApprovedPlanMicros: number | null;
  };
}

interface AttributionCounts {
  qgoCount: number;
  saoCount: number;
  positiveCount: number;
  replyCount: number;
  negativeCount: number;
}

interface AttributionResponse {
  funnel: AttributionCounts & { campaigns: number };
  campaigns: (AttributionCounts & { campaignId: string; campaignName: string; campaignStatus: string })[];
}

const props = defineProps<{ workspaceId: string }>();
const { active, read } = useOperationsApi();
const metrics = shallowRef<CampaignMetricsResult>();
const attribution = shallowRef<AttributionResponse>();
const metricsLoading = ref(false);
const attributionLoading = ref(false);
const metricsError = ref('');
const attributionError = ref('');
const attributionRefresh = ref(0);
const fromDate = ref('');
const toDate = ref('');
const filterError = ref('');
const appliedWindow = shallowRef<Record<string, string>>({});

const dayMs = 86_400_000;
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const integer = new Intl.NumberFormat('zh-CN');
const campaignStatuses: Record<string, string> = {
  DRAFT: '草稿',
  ACTIVE: '进行中',
  PAUSED: '已暂停',
  ARCHIVED: '已归档',
};

const metricsRows = computed(() => {
  const distances = new Map<string, number[]>();
  for (const { campaignId, distance } of metrics.value?.modification.perCampaign ?? []) {
    const campaignDistances = distances.get(campaignId) ?? [];
    campaignDistances.push(distance);
    distances.set(campaignId, campaignDistances);
  }
  const names = new Map(attribution.value?.campaigns.map((row) => [row.campaignId, row.campaignName]));
  return (
    metrics.value?.replans.perCampaign.map((row) => ({
      ...row,
      distances: distances
        .get(row.campaignId)
        ?.sort((left, right) => left - right)
        .join('、'),
      name: names.get(row.campaignId),
    })) ?? []
  );
});

function rate(value: number | null) {
  return value === null ? '—' : percent.format(value);
}

function cost(value: number | null) {
  return value === null ? '—' : integer.format(value) + ' 微美元';
}

function utcLabel(date: string) {
  return date.slice(0, 19).replace('T', ' ');
}

function applyWindow() {
  const from = new Date(fromDate.value + 'T00:00:00.000Z');
  const to = new Date(toDate.value + 'T00:00:00.000Z');
  const duration = to.getTime() - from.getTime();
  if (!Number.isFinite(duration) || duration <= 0 || duration > 365 * dayMs) {
    filterError.value = '请选择开始和截止日期。截止日期须晚于开始日期，区间最长 365 天。';
    return;
  }
  filterError.value = '';
  appliedWindow.value = { from: from.toISOString(), to: to.toISOString() };
}

function resetWindow() {
  fromDate.value = '';
  toDate.value = '';
  filterError.value = '';
  appliedWindow.value = {};
}

watch(
  [() => props.workspaceId, appliedWindow],
  async ([workspaceId, window], _, onCleanup) => {
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    const current = () =>
      !cancelled && active() && workspaceId === props.workspaceId && window === appliedWindow.value;
    metrics.value = undefined;
    metricsError.value = '';
    metricsLoading.value = current();
    if (!metricsLoading.value) return;

    try {
      const result = await read<CampaignMetricsResult>('/campaign-metrics', {
        ...window,
        ...(workspaceId ? { workspaceId } : {}),
      });
      if (!current()) return;
      if (result.workspaceId !== (workspaceId || null)) {
        metricsError.value = '返回的企业范围与查询不一致，请刷新重试。';
        return;
      }
      metrics.value = result;
    } catch (error) {
      if (current()) metricsError.value = operationsError(error);
    } finally {
      if (current()) metricsLoading.value = false;
    }
  },
  { immediate: true },
);

watch(
  [() => props.workspaceId, attributionRefresh],
  async ([workspaceId, refresh], _, onCleanup) => {
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    const current = () =>
      !cancelled && active() && workspaceId === props.workspaceId && refresh === attributionRefresh.value;
    attribution.value = undefined;
    attributionError.value = '';
    attributionLoading.value = !!workspaceId && current();
    if (!attributionLoading.value) return;

    try {
      const result = await read<AttributionResponse>(
        '/workspaces/' + encodeURIComponent(workspaceId) + '/attribution',
      );
      if (current()) attribution.value = result;
    } catch (error) {
      if (current()) attributionError.value = operationsError(error);
    } finally {
      if (current()) attributionLoading.value = false;
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="stack" data-testid="campaign-results" :data-workspace-id="workspaceId">
    <section
      class="panel pad stack"
      aria-labelledby="campaign-metrics-heading"
      :aria-busy="metricsLoading"
      data-testid="campaign-metrics"
    >
      <header>
        <h2 id="campaign-metrics-heading">战役指标</h2>
        <p>{{ workspaceId ? '所选企业' : '全平台' }} · 默认近 28 天</p>
      </header>

      <form class="date-filter" novalidate @submit.prevent="applyWindow">
        <label class="field">
          开始日期（含当天）
          <input v-model="fromDate" type="date" data-testid="campaign-from" required />
        </label>
        <label class="field">
          截止日期（不含当天）
          <input v-model="toDate" type="date" data-testid="campaign-to" required />
        </label>
        <div class="actions">
          <button class="primary" type="submit" data-testid="campaign-apply-window">查询区间</button>
          <button class="small-button" type="button" data-testid="campaign-reset-window" @click="resetWindow">
            查询近 28 天
          </button>
        </div>
      </form>
      <small>日期按 UTC 计算，区间最长 365 天。</small>
      <p v-if="filterError" role="alert" class="error" data-testid="campaign-filter-error">{{ filterError }}</p>
      <p v-if="metricsLoading" role="status" data-testid="campaign-metrics-loading">正在读取战役指标…</p>
      <div v-else-if="metricsError" class="actions">
        <p role="alert" class="error" data-testid="campaign-metrics-error">读取战役指标失败。{{ metricsError }}</p>
        <button
          class="small-button"
          type="button"
          data-testid="campaign-retry-metrics"
          @click="appliedWindow = { ...appliedWindow }"
        >
          重试
        </button>
      </div>

      <template v-if="metrics">
        <p data-testid="campaign-window">
          统计区间 {{ utcLabel(metrics.window.from) }} 至 {{ utcLabel(metrics.window.to) }}（UTC）
        </p>
        <div class="cards">
          <article class="metric-card" data-testid="campaign-approvals">
            <h3>审批通过率</h3>
            <strong>{{ rate(metrics.approvals.approvalRate) }}</strong>
            <p>
              通过 {{ metrics.approvals.approved }} · 拒绝 {{ metrics.approvals.declined }} · 过期
              {{ metrics.approvals.expired }}
            </p>
            <p>
              分母 {{ metrics.approvals.rateDenominator }}（通过、拒绝和过期） · 待审 {{ metrics.approvals.pending }}
            </p>
            <small v-if="metrics.approvals.approvalRate === null">暂无已结案审批，无法计算通过率。</small>
          </article>
          <article class="metric-card" data-testid="campaign-modification">
            <h3>人工修改</h3>
            <strong>{{ metrics.modification.meanDistance ?? '—' }}</strong>
            <p>获批版本相对首稿平均修改的字段数</p>
            <p>
              获批版本 {{ metrics.modification.approvedPlans }} · 零修改 {{ metrics.modification.zeroDistanceCount }}
            </p>
            <small v-if="metrics.modification.meanDistance === null">暂无可比较的获批版本。</small>
          </article>
          <article class="metric-card" data-testid="campaign-replans">
            <h3>重规划轮次</h3>
            <dl class="meta">
              <div>
                <dt>0 轮</dt>
                <dd>{{ metrics.replans.distribution.rounds0 }} 个战役</dd>
              </div>
              <div>
                <dt>1 轮</dt>
                <dd>{{ metrics.replans.distribution.rounds1 }} 个战役</dd>
              </div>
              <div>
                <dt>2 轮</dt>
                <dd>{{ metrics.replans.distribution.rounds2 }} 个战役</dd>
              </div>
              <div>
                <dt>3 轮及以上</dt>
                <dd>{{ metrics.replans.distribution.rounds3plus }} 个战役</dd>
              </div>
            </dl>
          </article>
          <article class="metric-card" data-testid="campaign-cost">
            <h3>已记录的规划成本</h3>
            <dl class="meta">
              <div>
                <dt>总成本</dt>
                <dd>{{ cost(metrics.cost.totalCostMicros) }}</dd>
              </div>
              <div>
                <dt>每个获批计划</dt>
                <dd>{{ cost(metrics.cost.costPerApprovedPlanMicros) }}</dd>
              </div>
            </dl>
            <small v-if="metrics.cost.status === 'pending'">该区间暂无规划成本记录。</small>
            <template v-else>
              <small>汇总已记录费用的重规划记录。1 美元等于 100 万微美元。</small>
              <small v-if="metrics.cost.costPerApprovedPlanMicros === null"
                >该区间没有获批计划，无法计算单个成本。</small
              >
            </template>
          </article>
        </div>
        <small>回复率和会议率尚未纳入区间统计。企业归因显示历史结果数。</small>

        <h3 id="campaign-weekly-heading">每周审批</h3>
        <p v-if="!metrics.weekly.length" data-testid="campaign-weekly-empty">该区间暂无审批记录。</p>
        <div v-else class="table-scroll" role="region" aria-labelledby="campaign-weekly-heading" tabindex="0">
          <table data-testid="campaign-weekly" aria-labelledby="campaign-weekly-heading">
            <thead>
              <tr>
                <th scope="col">周起始日（UTC 周一）</th>
                <th scope="col">通过</th>
                <th scope="col">拒绝</th>
                <th scope="col">过期</th>
                <th scope="col">待审</th>
                <th scope="col">分母</th>
                <th scope="col">通过率</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="week in metrics.weekly" :key="week.weekStart" data-testid="campaign-week-row">
                <th scope="row">{{ week.weekStart.slice(0, 10) }}</th>
                <td>{{ week.approved }}</td>
                <td>{{ week.declined }}</td>
                <td>{{ week.expired }}</td>
                <td>{{ week.pending }}</td>
                <td>{{ week.approved + week.declined + week.expired }}</td>
                <td>{{ rate(week.approvalRate) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <h3 id="campaign-metrics-detail-heading">逐战役计划明细</h3>
        <p v-if="!metricsRows.length" data-testid="campaign-metrics-detail-empty">该区间暂无战役审批或重规划记录。</p>
        <template v-else>
          <small>同一战役有多个获批版本时，逐个列出修改字段数。</small>
          <div class="table-scroll" role="region" aria-labelledby="campaign-metrics-detail-heading" tabindex="0">
            <table data-testid="campaign-metrics-detail" aria-labelledby="campaign-metrics-detail-heading">
              <thead>
                <tr>
                  <th scope="col">战役</th>
                  <th scope="col">重规划轮次</th>
                  <th scope="col">获批版本修改字段数</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in metricsRows"
                  :key="row.campaignId"
                  data-testid="campaign-metrics-row"
                  :data-campaign-id="row.campaignId"
                >
                  <th scope="row">
                    <template v-if="row.name">{{ row.name }}<br /></template>
                    <span class="code">{{ row.campaignId }}</span>
                  </th>
                  <td>{{ row.rounds }}</td>
                  <td>{{ row.distances ?? '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </template>
    </section>

    <section
      v-if="workspaceId"
      class="panel pad stack"
      aria-labelledby="campaign-attribution-heading"
      :aria-busy="attributionLoading"
      data-testid="campaign-attribution"
    >
      <header>
        <h2 id="campaign-attribution-heading">战役归因</h2>
        <p>所选企业的全部历史，按商机所属战役统计。</p>
      </header>
      <p v-if="attributionLoading" role="status" data-testid="campaign-attribution-loading">正在读取战役归因…</p>
      <div v-else-if="attributionError" class="actions">
        <p role="alert" class="error" data-testid="campaign-attribution-error">
          读取战役归因失败。{{ attributionError }}
        </p>
        <button
          class="small-button"
          type="button"
          data-testid="campaign-retry-attribution"
          @click="attributionRefresh++"
        >
          重试
        </button>
      </div>
      <template v-if="attribution">
        <dl class="meta funnel" data-testid="campaign-attribution-funnel">
          <div>
            <dt>战役</dt>
            <dd>{{ attribution.funnel.campaigns }}</dd>
          </div>
          <div>
            <dt>发现商机</dt>
            <dd>{{ attribution.funnel.qgoCount }}</dd>
          </div>
          <div>
            <dt>已接受商机</dt>
            <dd>{{ attribution.funnel.saoCount }}</dd>
          </div>
          <div>
            <dt>正向结果</dt>
            <dd>{{ attribution.funnel.positiveCount }}</dd>
          </div>
          <div>
            <dt>回复</dt>
            <dd>{{ attribution.funnel.replyCount }}</dd>
          </div>
          <div>
            <dt>负向结果</dt>
            <dd>{{ attribution.funnel.negativeCount }}</dd>
          </div>
        </dl>
        <p>正向包括会议、报价或赢单。回复单独统计。负向包括丢单、无响应或不合格。每类按已接受的商机去重。</p>
        <h3 id="campaign-attribution-detail-heading">逐战役归因明细</h3>
        <p v-if="!attribution.campaigns.length" data-testid="campaign-attribution-empty">该企业暂无战役。</p>
        <div
          v-else
          class="table-scroll"
          role="region"
          aria-labelledby="campaign-attribution-detail-heading"
          tabindex="0"
        >
          <table data-testid="campaign-attribution-detail" aria-labelledby="campaign-attribution-detail-heading">
            <thead>
              <tr>
                <th scope="col">战役</th>
                <th scope="col">状态</th>
                <th scope="col">发现商机</th>
                <th scope="col">已接受商机</th>
                <th scope="col">正向结果</th>
                <th scope="col">回复</th>
                <th scope="col">负向结果</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in attribution.campaigns"
                :key="row.campaignId"
                data-testid="campaign-attribution-row"
                :data-campaign-id="row.campaignId"
              >
                <th scope="row">
                  {{ row.campaignName }}<br /><span class="code">{{ row.campaignId }}</span>
                </th>
                <td>{{ campaignStatuses[row.campaignStatus] ?? row.campaignStatus }}</td>
                <td>{{ row.qgoCount }}</td>
                <td>{{ row.saoCount }}</td>
                <td>{{ row.positiveCount }}</td>
                <td>{{ row.replyCount }}</td>
                <td>{{ row.negativeCount }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </section>
    <p v-else class="notice" data-testid="campaign-attribution-scope">选择一家企业可查看商机归因和逐战役结果。</p>
  </div>
</template>

<style scoped>
.date-filter {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 12px;
}
.date-filter .field {
  flex: 1 1 10rem;
  max-width: 16rem;
}
.cards,
.funnel {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  gap: 12px;
}
.funnel {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
}
.metric-card {
  display: grid;
  align-content: start;
  gap: 6px;
  padding: 14px;
  border: 1px solid var(--edge);
  border-radius: 8px;
}
.metric-card strong {
  font-size: 20px;
}
.metric-card .meta {
  gap: 8px;
}
.error {
  color: var(--alert);
  overflow-wrap: anywhere;
}
.table-scroll {
  max-width: 100%;
  overflow-x: auto;
}
.table-scroll:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
}
th,
td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--edge);
  vertical-align: top;
  white-space: nowrap;
}
thead {
  background: var(--canvas);
}
th[scope='row'] {
  font-weight: 550;
  white-space: normal;
  min-width: 9rem;
}
th .code {
  color: var(--muted);
}
</style>
