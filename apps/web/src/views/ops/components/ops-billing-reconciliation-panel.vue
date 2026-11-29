<script lang="ts" setup>
import { computed, onMounted, ref, watch } from 'vue';

import { DEFAULT_USD_TO_CNY_RATE, formatCny, formatMicrosCny } from '@gain-saas/shared';
import { usePreferences } from '@vben/preferences';

import { $t } from '#/locales';

defineOptions({ name: 'OpsBillingReconciliationPanel' });

export interface WorkspaceOption {
  id: string;
  name: string;
  status?: string;
}

export interface EngineWalletReadinessView {
  walletBillingMode: 'enabled' | 'disabled';
  walletBillingEnabled: boolean;
  legacyExecutionBudgetMode: 'bypass' | 'enforce';
  hardCostBreakerActive: boolean;
  hardCostBreakerMode: 'hard' | 'soft_warn';
  hardCostHourlyCapCny: number;
  hardCostDailyCapCny: number;
  staleReservedCount: number;
  nullCostAiTraceCount: number;
  readyForWalletCutover: boolean;
  blockers: string[];
  zhSummary: string;
}

export interface SaasWalletReadinessView {
  walletBillingEnabled: boolean;
  legacyExecutionBudgetMode: 'bypass' | 'enforce';
  signupBonusCredits: number;
  holdSweepEnabled: boolean;
  tablesHealthy: boolean;
  tableChecks: Array<{
    table: string;
    ok: boolean;
    rowCount: number | null;
  }>;
  activePriceCardCount: number;
  staleHeldCount: number;
  checklist: Array<{
    key: string;
    passed: boolean;
    zhLabel: string;
    enLabel: string;
    detail: string;
  }>;
  readyToEnable: boolean;
}

export interface BillingReconciliationView {
  from: string | null;
  to: string | null;
  fxRateCnyPerUsd?: number;
  aiTraceCostCny?: number;
  usageLedgerCostCny?: number;
  externalSettledCostCny?: number;
  gatewaySource?: 'live' | 'unconfigured' | 'error';
  gatewayActualCostCny?: number | null;
  gatewayActualCostMicrousd?: number | null;
  gatewayNote?: string;
  varianceCny?: number | null;
  variancePct?: number | null;
  driftThresholdPct?: number;
  driftAlert?: boolean;
  driftAlertReason?: string | null;
  internalLedgerVarianceCny?: number;
  walletReadiness?: EngineWalletReadinessView;
  saasWalletReadiness?: SaasWalletReadinessView;
  aiTrace: {
    rowCount: number;
    nullCostRowCount: number;
    totalMicrousd: number;
    totalCny?: number;
  };
  usage: {
    totalMicrousd: number;
    totalCny?: number;
    byResourceType: Array<{ resourceType: string; rows: number; microusd: number; cny?: number }>;
  };
  settled: {
    settledMicrousd: number;
    settledCny?: number;
    externalSettledMicrousd: number;
    externalSettledCny?: number;
    selfHostedExcludedMicrousd: number;
    selfHostedExcludedCny?: number;
    inFlightMicrousd: number;
    inFlightCny?: number;
    byPurpose: Array<{ purpose: string; settledMicrousd: number; settledCny?: number }>;
  };
  envelope: {
    openAccounts: number;
    authorizedCapMicrousd: number;
    authorizedCapCny?: number;
    chargedMicrousd: number;
    chargedCny?: number;
    reservedMicrousd: number;
    reservedCny?: number;
    remainingMicrousd: number;
    remainingCny?: number;
    lifetimeCumulative: true;
  };
  deltaAiTraceMinusUsageMicrousd: number;
  deltaUsageMinusSettledMicrousd: number;
  deltaUsageMinusExternalSettledMicrousd: number;
  sources?: {
    note?: string;
  };
}

const props = defineProps<{
  workspaces?: WorkspaceOption[];
}>();

const emit = defineEmits<{
  (e: 'notice', message: string): void;
  (e: 'error', message: string): void;
}>();

const localWorkspaces = ref<WorkspaceOption[]>([]);
const workspaceList = computed(() =>
  props.workspaces && props.workspaces.length > 0 ? props.workspaces : localWorkspaces.value,
);
const selectedWorkspaceId = ref('');
const fromDate = ref('');
const toDate = ref('');
const loading = ref(false);
const errorText = ref('');
const report = ref<BillingReconciliationView | null>(null);

const { locale } = usePreferences();

const activeFxRate = computed(() => {
  const rate = report.value?.fxRateCnyPerUsd;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0
    ? rate
    : DEFAULT_USD_TO_CNY_RATE;
});

const isEnglish = computed(() => String(locale.value || '').toLowerCase().startsWith('en'));

const isBalanced = computed(() => {
  if (!report.value) return true;
  return (
    Math.abs(report.value.deltaAiTraceMinusUsageMicrousd) < 10_000 &&
    Math.abs(report.value.deltaUsageMinusExternalSettledMicrousd) < 10_000 &&
    report.value.driftAlert !== true
  );
});

const hasAnyActivity = computed(() => {
  if (!report.value) return false;
  return (
    report.value.aiTrace.rowCount > 0 ||
    report.value.usage.byResourceType.length > 0 ||
    report.value.settled.byPurpose.length > 0 ||
    report.value.envelope.openAccounts > 0 ||
    report.value.gatewaySource === 'live'
  );
});

const hasGatewaySection = computed(() => {
  const r = report.value;
  if (!r) return false;
  return (
    r.gatewaySource !== undefined ||
    r.gatewayActualCostCny !== undefined ||
    r.aiTraceCostCny !== undefined ||
    r.driftAlert !== undefined
  );
});

const hasWalletReadiness = computed(() => {
  const r = report.value;
  if (!r) return false;
  return Boolean(r.walletReadiness || r.saasWalletReadiness);
});

const effectiveWalletBillingEnabled = computed(() => {
  const r = report.value;
  if (!r) return false;
  if (r.saasWalletReadiness) return r.saasWalletReadiness.walletBillingEnabled;
  return Boolean(r.walletReadiness?.walletBillingEnabled);
});

const effectiveReadyForCutover = computed(() => {
  const r = report.value;
  if (!r) return false;
  if (r.saasWalletReadiness && r.walletReadiness) {
    return r.saasWalletReadiness.readyToEnable && r.walletReadiness.readyForWalletCutover;
  }
  if (r.saasWalletReadiness) return r.saasWalletReadiness.readyToEnable;
  return Boolean(r.walletReadiness?.readyForWalletCutover);
});

function cny(microusd: number | null | undefined, directCny?: number | null): string {
  if (typeof directCny === 'number' && Number.isFinite(directCny)) {
    return formatCny(directCny);
  }
  return formatMicrosCny(microusd ?? 0, activeFxRate.value);
}

function gatewaySourceLabel(source: BillingReconciliationView['gatewaySource']): string {
  if (source === 'live') return $t('opsWave3.billing.gatewaySourceLive');
  if (source === 'error') return $t('opsWave3.billing.gatewaySourceError');
  return $t('opsWave3.billing.gatewaySourceUnconfigured');
}

function fmtVariancePct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

function isoDateDaysAgo(days: number): string {
  const date = new Date(Date.now() - days * 86_400_000);
  return date.toISOString().slice(0, 10);
}

function applyPreset(days: number | null): void {
  if (days === null) {
    fromDate.value = '';
    toDate.value = '';
  } else {
    fromDate.value = isoDateDaysAgo(days);
    toDate.value = isoDateDaysAgo(0);
  }
  void loadReconciliation();
}

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    ...init,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body?.error?.message ?? body?.message ?? `HTTP ${response.status}`);
  }
  return body as T;
}

async function ensureWorkspaces(): Promise<void> {
  if (workspaceList.value.length > 0) {
    if (!selectedWorkspaceId.value) {
      selectedWorkspaceId.value = workspaceList.value[0]!.id;
    }
    return;
  }
  try {
    const res = await api<{ workspaces: WorkspaceOption[] }>('/api/ops/workspaces');
    localWorkspaces.value = Array.isArray(res.workspaces) ? res.workspaces : [];
    if (!selectedWorkspaceId.value && localWorkspaces.value[0]) {
      selectedWorkspaceId.value = localWorkspaces.value[0].id;
    }
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err);
  }
}

async function loadReconciliation(): Promise<void> {
  if (!selectedWorkspaceId.value) return;
  loading.value = true;
  errorText.value = '';
  try {
    const params = new URLSearchParams({ workspaceId: selectedWorkspaceId.value });
    if (fromDate.value.trim()) params.set('from', fromDate.value.trim());
    if (toDate.value.trim()) params.set('to', toDate.value.trim());
    const res = await api<{ data: BillingReconciliationView }>(
      `/api/ops/metrics/billing-reconciliation?${params.toString()}`,
    );
    report.value = res.data ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report.value = null;
    errorText.value = msg;
    emit('error', msg);
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.workspaces,
  (next) => {
    if (next && next.length > 0 && !selectedWorkspaceId.value) {
      selectedWorkspaceId.value = next[0]!.id;
      void loadReconciliation();
    }
  },
);

onMounted(async () => {
  await ensureWorkspaces();
  if (selectedWorkspaceId.value) {
    await loadReconciliation();
  }
});
</script>

<template>
  <!-- terms-lint-disable-file: 运营台三账费用对账视图，金额统一折算人民币（¥）展示 -->
  <div class="ops__stack" data-gs="ops-billing-reconciliation-panel">
    <article class="ops__card ops__card--wide">
      <div class="ops__toolbar">
        <div>
          <h3>{{ $t('opsWave3.billing.title') }}</h3>
          <p class="ops__muted">{{ $t('opsWave3.billing.subtitle') }}</p>
          <p class="ops__muted">
            {{ $t('opsWave3.common.cnyRateNote', { rate: `¥${activeFxRate.toFixed(2)}` }) }}
          </p>
        </div>
      </div>

      <div class="ops__inline-form">
        <label class="ops__field">
          <span>{{ $t('opsWave3.common.workspace') }}</span>
          <select
            v-model="selectedWorkspaceId"
            data-gs="ops-billing-workspace-select"
            @change="loadReconciliation"
          >
            <option v-if="workspaceList.length === 0" value="">
              {{ $t('opsWave3.common.selectWorkspace') }}
            </option>
            <option v-for="ws in workspaceList" :key="ws.id" :value="ws.id">
              {{ ws.name }}
            </option>
          </select>
        </label>

        <label class="ops__field">
          <span>{{ $t('opsWave3.billing.fromDate') }}</span>
          <input v-model="fromDate" type="date" data-gs="ops-billing-from" />
        </label>

        <label class="ops__field">
          <span>{{ $t('opsWave3.billing.toDate') }}</span>
          <input v-model="toDate" type="date" data-gs="ops-billing-to" />
        </label>

        <div class="ops__row-actions">
          <button type="button" class="ops__btn" :disabled="loading" @click="applyPreset(7)">
            {{ $t('opsWave3.billing.preset7d') }}
          </button>
          <button type="button" class="ops__btn" :disabled="loading" @click="applyPreset(30)">
            {{ $t('opsWave3.billing.preset30d') }}
          </button>
          <button type="button" class="ops__btn" :disabled="loading" @click="applyPreset(null)">
            {{ $t('opsWave3.billing.presetAll') }}
          </button>
          <button
            type="button"
            class="ops__btn ops__btn--primary"
            :disabled="loading || !selectedWorkspaceId"
            data-gs="ops-billing-query-btn"
            @click="loadReconciliation"
          >
            {{ loading ? $t('opsWave3.common.loading') : $t('opsWave3.billing.queryBtn') }}
          </button>
        </div>
      </div>

      <p v-if="workspaceList.length === 0 && !loading" class="ops__muted">
        {{ $t('opsWave3.common.noWorkspaces') }}
      </p>

      <p v-else-if="errorText" class="ops__error" role="alert" data-gs="ops-billing-error">
        {{ errorText }}
        <button type="button" class="ops__btn" @click="loadReconciliation">
          {{ $t('opsWave3.common.retry') }}
        </button>
      </p>

      <p v-else-if="loading && !report" class="ops__muted" data-gs="ops-billing-loading">
        {{ $t('opsWave3.common.loading') }}
      </p>

      <div v-else-if="report && !hasAnyActivity && !hasWalletReadiness" class="ops-empty" data-gs="ops-billing-empty">
        <strong>{{ $t('opsWave3.billing.emptyTitle') }}</strong>
        <p class="ops__muted">{{ $t('opsWave3.billing.emptyHint') }}</p>
      </div>

      <template v-else-if="report">
        <div v-if="!hasAnyActivity" class="ops-empty" data-gs="ops-billing-empty">
          <strong>{{ $t('opsWave3.billing.emptyTitle') }}</strong>
          <p class="ops__muted">{{ $t('opsWave3.billing.emptyHint') }}</p>
        </div>

        <template v-if="hasAnyActivity">
        <div class="ops-balance-bar" data-gs="ops-billing-balance-bar">
          <span class="ops__badge" :class="isBalanced ? 'is-ok' : 'is-warn'">
            {{ isBalanced ? $t('opsWave3.billing.balancedBadge') : $t('opsWave3.billing.discrepancyBadge') }}
          </span>
          <span class="ops-metric-inline">
            {{ $t('opsWave3.billing.deltaAiUsage') }}：
            <strong class="ops-num">{{ cny(report.deltaAiTraceMinusUsageMicrousd, report.internalLedgerVarianceCny) }}</strong>
          </span>
          <span class="ops-metric-inline">
            {{ $t('opsWave3.billing.deltaUsageExternal') }}：
            <strong class="ops-num">{{ cny(report.deltaUsageMinusExternalSettledMicrousd) }}</strong>
          </span>
          <span class="ops-metric-inline">
            {{ $t('opsWave3.billing.deltaUsageFull') }}：
            <strong class="ops-num">{{ cny(report.deltaUsageMinusSettledMicrousd) }}</strong>
          </span>
        </div>

        <div class="ops-kpi-grid" data-gs="ops-billing-kpis">
          <div class="ops-kpi-card">
            <span class="ops-kpi-label">{{ $t('opsWave3.billing.cardAiTrace') }}</span>
            <strong class="ops-kpi-value ops-num">
              {{ cny(report.aiTrace.totalMicrousd, report.aiTraceCostCny ?? report.aiTrace.totalCny) }}
            </strong>
            <span class="ops__muted">
              {{ $t('opsWave3.billing.cardAiCalls', { count: report.aiTrace.rowCount }) }}
            </span>
            <span v-if="report.aiTrace.nullCostRowCount > 0" class="ops__badge is-warn">
              {{ $t('opsWave3.billing.cardNullCostWarn', { count: report.aiTrace.nullCostRowCount }) }}
            </span>
          </div>

          <div class="ops-kpi-card">
            <span class="ops-kpi-label">{{ $t('opsWave3.billing.cardUsage') }}</span>
            <strong class="ops-kpi-value ops-num">
              {{ cny(report.usage.totalMicrousd, report.usageLedgerCostCny ?? report.usage.totalCny) }}
            </strong>
            <span class="ops__muted">
              {{ $t('opsWave3.billing.cardUsageRows', { count: report.usage.byResourceType.length }) }}
            </span>
          </div>

          <div class="ops-kpi-card">
            <span class="ops-kpi-label">{{ $t('opsWave3.billing.cardSettled') }}</span>
            <strong class="ops-kpi-value ops-num">
              {{ cny(report.settled.externalSettledMicrousd, report.externalSettledCostCny ?? report.settled.externalSettledCny) }}
            </strong>
            <span class="ops__muted">
              {{
                $t('opsWave3.billing.cardSelfHostedExcluded', {
                  amount: cny(report.settled.selfHostedExcludedMicrousd, report.settled.selfHostedExcludedCny),
                })
              }}
            </span>
            <span class="ops__muted">
              {{
                $t('opsWave3.billing.cardInFlight', {
                  amount: cny(report.settled.inFlightMicrousd, report.settled.inFlightCny),
                })
              }}
            </span>
          </div>

          <div class="ops-kpi-card">
            <span class="ops-kpi-label">{{ $t('opsWave3.billing.cardEnvelope') }}</span>
            <strong class="ops-kpi-value ops-num">
              {{ cny(report.envelope.remainingMicrousd, report.envelope.remainingCny) }}
            </strong>
            <span class="ops__muted">
              {{ $t('opsWave3.billing.cardEnvelopeNote', { count: report.envelope.openAccounts }) }}
            </span>
            <div class="ops-envelope-meta">
              <span>{{ $t('opsWave3.billing.envelopeCap') }} {{ cny(report.envelope.authorizedCapMicrousd, report.envelope.authorizedCapCny) }}</span>
              <span>{{ $t('opsWave3.billing.envelopeCharged') }} {{ cny(report.envelope.chargedMicrousd, report.envelope.chargedCny) }}</span>
              <span>{{ $t('opsWave3.billing.envelopeReserved') }} {{ cny(report.envelope.reservedMicrousd, report.envelope.reservedCny) }}</span>
            </div>
          </div>
        </div>
        </template>

        <!-- Wave 4: new-api 真实人民币对账偏差区块 -->
        <section
          v-if="hasGatewaySection"
          class="ops-wave4-section"
          data-gs="ops-billing-gateway-card"
        >
          <div class="ops-wave4-head">
            <h4>{{ $t('opsWave3.billing.gatewayTitle') }}</h4>
            <div class="ops-wave4-badges">
              <span
                class="ops__badge"
                :class="
                  report.gatewaySource === 'live'
                    ? 'is-ok'
                    : report.gatewaySource === 'error'
                      ? 'is-bad'
                      : 'is-warn'
                "
                data-gs="ops-billing-gateway-source"
              >
                {{ gatewaySourceLabel(report.gatewaySource) }}
              </span>
              <span
                class="ops__badge"
                :class="report.driftAlert ? 'is-bad' : 'is-ok'"
                data-gs="ops-billing-drift-badge"
              >
                {{
                  report.driftAlert
                    ? $t('opsWave3.billing.gatewayDriftAlert', { pct: report.driftThresholdPct ?? 15 })
                    : $t('opsWave3.billing.gatewayDriftOk', { pct: report.driftThresholdPct ?? 15 })
                }}
              </span>
            </div>
          </div>

          <div class="ops-kpi-grid">
            <div class="ops-kpi-card">
              <span class="ops-kpi-label">{{ $t('opsWave3.billing.gatewayTraceCny') }}</span>
              <strong class="ops-kpi-value ops-num">
                {{ cny(report.aiTrace.totalMicrousd, report.aiTraceCostCny ?? report.aiTrace.totalCny) }}
              </strong>
            </div>
            <div class="ops-kpi-card">
              <span class="ops-kpi-label">{{ $t('opsWave3.billing.gatewayActualCny') }}</span>
              <strong class="ops-kpi-value ops-num">
                {{
                  report.gatewayActualCostCny !== null && report.gatewayActualCostCny !== undefined
                    ? formatCny(report.gatewayActualCostCny)
                    : '—'
                }}
              </strong>
            </div>
            <div class="ops-kpi-card">
              <span class="ops-kpi-label">{{ $t('opsWave3.billing.gatewayVariance') }}</span>
              <strong class="ops-kpi-value ops-num">
                {{
                  report.varianceCny !== null && report.varianceCny !== undefined
                    ? formatCny(report.varianceCny)
                    : '—'
                }}
                <span class="ops-variance-pct">({{ fmtVariancePct(report.variancePct) }})</span>
              </strong>
            </div>
            <div class="ops-kpi-card">
              <span class="ops-kpi-label">{{ $t('opsWave3.billing.gatewayInternalVariance') }}</span>
              <strong class="ops-kpi-value ops-num">
                {{ cny(report.deltaAiTraceMinusUsageMicrousd, report.internalLedgerVarianceCny) }}
              </strong>
            </div>
          </div>

          <p v-if="report.driftAlertReason" class="ops__error" role="alert" data-gs="ops-billing-drift-reason">
            {{ report.driftAlertReason }}
          </p>
          <p v-else-if="report.gatewayNote" class="ops__muted">
            {{ report.gatewayNote }}
          </p>
        </section>

        <!-- Wave 4: 预充值积分钱包只读就绪核查卡（绝不自动开启 WALLET_BILLING_ENABLED） -->
        <section
          v-if="hasWalletReadiness"
          class="ops-wave4-section"
          data-gs="ops-billing-wallet-readiness-card"
        >
          <div class="ops-wave4-head">
            <div>
              <h4>{{ $t('opsWave3.billing.readinessTitle') }}</h4>
              <p class="ops__muted">{{ $t('opsWave3.billing.readinessReadOnlyHint') }}</p>
            </div>
            <div class="ops-wave4-badges">
              <span
                class="ops__badge"
                :class="effectiveWalletBillingEnabled ? 'is-ok' : 'is-warn'"
                data-gs="ops-wallet-billing-flag-badge"
              >
                {{
                  effectiveWalletBillingEnabled
                    ? $t('opsWave3.billing.readinessBillingOn')
                    : $t('opsWave3.billing.readinessBillingOff')
                }}
              </span>
              <span
                class="ops__badge"
                :class="effectiveReadyForCutover ? 'is-ok' : 'is-warn'"
                data-gs="ops-wallet-cutover-badge"
              >
                {{
                  effectiveReadyForCutover
                    ? $t('opsWave3.billing.readinessReadyBadge')
                    : $t('opsWave3.billing.readinessNotReadyBadge')
                }}
              </span>
            </div>
          </div>

          <div v-if="report.walletReadiness" class="ops-balance-bar" data-gs="ops-wallet-breaker-bar">
            <span
              class="ops__badge"
              :class="report.walletReadiness.hardCostBreakerActive ? 'is-ok' : 'is-bad'"
            >
              {{
                report.walletReadiness.hardCostBreakerActive
                  ? $t('opsWave3.billing.readinessBreakerOn', {
                      mode: report.walletReadiness.hardCostBreakerMode,
                    })
                  : $t('opsWave3.billing.readinessBreakerOff')
              }}
            </span>
            <span class="ops-metric-inline ops-num">
              {{
                $t('opsWave3.billing.readinessBreakerCaps', {
                  hourly: formatCny(report.walletReadiness.hardCostHourlyCapCny),
                  daily: formatCny(report.walletReadiness.hardCostDailyCapCny),
                })
              }}
            </span>
            <span v-if="report.walletReadiness.zhSummary" class="ops__muted">
              {{ report.walletReadiness.zhSummary }}
            </span>
          </div>

          <div v-if="report.saasWalletReadiness" class="ops__stack">
            <strong class="ops-subhead">{{ $t('opsWave3.billing.readinessTablesTitle') }}</strong>
            <div class="ops-table-chips" data-gs="ops-wallet-5tables-health">
              <span
                v-for="tbl in report.saasWalletReadiness.tableChecks"
                :key="tbl.table"
                class="ops__badge"
                :class="tbl.ok ? 'is-ok' : 'is-bad'"
              >
                <code>{{ tbl.table }}</code>
                ·
                {{
                  tbl.ok
                    ? `${$t('opsWave3.billing.readinessTableOk')}${tbl.rowCount !== null ? ` (${tbl.rowCount})` : ''}`
                    : $t('opsWave3.billing.readinessTableErr')
                }}
              </span>
            </div>

            <strong class="ops-subhead">{{ $t('opsWave3.billing.readinessChecklistTitle') }}</strong>
            <ul class="ops-checklist" data-gs="ops-wallet-readiness-checklist">
              <li
                v-for="item in report.saasWalletReadiness.checklist"
                :key="item.key"
                class="ops-checklist__item"
              >
                <span class="ops__badge" :class="item.passed ? 'is-ok' : 'is-warn'">
                  {{
                    item.passed
                      ? $t('opsWave3.billing.readinessPass')
                      : $t('opsWave3.billing.readinessPending')
                  }}
                </span>
                <span>{{ isEnglish ? item.enLabel : item.zhLabel }}</span>
                <span class="ops__muted">· {{ item.detail }}</span>
              </li>
            </ul>
          </div>

          <div
            v-if="report.walletReadiness && report.walletReadiness.blockers.length > 0"
            class="ops__stack"
            data-gs="ops-wallet-engine-blockers"
          >
            <strong class="ops-subhead">{{ $t('opsWave3.billing.readinessBlockersTitle') }}</strong>
            <ul class="ops-checklist">
              <li
                v-for="(blocker, idx) in report.walletReadiness.blockers"
                :key="`blocker-${idx}`"
                class="ops-checklist__item"
              >
                <span class="ops__badge is-bad">!</span>
                <span>{{ blocker }}</span>
              </li>
            </ul>
          </div>
        </section>

        <div v-if="hasAnyActivity" class="ops-tables-split">
          <div class="ops__stack">
            <h4>{{ $t('opsWave3.billing.usageTableTitle') }}</h4>
            <div class="ops__table-wrap">
              <table class="ops__table" data-gs="ops-billing-usage-table">
                <thead>
                  <tr>
                    <th>{{ $t('opsWave3.billing.colResourceType') }}</th>
                    <th class="ops-num">{{ $t('opsWave3.billing.colRowCount') }}</th>
                    <th class="ops-num">{{ $t('opsWave3.billing.colAmountCny') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="report.usage.byResourceType.length === 0">
                    <td colspan="3" class="ops__muted">{{ $t('opsWave3.common.none') }}</td>
                  </tr>
                  <tr v-for="row in report.usage.byResourceType" :key="row.resourceType">
                    <td>{{ row.resourceType }}</td>
                    <td class="ops-num">{{ row.rows }}</td>
                    <td class="ops-num">{{ cny(row.microusd, row.cny) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div class="ops__stack">
            <h4>{{ $t('opsWave3.billing.settledTableTitle') }}</h4>
            <div class="ops__table-wrap">
              <table class="ops__table" data-gs="ops-billing-settled-table">
                <thead>
                  <tr>
                    <th>{{ $t('opsWave3.billing.colPurpose') }}</th>
                    <th class="ops-num">{{ $t('opsWave3.billing.colAmountCny') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="report.settled.byPurpose.length === 0">
                    <td colspan="2" class="ops__muted">{{ $t('opsWave3.common.none') }}</td>
                  </tr>
                  <tr v-for="row in report.settled.byPurpose" :key="row.purpose">
                    <td>{{ row.purpose }}</td>
                    <td class="ops-num">{{ cny(row.settledMicrousd, row.settledCny) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </template>
    </article>
  </div>
</template>

<style scoped>
.ops-empty {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 20px 16px;
  border: 1px dashed var(--gs-border-strong);
  border-radius: 12px;
  background: var(--gs-surface-2);
}
.ops-balance-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  align-items: center;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--gs-surface-2);
  border: 1px solid var(--gs-border);
}
.ops-metric-inline {
  font-size: 12.5px;
  color: var(--gs-fg-2);
}
.ops-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}
.ops-kpi-card {
  display: grid;
  align-content: start;
  gap: 6px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
}
.ops-kpi-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg-muted);
}
.ops-kpi-value {
  font-size: 22px;
  font-weight: 650;
  color: var(--gs-fg);
}
.ops-envelope-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11.5px;
  color: var(--gs-fg-2);
}
.ops-tables-split {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 14px;
}
.ops-tables-split h4 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}
.ops-num {
  font-variant-numeric: tabular-nums;
}
.ops-wave4-section {
  display: grid;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface);
}
.ops-wave4-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.ops-wave4-head h4 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
}
.ops-wave4-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ops-variance-pct {
  font-size: 13px;
  font-weight: 500;
  color: var(--gs-fg-muted);
}
.ops-subhead {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--gs-fg);
}
.ops-table-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.ops-checklist {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}
.ops-checklist__item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--gs-fg);
}
</style>
