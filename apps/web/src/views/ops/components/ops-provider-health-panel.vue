<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';

import { formatCny, formatDateTime } from '@gain-saas/shared';

import { preferences } from '@vben/preferences';

import { opsErrorText } from '#/api/ops-error';
import { $t } from '#/locales';

defineOptions({ name: 'OpsProviderHealthPanel' });

export interface WorkspaceOption {
  id: string;
  name: string;
  status?: string;
}

export type ProviderSeverity = 'green' | 'warn' | 'red';

export interface ProviderHealthEntry {
  key: string;
  displayName: string;
  category:
    | 'email_verifier'
    | 'email_finder'
    | 'search'
    | 'model_gateway'
    | 'crawler'
    | 'registry'
    | 'other';
  enabled: boolean;
  configured: boolean;
  severity: ProviderSeverity;
  probeStatus:
    | 'ok'
    | 'degraded'
    | 'error'
    | 'skipped_disabled'
    | 'skipped_unconfigured'
    | 'unsupported';
  probeLatencyMs: number | null;
  remainingCredits: number | null;
  remainingUnit: 'credits' | 'calls' | null;
  estimatedRemainingCalls: number | null;
  unitCostCny: number | null;
  estimatedRemainingValueCny: number | null;
  circuitStatus: 'CLOSED' | 'HALF_OPEN' | 'OPEN';
  circuitOpenedAt: string | null;
  telemetry24h: {
    http402Count: number;
    http429Count: number;
    http5xxCount: number;
    circuitOpenCount: number;
    totalErrors: number;
    totalCalls: number;
  };
  failoverHint: {
    fallbackProviderKey: string | null;
    fallbackAvailable: boolean;
    zhHint: string;
  } | null;
  zhSummary: string;
  checkedAt: string;
}

export interface SanctionsHealthEntry {
  key: string;
  label: string;
  enabled: boolean;
  severity: ProviderSeverity;
  lastFetchStatus: string | null;
  recordCount: number | null;
  publishDate: string | null;
  lastRefreshedAt: string | null;
  staleDays: number | null;
  zhSummary: string;
}

export interface ProviderHealthSnapshotView {
  checkedAt: string;
  fromCache: boolean;
  cacheTtlSeconds: number;
  telemetryScope: 'workspace' | 'platform_circuit_only';
  workspaceId: string | null;
  fxRateCnyPerUsd: number;
  summary: {
    overallSeverity: ProviderSeverity;
    totalProviders: number;
    enabledProviders: number;
    greenCount: number;
    warnCount: number;
    redCount: number;
    sanctionsTotal: number;
    sanctionsGreenCount: number;
    sanctionsWarnCount: number;
    sanctionsRedCount: number;
    totalHttp402Last24h: number;
    totalHttp429Last24h: number;
    totalHttp5xxLast24h: number;
    totalCircuitOpenLast24h: number;
    zhHeadline: string;
  };
  providers: ProviderHealthEntry[];
  sanctions: SanctionsHealthEntry[];
}

const props = defineProps<{
  workspaces?: WorkspaceOption[];
}>();

const emit = defineEmits<{
  (e: 'notice', message: string): void;
  (e: 'error', message: string): void;
}>();

const selectedWorkspaceId = ref('');
const severityFilter = ref<'all' | 'red' | 'warn' | 'green' | 'disabled'>('all');
const searchQuery = ref('');
const loading = ref(false);
const refreshing = ref(false);
const errorText = ref('');
const snapshot = ref<ProviderHealthSnapshotView | null>(null);

const workspaceList = computed(() => props.workspaces ?? []);

const filteredProviders = computed(() => {
  const rows = snapshot.value?.providers ?? [];
  const q = searchQuery.value.trim().toLowerCase();
  return rows.filter((row) => {
    if (severityFilter.value === 'disabled') {
      if (row.enabled) return false;
    } else if (severityFilter.value !== 'all') {
      if (row.severity !== severityFilter.value) return false;
    }
    if (!q) return true;
    return (
      row.key.toLowerCase().includes(q) ||
      row.displayName.toLowerCase().includes(q) ||
      row.category.toLowerCase().includes(q) ||
      row.zhSummary.toLowerCase().includes(q)
    );
  });
});

function severityClass(sev: ProviderSeverity): string {
  if (sev === 'red') return 'is-bad';
  if (sev === 'warn') return 'is-warn';
  return 'is-ok';
}

function severityLabel(sev: ProviderSeverity): string {
  if (sev === 'red') return $t('opsWave3.providerHealth.severityRed');
  if (sev === 'warn') return $t('opsWave3.providerHealth.severityWarn');
  return $t('opsWave3.providerHealth.severityGreen');
}

function categoryLabel(cat: ProviderHealthEntry['category']): string {
  switch (cat) {
    case 'email_verifier': {
      return $t('opsWave3.providerHealth.catEmailVerifier');
    }
    case 'email_finder': {
      return $t('opsWave3.providerHealth.catEmailFinder');
    }
    case 'search': {
      return $t('opsWave3.providerHealth.catSearch');
    }
    case 'model_gateway': {
      return $t('opsWave3.providerHealth.catModelGateway');
    }
    case 'crawler': {
      return $t('opsWave3.providerHealth.catCrawler');
    }
    case 'registry': {
      return $t('opsWave3.providerHealth.catRegistry');
    }
    default: {
      return $t('opsWave3.providerHealth.catOther');
    }
  }
}

function probeLabel(status: ProviderHealthEntry['probeStatus']): string {
  switch (status) {
    case 'ok': {
      return $t('opsWave3.providerHealth.probeOk');
    }
    case 'degraded': {
      return $t('opsWave3.providerHealth.probeDegraded');
    }
    case 'error': {
      return $t('opsWave3.providerHealth.probeError');
    }
    case 'skipped_disabled': {
      return $t('opsWave3.providerHealth.probeSkippedDisabled');
    }
    case 'skipped_unconfigured': {
      return $t('opsWave3.providerHealth.probeSkippedUnconfigured');
    }
    default: {
      return $t('opsWave3.providerHealth.probeUnsupported');
    }
  }
}

function circuitLabel(status: ProviderHealthEntry['circuitStatus']): string {
  if (status === 'OPEN') return $t('opsWave3.providerHealth.circuitOpen');
  if (status === 'HALF_OPEN') return $t('opsWave3.providerHealth.circuitHalfOpen');
  return $t('opsWave3.providerHealth.circuitClosed');
}

function circuitClass(status: ProviderHealthEntry['circuitStatus']): string {
  if (status === 'OPEN') return 'is-bad';
  if (status === 'HALF_OPEN') return 'is-warn';
  return 'is-ok';
}

function fmtInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

function fmtTime(value: string | null | undefined): string {
  return formatDateTime(value) || '—';
}

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers({ 'content-type': 'application/json', 'Accept-Language': preferences.app.locale });
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const response = await fetch(path, { credentials: 'include', ...init, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(opsErrorText(body, response.status));
  }
  return body as T;
}

function buildQueryPath(base: string): string {
  const ws = selectedWorkspaceId.value.trim();
  return ws ? `${base}?workspaceId=${encodeURIComponent(ws)}` : base;
}

async function loadSnapshot(): Promise<void> {
  loading.value = true;
  errorText.value = '';
  try {
    const res = await api<{ data: ProviderHealthSnapshotView }>(
      buildQueryPath('/api/ops/provider-health'),
    );
    snapshot.value = res.data ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errorText.value = msg;
    emit('error', msg);
  } finally {
    loading.value = false;
  }
}

async function triggerRefresh(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  errorText.value = '';
  try {
    const res = await api<{ data: ProviderHealthSnapshotView }>(
      buildQueryPath('/api/ops/provider-health/refresh'),
      {
        method: 'POST',
        body: JSON.stringify(
          selectedWorkspaceId.value.trim()
            ? { workspaceId: selectedWorkspaceId.value.trim() }
            : {},
        ),
      },
    );
    snapshot.value = res.data ?? null;
    const sev = snapshot.value?.summary.overallSeverity ?? 'green';
    emit(
      'notice',
      $t('opsWave3.providerHealth.refreshedNotice', { severity: severityLabel(sev) }),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errorText.value = msg;
    emit('error', msg);
  } finally {
    refreshing.value = false;
  }
}

onMounted(() => {
  void loadSnapshot();
});
</script>

<template>
  <!-- terms-lint-disable-file: 运营台外部供应商健康与余额红灯预警面板，金额统一人民币（¥）口径 -->
  <div class="ops__stack" data-gs="ops-provider-health-panel">
    <article class="ops__card ops__card--wide">
      <div class="ops__toolbar ph-header">
        <div>
          <h3>{{ $t('opsWave3.providerHealth.title') }}</h3>
          <p class="ops__muted">{{ $t('opsWave3.providerHealth.subtitle') }}</p>
          <p v-if="snapshot" class="ops__muted">
            {{
              $t('opsWave3.common.cnyRateNote', {
                rate: `¥${snapshot.fxRateCnyPerUsd.toFixed(2)}`,
              })
            }}
          </p>
        </div>

        <div class="ph-header__actions">
          <label class="ops__field ph-scope-select">
            <span>{{ $t('opsWave3.providerHealth.scopeLabel') }}</span>
            <select
              v-model="selectedWorkspaceId"
              data-gs="ops-ph-workspace-select"
              :disabled="loading || refreshing"
              @change="loadSnapshot"
            >
              <option value="">{{ $t('opsWave3.providerHealth.scopeAll') }}</option>
              <option v-for="ws in workspaceList" :key="ws.id" :value="ws.id">
                {{ ws.name }}
              </option>
            </select>
          </label>

          <button
            type="button"
            class="ops__btn ops__btn--primary"
            :disabled="loading || refreshing"
            data-gs="ops-ph-refresh-btn"
            @click="triggerRefresh"
          >
            {{
              refreshing
                ? $t('opsWave3.providerHealth.refreshing')
                : $t('opsWave3.providerHealth.refreshBtn')
            }}
          </button>
        </div>
      </div>

      <p v-if="errorText" class="ops__error" role="alert" data-gs="ops-ph-error">
        {{ errorText }}
        <button type="button" class="ops__btn" @click="loadSnapshot">
          {{ $t('opsWave3.common.retry') }}
        </button>
      </p>

      <p v-else-if="loading && !snapshot" class="ops__muted" data-gs="ops-ph-loading">
        {{ $t('opsWave3.common.loading') }}
      </p>

      <div v-else-if="!snapshot" class="ph-empty" data-gs="ops-ph-empty">
        <strong>{{ $t('opsWave3.providerHealth.emptyTitle') }}</strong>
        <p class="ops__muted">{{ $t('opsWave3.providerHealth.emptyHint') }}</p>
        <button
          type="button"
          class="ops__btn ops__btn--primary"
          :disabled="refreshing"
          @click="triggerRefresh"
        >
          {{ $t('opsWave3.providerHealth.refreshBtn') }}
        </button>
      </div>

      <template v-else>
        <!-- Summary Traffic-Light Banner -->
        <div
          class="ph-banner"
          :class="`ph-banner--${snapshot.summary.overallSeverity}`"
          data-gs="ops-ph-summary-banner"
          role="status"
        >
          <span
            class="ops__badge ph-sev-badge"
            :class="severityClass(snapshot.summary.overallSeverity)"
            data-gs="ops-ph-overall-badge"
          >
            <span class="ph-dot" :class="`is-${snapshot.summary.overallSeverity}`" aria-hidden="true" />
            {{ severityLabel(snapshot.summary.overallSeverity) }}
          </span>
          <strong class="ph-banner__headline">{{ snapshot.summary.zhHeadline }}</strong>
          <div class="ph-banner__meta">
            <span class="ops__badge">
              {{
                snapshot.fromCache
                  ? $t('opsWave3.providerHealth.cacheBadgeCached', { ttl: snapshot.cacheTtlSeconds })
                  : $t('opsWave3.providerHealth.cacheBadgeLive')
              }}
            </span>
            <span class="ops__badge">
              {{
                snapshot.telemetryScope === 'workspace'
                  ? $t('opsWave3.providerHealth.scopeWorkspaceBadge')
                  : $t('opsWave3.providerHealth.scopePlatformBadge')
              }}
            </span>
          </div>
        </div>

        <!-- Compact KPI Strip -->
        <div class="ph-kpi-grid" data-gs="ops-ph-kpis">
          <div class="ph-kpi-card">
            <span class="ph-kpi-label">{{ $t('opsWave3.providerHealth.statProviders') }}</span>
            <strong class="ph-kpi-value ops-num">
              <span class="ph-count-ok">{{ snapshot.summary.greenCount }}</span>
              /
              <span class="ph-count-warn">{{ snapshot.summary.warnCount }}</span>
              /
              <span class="ph-count-bad">{{ snapshot.summary.redCount }}</span>
            </strong>
            <span class="ops__muted">
              {{
                $t('opsWave3.providerHealth.statProvidersSub', {
                  enabled: snapshot.summary.enabledProviders,
                  total: snapshot.summary.totalProviders,
                  green: snapshot.summary.greenCount,
                  warn: snapshot.summary.warnCount,
                  red: snapshot.summary.redCount,
                })
              }}
            </span>
          </div>

          <div class="ph-kpi-card">
            <span class="ph-kpi-label">{{ $t('opsWave3.providerHealth.statErrors24h') }}</span>
            <strong class="ph-kpi-value ops-num">
              {{
                fmtInt(
                  snapshot.summary.totalHttp402Last24h +
                    snapshot.summary.totalHttp429Last24h +
                    snapshot.summary.totalHttp5xxLast24h +
                    snapshot.summary.totalCircuitOpenLast24h,
                )
              }}
            </strong>
            <span class="ops__muted ops-num">
              {{
                $t('opsWave3.providerHealth.statErrors24hSub', {
                  c402: snapshot.summary.totalHttp402Last24h,
                  c429: snapshot.summary.totalHttp429Last24h,
                  c5xx: snapshot.summary.totalHttp5xxLast24h,
                  circuit: snapshot.summary.totalCircuitOpenLast24h,
                })
              }}
            </span>
          </div>

          <div class="ph-kpi-card">
            <span class="ph-kpi-label">{{ $t('opsWave3.providerHealth.statSanctions') }}</span>
            <strong class="ph-kpi-value ops-num">
              {{ snapshot.summary.sanctionsGreenCount }} / {{ snapshot.summary.sanctionsTotal }}
            </strong>
            <span class="ops__muted">
              {{
                $t('opsWave3.providerHealth.statSanctionsSub', {
                  green: snapshot.summary.sanctionsGreenCount,
                  warn: snapshot.summary.sanctionsWarnCount,
                  red: snapshot.summary.sanctionsRedCount,
                  total: snapshot.summary.sanctionsTotal,
                })
              }}
            </span>
          </div>

          <div class="ph-kpi-card">
            <span class="ph-kpi-label">{{ $t('opsWave3.providerHealth.statFreshness') }}</span>
            <strong class="ph-kpi-value ph-kpi-value--sm ops-num">
              {{ fmtTime(snapshot.checkedAt) }}
            </strong>
            <span class="ops__muted">
              {{
                snapshot.fromCache
                  ? $t('opsWave3.providerHealth.cacheBadgeCached', { ttl: snapshot.cacheTtlSeconds })
                  : $t('opsWave3.providerHealth.cacheBadgeLive')
              }}
            </span>
          </div>
        </div>

        <!-- Filter & Search Controls -->
        <div class="ph-controls">
          <div class="ph-filter-group" role="group" :aria-label="$t('opsWave3.providerHealth.providersTitle')">
            <button
              v-for="tab in [
                { key: 'all', label: $t('opsWave3.providerHealth.filterAll') },
                { key: 'red', label: `${$t('opsWave3.providerHealth.filterRed')} (${snapshot.summary.redCount})` },
                { key: 'warn', label: `${$t('opsWave3.providerHealth.filterWarn')} (${snapshot.summary.warnCount})` },
                { key: 'green', label: `${$t('opsWave3.providerHealth.filterGreen')} (${snapshot.summary.greenCount})` },
                { key: 'disabled', label: $t('opsWave3.providerHealth.filterDisabled') },
              ]"
              :key="tab.key"
              type="button"
              class="ops__btn"
              :class="{ 'ops__btn--primary': severityFilter === tab.key }"
              :data-gs="`ops-ph-filter-${tab.key}`"
              @click="severityFilter = tab.key as typeof severityFilter"
            >
              {{ tab.label }}
            </button>
          </div>
          <input
            v-model="searchQuery"
            type="search"
            class="ph-search"
            data-gs="ops-ph-search"
            :placeholder="$t('opsWave3.providerHealth.searchPlaceholder')"
          />
        </div>

        <!-- Providers Table -->
        <div class="ops__stack">
          <h4 class="ph-section-title">{{ $t('opsWave3.providerHealth.providersTitle') }}</h4>
          <div class="ops__table-wrap">
            <table class="ops__table" data-gs="ops-ph-providers-table">
              <thead>
                <tr>
                  <th>{{ $t('opsWave3.providerHealth.colProvider') }}</th>
                  <th>{{ $t('opsWave3.providerHealth.colHealth') }}</th>
                  <th class="ops-num">{{ $t('opsWave3.providerHealth.colBalance') }}</th>
                  <th class="ops-num">{{ $t('opsWave3.providerHealth.colTelemetry24h') }}</th>
                  <th>{{ $t('opsWave3.providerHealth.colGuidance') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="filteredProviders.length === 0">
                  <td colspan="5" class="ops__muted">
                    {{ $t('opsWave3.providerHealth.emptyFilterHint') }}
                  </td>
                </tr>
                <tr
                  v-for="row in filteredProviders"
                  :key="row.key"
                  :data-gs="`ops-ph-row-${row.key}`"
                >
                  <td>
                    <div class="ph-cell-stack">
                      <strong>{{ row.displayName }}</strong>
                      <div class="ph-tags">
                        <span class="ops__badge">{{ categoryLabel(row.category) }}</span>
                        <span class="ops__badge" :class="row.enabled ? 'is-ok' : ''">
                          {{
                            row.enabled
                              ? $t('opsWave3.providerHealth.enabledTag')
                              : $t('opsWave3.providerHealth.disabledTag')
                          }}
                        </span>
                        <span class="ops__badge" :class="row.configured ? '' : 'is-warn'">
                          {{
                            row.configured
                              ? $t('opsWave3.providerHealth.configuredTag')
                              : $t('opsWave3.providerHealth.unconfiguredTag')
                          }}
                        </span>
                      </div>
                    </div>
                  </td>

                  <td>
                    <div class="ph-cell-stack">
                      <span class="ops__badge ph-sev-badge" :class="severityClass(row.severity)">
                        <span class="ph-dot" :class="`is-${row.severity}`" aria-hidden="true" />
                        {{ severityLabel(row.severity) }}
                      </span>
                      <span class="ops__muted ops-num">
                        {{ probeLabel(row.probeStatus) }}
                        <template v-if="row.probeLatencyMs !== null">
                          · {{ row.probeLatencyMs }} ms
                        </template>
                      </span>
                    </div>
                  </td>

                  <td class="ops-num">
                    <div class="ph-cell-stack ph-cell-stack--right">
                      <strong>
                        <template v-if="row.remainingCredits !== null">
                          {{ fmtInt(row.remainingCredits) }}
                        </template>
                        <template v-else>—</template>
                      </strong>
                      <span v-if="row.estimatedRemainingCalls !== null" class="ops__muted">
                        {{
                          $t('opsWave3.providerHealth.remainingCalls', {
                            count: fmtInt(row.estimatedRemainingCalls),
                          })
                        }}
                      </span>
                      <span v-if="row.estimatedRemainingValueCny !== null" class="ops__muted">
                        {{
                          $t('opsWave3.providerHealth.estValue', {
                            amount: formatCny(row.estimatedRemainingValueCny),
                          })
                        }}
                      </span>
                      <span v-if="row.unitCostCny !== null" class="ops__muted">
                        {{
                          $t('opsWave3.providerHealth.unitCost', {
                            amount: formatCny(row.unitCostCny),
                          })
                        }}
                      </span>
                    </div>
                  </td>

                  <td class="ops-num">
                    <div class="ph-cell-stack ph-cell-stack--right">
                      <span class="ops__badge" :class="circuitClass(row.circuitStatus)">
                        {{ circuitLabel(row.circuitStatus) }}
                      </span>
                      <span class="ops__muted">
                        402: <strong>{{ row.telemetry24h.http402Count }}</strong> · 429:
                        <strong>{{ row.telemetry24h.http429Count }}</strong>
                      </span>
                      <span class="ops__muted">
                        5xx: <strong>{{ row.telemetry24h.http5xxCount }}</strong> ·
                        {{ $t('opsWave3.providerHealth.circuitOpenShort') }}:
                        <strong>{{ row.telemetry24h.circuitOpenCount }}</strong>
                      </span>
                    </div>
                  </td>

                  <td>
                    <div class="ph-cell-stack">
                      <span>{{ row.zhSummary }}</span>
                      <span
                        v-if="row.failoverHint"
                        class="ph-failover"
                        :class="row.failoverHint.fallbackAvailable ? 'is-ready' : 'is-warn'"
                      >
                        <strong v-if="row.failoverHint.fallbackProviderKey">
                          {{
                            $t('opsWave3.providerHealth.failoverAvailable', {
                              provider: row.failoverHint.fallbackProviderKey,
                            })
                          }}：
                        </strong>
                        {{ row.failoverHint.zhHint }}
                      </span>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Sanctions Sources Health -->
        <div class="ops__stack">
          <h4 class="ph-section-title">{{ $t('opsWave3.providerHealth.sanctionsTitle') }}</h4>
          <div class="ops__table-wrap">
            <table class="ops__table" data-gs="ops-ph-sanctions-table">
              <thead>
                <tr>
                  <th>{{ $t('opsWave3.providerHealth.colSanctionSource') }}</th>
                  <th>{{ $t('opsWave3.providerHealth.colSanctionStatus') }}</th>
                  <th class="ops-num">{{ $t('opsWave3.providerHealth.colSanctionRecords') }}</th>
                  <th>{{ $t('opsWave3.providerHealth.colSanctionUpdated') }}</th>
                  <th>{{ $t('opsWave3.providerHealth.colSanctionSummary') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="snapshot.sanctions.length === 0">
                  <td colspan="5" class="ops__muted">{{ $t('opsWave3.common.none') }}</td>
                </tr>
                <tr
                  v-for="src in snapshot.sanctions"
                  :key="src.key"
                  :data-gs="`ops-ph-sanction-${src.key}`"
                >
                  <td>
                    <strong>{{ src.label }}</strong>
                    <br />
                    <small class="ops__muted">{{ src.key }}</small>
                  </td>
                  <td>
                    <div class="ph-cell-stack">
                      <span class="ops__badge ph-sev-badge" :class="severityClass(src.severity)">
                        <span class="ph-dot" :class="`is-${src.severity}`" aria-hidden="true" />
                        {{ severityLabel(src.severity) }}
                      </span>
                      <span class="ops__muted">{{ src.lastFetchStatus ?? '—' }}</span>
                    </div>
                  </td>
                  <td class="ops-num">{{ fmtInt(src.recordCount) }}</td>
                  <td class="ops-num">
                    <div class="ph-cell-stack">
                      <span>{{ src.publishDate ?? '—' }}</span>
                      <span class="ops__muted">{{ fmtTime(src.lastRefreshedAt) }}</span>
                      <span v-if="src.staleDays !== null && src.staleDays > 0" class="ops__muted">
                        {{ $t('opsWave3.providerHealth.staleDaysLabel', { days: src.staleDays }) }}
                      </span>
                    </div>
                  </td>
                  <td>{{ src.zhSummary }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
    </article>
  </div>
</template>

<style scoped>
.ph-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 14px;
}
.ph-header__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}
.ph-scope-select select {
  min-width: 220px;
}
.ph-empty {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 20px 16px;
  border: 1px dashed var(--gs-border-strong);
  border-radius: 12px;
  background: var(--gs-surface-2);
}
.ph-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  border-radius: 10px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
}
.ph-banner--red {
  border-color: var(--gs-danger);
}
.ph-banner--warn {
  border-color: var(--gs-warn);
}
.ph-banner--green {
  border-color: var(--gs-success);
}
.ph-banner__headline {
  font-size: 13.5px;
  color: var(--gs-fg);
}
.ph-banner__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-inline-start: auto;
}
.ph-sev-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ph-dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  background: currentColor;
  flex-shrink: 0;
}
.ph-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 12px;
}
.ph-kpi-card {
  display: grid;
  align-content: start;
  gap: 6px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
}
.ph-kpi-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg-muted);
}
.ph-kpi-value {
  font-size: 22px;
  font-weight: 650;
  color: var(--gs-fg);
}
.ph-kpi-value--sm {
  font-size: 16px;
}
.ph-count-ok {
  color: var(--gs-success-fg, var(--gs-fg));
}
.ph-count-warn {
  color: var(--gs-warn-fg, var(--gs-fg));
}
.ph-count-bad {
  color: var(--gs-danger-fg, var(--gs-fg));
}
.ph-controls {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}
.ph-filter-group {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ph-search {
  min-width: 220px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface);
  color: var(--gs-fg);
  font-size: 13px;
}
.ph-section-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--gs-fg);
}
.ph-cell-stack {
  display: grid;
  gap: 4px;
  justify-items: start;
}
.ph-cell-stack--right {
  justify-items: end;
}
.ph-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.ph-failover {
  font-size: 12px;
  color: var(--gs-fg-2);
}
.ops-num {
  font-variant-numeric: tabular-nums;
}
</style>
