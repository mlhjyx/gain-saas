<script setup lang="ts">
import { canReadGovernance } from '../api/governance';
import { CircleAlert, RefreshCw, Search } from '@lucide/vue';
import { computed, onBeforeUnmount, ref, shallowReactive, watch } from 'vue';
import { RouterLink } from 'vue-router';
import {
  activeUserId, canReadProviderHealth, canRefreshProviderHealth, endSession, grants, loginNotice,
} from '../api/admin';
import { ApiError, time } from '../api/desk';
import {
  getProviderHealthWithAudit, isSnapshotStale, refreshProviderHealth,
  type ProviderCategory, type ProviderHealthLastRefreshAudit, type ProviderHealthSeverity,
  type ProviderHealthSnapshot, type ProviderProbeStatus,
} from '../api/provider-health';

const props = defineProps<{ lockedWorkspaceId?: string }>();

type Filter = ProviderHealthSeverity | 'all' | 'disabled';
const filters: { key: Filter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'red', label: '红色' },
  { key: 'warn', label: '黄色' },
  { key: 'green', label: '绿色' },
  { key: 'disabled', label: '已停用' },
];
const severityLabels: Record<ProviderHealthSeverity, string> = {
  green: '健康', warn: '需关注', red: '异常',
};
const categoryLabels: Record<ProviderCategory, string> = {
  email_verifier: '邮箱验证', email_finder: '邮箱查找', search: '搜索',
  model_gateway: '模型网关', crawler: '抓取', registry: '企业名录', other: '其他',
};
const probeLabels: Record<ProviderProbeStatus, string> = {
  ok: '探针正常', degraded: '探针降级', error: '探针失败',
  skipped_disabled: '停用，跳过探测', skipped_unconfigured: '未配置，跳过探测',
  unsupported: '不支持探测',
};
const circuitLabels = { CLOSED: '正常', HALF_OPEN: '半开', OPEN: '已熔断' };

const locked = computed(() => props.lockedWorkspaceId !== undefined);
const workspaceOptions = computed(() => grants.value.filter(workspace => workspace.actions.includes('diagnose')));
const scopeOptions = computed(() => [
  ...(canReadProviderHealth.value ? [{ id: '', label: '平台全局（平台熔断口径）' }] : []),
  ...workspaceOptions.value.map(ws => ({ id: ws.id, label: ws.name + '（工作空间 24h 遥测）' })),
]);
const selectedScope = ref<string>();
const activeScope = computed<string | null | undefined>(() => {
  if (!activeUserId.value) return undefined;
  if (locked.value) {
    return workspaceOptions.value.find(ws => ws.id === props.lockedWorkspaceId)?.id;
  }
  const selected = scopeOptions.value.find(option => option.id === selectedScope.value);
  return selected ? selected.id || null : undefined;
});
const canRefresh = computed(() => activeScope.value === null
  ? canRefreshProviderHealth.value
  : activeScope.value !== undefined);

const snapshots = shallowReactive(new Map<string, ProviderHealthSnapshot>());
const refreshAudits = shallowReactive(new Map<string, ProviderHealthLastRefreshAudit | null>());
const snapshot = computed(() => activeScope.value === undefined
  ? undefined
  : snapshots.get(activeScope.value ?? '__platform__'));
const lastRefreshAudit = computed(() => activeScope.value === undefined
  ? undefined
  : refreshAudits.get(activeScope.value ?? '__platform__'));
const stale = ref(false);
const filter = ref<Filter>('all');
const search = ref('');
const loading = ref(false);
const refreshing = ref(false);
const busy = computed(() => loading.value || refreshing.value);
const feedback = ref('');
const error = ref('');
const denied = '当前账号没有该作用域的服务商健康权限。';

const providers = computed(() => {
  const term = search.value.trim().toLowerCase();
  return snapshot.value?.providers.filter(row => {
    const matchesFilter = filter.value === 'all' ||
      (filter.value === 'disabled' ? !row.enabled : row.severity === filter.value);
    return matchesFilter && [row.displayName, row.key, categoryLabels[row.category] ?? '', row.zhSummary]
      .some(value => value.toLowerCase().includes(term));
  }) ?? [];
});

// Schedule from the actual expiry so badges change while the page is open.
watch(snapshot, (value, _previous, onCleanup) => {
  let timer: number | undefined;
  function updateFreshness() {
    const now = Date.now();
    stale.value = Boolean(value && isSnapshotStale(value, now));
    if (value && !stale.value) {
      const remaining = Date.parse(value.checkedAt) + value.cacheTtlSeconds * 1000 - now;
      if (Number.isFinite(remaining)) {
        timer = window.setTimeout(updateFreshness, Math.min(remaining + 1, 2_147_483_647));
      }
    }
  }
  updateFreshness();
  onCleanup(() => window.clearTimeout(timer));
}, { immediate: true });

let loadSequence = 0;
let refreshSequence = 0;
let loadRequest: AbortController | undefined;
let refreshRequest: AbortController | undefined;

function stopRequests() {
  loadSequence++;
  refreshSequence++;
  loadRequest?.abort();
  refreshRequest?.abort();
  loadRequest = refreshRequest = undefined;
  loading.value = refreshing.value = false;
}

function resetView() {
  filter.value = 'all';
  search.value = '';
  feedback.value = error.value = '';
}

function handleAccessFailure(reason: unknown): boolean {
  if (
    !(reason instanceof ApiError) || reason.code === 'ENGINE_UPSTREAM_FORBIDDEN' ||
    (reason.status !== 401 && reason.status !== 403)
  ) return false;
  stopRequests();
  snapshots.clear();
  refreshAudits.clear();
  resetView();
  if (reason.status === 401) {
    endSession();
    loginNotice.value = '管理会话已过期或权限有变，请重新登录。';
  } else {
    error.value = denied;
  }
  return true;
}

function requestReference(reason: unknown) {
  return reason instanceof ApiError && reason.requestId ? ' 请求号 ' + reason.requestId + '。' : '';
}

function retainedSnapshot(previous: ProviderHealthSnapshot | undefined) {
  return previous ? ` 下方仍为上次成功快照（检查时间 ${time(previous.checkedAt)}）。` : '';
}

function failedReason(reason: unknown) {
  if (reason instanceof ApiError) {
    if (reason.status === 502 && reason.code === 'ENGINE_UPSTREAM_FORBIDDEN') {
      return '上游引擎拒绝服务调用（502），请核对引擎服务授权。';
    }
    if (reason.code === 'PROVIDER_HEALTH_TIMEOUT' || reason.code === 'ADMIN_BRIDGE_TIMEOUT') {
      return '上游服务响应超时（504）。';
    }
    if (reason.status === 502) return '上游服务响应异常（502）。';
    if (reason.status === 503) return '服务暂不可用（503）。';
    return `服务返回错误（${reason.status}）。`;
  }
  if (reason instanceof Error && reason.message === 'INVALID_PROVIDER_HEALTH_SNAPSHOT') {
    return '收到无效或作用域不匹配的快照。';
  }
  return '网络请求失败，请检查连接。';
}

async function load() {
  const requestedScope = activeScope.value;
  if (requestedScope === undefined || busy.value) return;
  const sequence = ++loadSequence;
  const controller = new AbortController();
  // Allow the bridge's 20-second timeout response and request ID to arrive.
  const deadline = AbortSignal.timeout(25_000);
  const signal = AbortSignal.any([controller.signal, deadline]);
  const current = () => sequence === loadSequence && activeScope.value === requestedScope;
  const previous = snapshot.value;
  loadRequest = controller;
  loading.value = true;
  feedback.value = error.value = '';
  try {
    const result = await getProviderHealthWithAudit(requestedScope, signal);
    if (!current()) return;
    signal.throwIfAborted();
    const key = requestedScope ?? '__platform__';
    snapshots.set(key, result.snapshot);
    refreshAudits.set(key, result.lastRefreshAudit);
  } catch (reason) {
    if (!current() || handleAccessFailure(reason)) return;
    error.value = (deadline.aborted ? '读取超时，请稍后重试。' : '读取失败。' + failedReason(reason)) +
      requestReference(reason) + retainedSnapshot(previous);
  } finally {
    if (sequence === loadSequence) {
      loadRequest = undefined;
      loading.value = false;
    }
  }
}

async function refresh() {
  const requestedScope = activeScope.value;
  if (requestedScope === undefined || !canRefresh.value || busy.value) return;
  const sequence = ++refreshSequence;
  const controller = new AbortController();
  // The bridge returns its own timeout and request ID after 35 seconds.
  const deadline = AbortSignal.timeout(40_000);
  const signal = AbortSignal.any([controller.signal, deadline]);
  const current = () => sequence === refreshSequence && activeScope.value === requestedScope;
  const previous = snapshot.value;
  refreshRequest = controller;
  refreshing.value = true;
  feedback.value = error.value = '';
  try {
    const { snapshot: refreshed, requestId } = await refreshProviderHealth(requestedScope, signal);
    if (!current()) return;
    signal.throwIfAborted();
    const key = requestedScope ?? '__platform__';
    const previousOutcome = refreshAudits.get(key)?.outcome;
    if (previousOutcome === 'UNKNOWN' || previousOutcome === 'PENDING') {
      refreshAudits.delete(key);
    }
    const timeAdvance = previous ? Date.parse(refreshed.checkedAt) - Date.parse(previous.checkedAt) : undefined;
    const reference = ' 请求号 ' + requestId + '。';
    if (timeAdvance !== undefined && timeAdvance < 0) {
      feedback.value = '检查时间未推进，返回快照早于当前快照。' + retainedSnapshot(previous) + reference;
      return;
    }

    snapshots.set(key, refreshed);
    if (refreshed.fromCache) {
      feedback.value = '主动刷新命中缓存，快照未实时更新。';
    } else if (isSnapshotStale(refreshed)) {
      feedback.value = '主动刷新返回的快照已过期，快照未实时更新。';
    } else if (timeAdvance === 0) {
      feedback.value = '检查时间未推进（可能命中并发合并或缓存）。';
    } else {
      feedback.value = '主动刷新完成。';
    }
    feedback.value += reference;
  } catch (reason) {
    if (!current() || handleAccessFailure(reason)) return;
    const apiError = reason instanceof ApiError ? reason : undefined;
    let message: string;
    if (deadline.aborted || apiError?.code === 'ADMIN_BRIDGE_TIMEOUT' || apiError?.code === 'PROVIDER_HEALTH_REFRESH_TIMEOUT') {
      message = '主动刷新超时，结果未知。';
    } else if (apiError?.code === 'PROVIDER_HEALTH_AUDIT_INCOMPLETE') {
      message = '已发起主动刷新，但结果审计未落库（最终结果未知），请以请求号核对审计记录，不要自动重复触发。';
    } else if (apiError?.status === 504) {
      message = '主动刷新失败（引擎返回 504 错误）。';
    } else {
      message = '主动刷新失败。' + failedReason(reason);
    }
    error.value = message + requestReference(reason) + retainedSnapshot(previous);
  } finally {
    if (sequence === refreshSequence) {
      refreshRequest = undefined;
      refreshing.value = false;
    }
  }
}

function selectScope(event: Event) {
  const scope = (event.target as HTMLSelectElement).value;
  if (!scopeOptions.value.some(option => option.id === scope) || scope === selectedScope.value) return;
  stopRequests();
  resetView();
  selectedScope.value = scope;
  void load();
}

watch(
  [activeUserId, () => props.lockedWorkspaceId, canReadProviderHealth, grants, canRefreshProviderHealth],
  ([user, , platformRead, workspaceGrants, platformRefresh], previous) => {
    stopRequests();
    resetView();
    if (
      user !== previous?.[0] || platformRead !== previous?.[2] ||
      workspaceGrants !== previous?.[3] || platformRefresh !== previous?.[4]
    ) {
      snapshots.clear();
      refreshAudits.clear();
    }
    if (user !== previous?.[0] || !scopeOptions.value.some(option => option.id === selectedScope.value)) {
      selectedScope.value = scopeOptions.value[0]?.id;
    }
    if (!user) return;
    if (activeScope.value === undefined) {
      error.value = denied;
      return;
    }
    void load();
  },
  { immediate: true, flush: 'sync' },
);

onBeforeUnmount(stopRequests);

const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 8 });
function number(value: number | null) {
  return value === null ? '—' : decimal.format(value);
}

function money(value: number | null) {
  return value === null ? '—' : '¥' + number(value);
}
</script>

<template>
  <section class="stack provider-health" :aria-busy="busy" data-testid="provider-health-page">
    <header class="panel pad stack">
      <div class="health-toolbar">
        <RouterLink v-if="canReadGovernance" to="/governance/agents" class="small-button" data-testid="health-emergency-link">查看平台应急开关</RouterLink>
        <component :is="locked ? 'h2' : 'h1'">服务商健康</component>
        <RouterLink
          v-if="locked && canReadProviderHealth"
          class="small-button"
          to="/provider-health"
          data-testid="ph-go-platform"
        >
          查看平台全局健康
        </RouterLink>
      </div>
      <div class="health-toolbar">
        <label v-if="!locked" class="scope-field">
          <span>查看范围</span>
          <select
            :value="selectedScope"
            :disabled="!scopeOptions.length"
            data-testid="ph-scope-select"
            @change="selectScope"
          >
            <option v-for="option in scopeOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
          </select>
        </label>
        <div class="health-actions">
          <button
            type="button" class="small-button" data-testid="ph-reload-btn"
            :disabled="activeScope === undefined || busy" @click="load"
          >
            <RefreshCw :size="15" aria-hidden="true" />{{ loading ? '读取中…' : '重新读取' }}
          </button>
          <button
            v-if="canRefresh" type="button" class="primary" data-testid="ph-refresh-btn"
            :disabled="busy" @click="refresh"
          >
            {{ refreshing ? '刷新中…' : '主动刷新' }}
          </button>
        </div>
      </div>
    </header>

    <p v-if="feedback" class="health-message" role="status" data-testid="ph-feedback">{{ feedback }}</p>
    <p v-if="error" class="health-message error" role="alert" data-testid="ph-error">
      <CircleAlert :size="17" aria-hidden="true" />{{ error }}
    </p>
    <p v-if="loading && !snapshot && !error" class="panel blank" role="status">正在读取服务商健康快照…</p>

    <template v-if="snapshot">
      <p v-if="lastRefreshAudit?.outcome === 'UNKNOWN'" class="health-message warning" role="alert" data-testid="ph-last-refresh-audit">
        <CircleAlert :size="17" aria-hidden="true" />
        <template v-if="lastRefreshAudit.completedAt === null">
          最近一次主动刷新（请求号 {{ lastRefreshAudit.requestId }}，发起于 {{ time(lastRefreshAudit.requestedAt) }}）已超过截止时间且缺少完成审计记录，结果未知。
        </template>
        <template v-else>
          最近一次主动刷新（请求号 {{ lastRefreshAudit.requestId }}，发起于 {{ time(lastRefreshAudit.requestedAt) }}，记录于 {{ time(lastRefreshAudit.completedAt) }}）因超时等原因未获确认，结果未知。
        </template>
      </p>
      <p v-else-if="lastRefreshAudit?.outcome === 'PENDING'" class="health-message" role="status" data-testid="ph-last-refresh-audit">
        最近一次主动刷新（请求号 {{ lastRefreshAudit.requestId }}）正在记录结果，请稍后重新读取查看。
      </p>
      <div v-if="stale" class="health-message warning" role="alert" data-testid="ph-stale-warning">
        <CircleAlert :size="17" aria-hidden="true" />当前快照已超过有效期，请重新读取或主动刷新。
      </div>
      <section
        class="panel pad stack" data-testid="ph-summary-banner"
        :data-overall-severity="snapshot.summary.overallSeverity"
      >
        <div class="health-heading">
          <span class="flag" :class="snapshot.summary.overallSeverity">{{ severityLabels[snapshot.summary.overallSeverity] }}</span>
          <h2>{{ snapshot.summary.zhHeadline }}</h2>
        </div>
        <div class="health-badges">
          <span class="flag" :class="stale ? 'warn' : 'green'" data-testid="ph-freshness-badge" :data-freshness="stale ? 'stale' : 'fresh'">
            {{ stale ? '快照已过期（陈旧）' : '快照新鲜' }}
          </span>
          <span class="flag neutral" data-testid="ph-cache-badge" :data-from-cache="String(snapshot.fromCache)">
            {{ snapshot.fromCache ? '来源：缓存快照' : '来源：实时巡检' }}
          </span>
          <span class="flag neutral" data-testid="ph-telemetry-scope" :data-telemetry-scope="snapshot.telemetryScope">
            {{ snapshot.telemetryScope === 'workspace' ? '工作空间 24h 遥测口径' : '平台熔断口径' }}
          </span>
          <span class="flag neutral" data-testid="ph-checked-at" :data-checked-at="snapshot.checkedAt">
            检查于 {{ time(snapshot.checkedAt) }} · 有效期 {{ snapshot.cacheTtlSeconds }} 秒
          </span>
        </div>
        <p v-if="snapshot.telemetryScope === 'platform_circuit_only'" class="muted">
          平台全局口径展示探针、余额与平台熔断状态。各工作空间近 24 小时的 402、429 和 5xx 计数请切换至具体工作空间查看。
        </p>
      </section>

      <div class="health-metrics">
        <section class="panel pad metric">
          <h2>服务商</h2>
          <strong>{{ snapshot.summary.enabledProviders }} / {{ snapshot.summary.totalProviders }} 启用</strong>
          <p class="muted">绿 {{ snapshot.summary.greenCount }} · 黄 {{ snapshot.summary.warnCount }} · 红 {{ snapshot.summary.redCount }}</p>
        </section>
        <section class="panel pad metric">
          <h2>{{ snapshot.telemetryScope === 'workspace' ? '近 24h 异常' : '平台熔断' }}</h2>
          <strong>熔断 {{ snapshot.summary.totalCircuitOpenLast24h }}</strong>
          <p v-if="snapshot.telemetryScope === 'workspace'" class="muted">402 {{ snapshot.summary.totalHttp402Last24h }} · 429 {{ snapshot.summary.totalHttp429Last24h }} · 5xx {{ snapshot.summary.totalHttp5xxLast24h }}</p>
          <p v-else class="muted">402 / 429 / 5xx 按工作空间统计</p>
        </section>
        <section class="panel pad metric">
          <h2>制裁源</h2>
          <strong>{{ snapshot.summary.sanctionsGreenCount }} / {{ snapshot.summary.sanctionsTotal }} 健康</strong>
          <p class="muted">黄 {{ snapshot.summary.sanctionsWarnCount }} · 红 {{ snapshot.summary.sanctionsRedCount }}</p>
        </section>
        <section class="panel pad metric">
          <h2>估值汇率</h2>
          <strong>¥{{ snapshot.fxRateCnyPerUsd.toFixed(2) }}/USD</strong>
          <p class="muted">检查于 {{ time(snapshot.checkedAt) }}</p>
        </section>
      </div>

      <section class="panel pad stack">
        <h2>服务商明细</h2>
        <div class="health-toolbar">
          <div class="health-actions" role="group" aria-label="筛选服务商">
            <button
              v-for="item in filters" :key="item.key" type="button" class="small-button health-filter"
              :data-testid="'ph-filter-' + item.key" :aria-pressed="filter === item.key"
              @click="filter = item.key"
            >{{ item.label }}</button>
          </div>
          <label class="health-search">
            <Search :size="15" aria-hidden="true" />
            <input v-model="search" type="search" aria-label="搜索服务商" placeholder="搜索服务商" data-testid="ph-search" />
          </label>
        </div>
        <div class="health-table-scroll" tabindex="0" role="region" aria-label="服务商明细表">
          <table class="health-table providers" data-testid="ph-providers-table">
            <thead>
              <tr>
                <th scope="col">服务商</th>
                <th scope="col">健康与探针</th>
                <th scope="col">额度与估值</th>
                <th scope="col">{{ snapshot.telemetryScope === 'workspace' ? '熔断与 24h 计数' : '平台熔断' }}</th>
                <th scope="col">诊断与备用服务商</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!providers.length">
                <td colspan="5" class="muted">{{ snapshot.providers.length ? '没有符合筛选条件的服务商。' : '快照中没有服务商。' }}</td>
              </tr>
              <tr
                v-for="row in providers" :key="row.key" data-testid="ph-provider-row"
                :data-provider-key="row.key" :data-provider-severity="row.severity" :data-probe-status="row.probeStatus"
              >
                <th scope="row">
                  <div>{{ row.displayName }}</div>
                  <div class="sub-note">{{ row.key }}<template v-if="categoryLabels[row.category]"> · {{ categoryLabels[row.category] }}</template></div>
                  <div class="sub-note">{{ row.enabled ? '已启用' : '已停用' }} · {{ row.configured ? '已配置' : '未配置' }}</div>
                </th>
                <td>
                  <span class="flag" :class="row.severity">{{ severityLabels[row.severity] }}</span>
                  <div class="sub-note">{{ probeLabels[row.probeStatus] }} · {{ row.probeLatencyMs === null ? '—' : number(row.probeLatencyMs) + ' ms' }}</div>
                </td>
                <td>
                  <div>余额 {{ number(row.remainingCredits) }}{{ row.remainingCredits !== null && row.remainingUnit ? (row.remainingUnit === 'calls' ? ' 次' : ' 点') : '' }}</div>
                  <div class="sub-note">预计剩余调用 {{ number(row.estimatedRemainingCalls) }}</div>
                  <div class="sub-note">单价 {{ money(row.unitCostCny) }} · 估值 {{ money(row.estimatedRemainingValueCny) }}</div>
                </td>
                <td>
                  <span class="flag" :class="{ red: row.circuitStatus === 'OPEN', warn: row.circuitStatus === 'HALF_OPEN', green: row.circuitStatus === 'CLOSED' }">{{ circuitLabels[row.circuitStatus] }}</span>
                  <div v-if="row.circuitOpenedAt" class="sub-note">熔断于 {{ time(row.circuitOpenedAt) }}</div>
                  <template v-if="snapshot.telemetryScope === 'workspace'">
                    <div class="sub-note">402 {{ row.telemetry24h.http402Count }} · 429 {{ row.telemetry24h.http429Count }}</div>
                    <div class="sub-note">5xx {{ row.telemetry24h.http5xxCount }} · 熔断 {{ row.telemetry24h.circuitOpenCount }}</div>
                  </template>
                  <div v-else class="sub-note">熔断 {{ row.telemetry24h.circuitOpenCount }}</div>
                </td>
                <td>
                  <div>{{ row.zhSummary }}</div>
                  <div v-if="row.failoverHint" class="sub-note">
                    备用{{ row.failoverHint.fallbackProviderKey ? ' ' + row.failoverHint.fallbackProviderKey : '' }}
                    {{ row.failoverHint.fallbackAvailable ? '可用' : '不可用' }} · {{ row.failoverHint.zhHint }}
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel pad stack">
        <h2>制裁来源</h2>
        <div class="health-table-scroll" tabindex="0" role="region" aria-label="制裁来源表">
          <table class="health-table sanctions" data-testid="ph-sanctions-table">
            <thead>
              <tr>
                <th scope="col">来源</th>
                <th scope="col">状态</th>
                <th scope="col">记录数</th>
                <th scope="col">发布时间与更新</th>
                <th scope="col">诊断</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!snapshot.sanctions.length"><td colspan="5" class="muted">快照中没有制裁来源。</td></tr>
              <tr
                v-for="src in snapshot.sanctions" :key="src.key" data-testid="ph-sanction-row"
                :data-sanction-key="src.key" :data-sanction-severity="src.severity"
              >
                <th scope="row">
                  <div>{{ src.label }}</div>
                  <div class="sub-note">{{ src.key }}</div>
                </th>
                <td>
                  <span class="flag" :class="src.severity">{{ severityLabels[src.severity] }}</span>
                  <div class="sub-note">{{ src.enabled ? '已启用' : '已停用' }} · {{ src.lastFetchStatus ?? '—' }}</div>
                </td>
                <td>{{ number(src.recordCount) }}</td>
                <td>
                  <div>发布日期 {{ src.publishDate ?? '—' }}</div>
                  <div class="sub-note">刷新时间 {{ src.lastRefreshedAt ? time(src.lastRefreshedAt) : '—' }}</div>
                  <div class="sub-note">过期天数 {{ number(src.staleDays) }}</div>
                </td>
                <td>{{ src.zhSummary }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </section>
</template>

<style scoped>
.provider-health{min-width:0;overflow-wrap:anywhere;color:var(--ink)}
.health-toolbar,.health-actions,.health-badges,.health-heading{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.health-toolbar{justify-content:space-between}
.health-actions button,.health-search,.scope-field{display:flex;align-items:center;gap:7px}
.scope-field,.health-search{max-width:100%;color:var(--muted)}
.scope-field select,.health-search input{min-width:0;border:1px solid var(--edge);border-radius:7px;background:var(--sheet);color:var(--ink);padding:7px 9px}
.health-filter[aria-pressed="true"]{background:var(--wash);border-color:var(--accent);color:var(--accent)}
.health-message{display:flex;align-items:flex-start;gap:8px;background:var(--wash);border:1px solid var(--edge);border-radius:7px;color:var(--accent);padding:10px 14px}
.health-message svg{flex:none;margin-top:2px}
.health-message.error{background:var(--sheet);border-color:var(--alert);color:var(--alert)}
.health-message.warning{background:var(--sheet);border-color:var(--warn);color:var(--warn)}
.health-badges .flag{white-space:normal}
.flag.green{background:var(--wash);color:var(--accent)}
.flag.warn{background:var(--canvas);color:var(--warn)}
.flag.red{background:var(--canvas);color:var(--alert)}
.flag.neutral{background:var(--canvas);color:var(--muted)}
.health-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:12px}
.metric{display:grid;align-content:start;gap:6px}
.metric h2{font-size:14px}
.metric strong{font-size:18px}
.health-table-scroll{max-width:100%;overflow-x:auto}
.health-table{width:100%;text-align:start;border-collapse:collapse}
.health-table.providers{min-width:840px}
.health-table.sanctions{min-width:690px}
.health-table th,.health-table td{padding:10px;text-align:start;vertical-align:top;border-bottom:1px solid var(--edge)}
.health-table thead th{background:var(--canvas);color:var(--muted);font-weight:550}
.muted,.sub-note{color:var(--muted);font-weight:400}
.health-table :is(th,td) .sub-note{margin-top:4px}
.health-table :is(th,td):last-child:not([colspan]){width:24%}
</style>
