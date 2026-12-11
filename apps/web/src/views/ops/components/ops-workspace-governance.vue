<script lang="ts" setup>
import DispatchReviews from './dispatch-reviews.vue';
import EventQuarantine from './event-quarantine.vue';
import { computed, ref, watch } from 'vue';

import { formatDateTime } from '@gain-saas/shared';

import { feedback } from '#/feedback';
import { preferences } from '@vben/preferences';

import { opsErrorText } from '#/api/ops-error';
import { $t } from '#/locales';

defineOptions({ name: 'OpsWorkspaceGovernance' });

type Row = Record<string, any>;

interface PlannerRecovery {
  jobId: string;
  campaignId: string;
  disposedAt: string;
  responsibleUserId: string | null;
  lateSuccessAt: string | null;
  lateFailureAt: string | null;
  lateFailureEventAt: string | null;
}

interface PurgeEligibility {
  inactiveSince: string | null;
  cooldownDays: number;
  remainingDays: number | null;
  blockedBy: 'active' | 'cooldown' | 'purged' | 'unknown' | null;
  configured: boolean;
  canExecute: boolean;
  canRequestApproval: boolean;
  canApproveRequest: boolean;
  approvalPendingForOtherExecutor: boolean;
  approvalReady: boolean;
  approval: {
    id: string;
    reason: string;
    requestedBy: string;
    approvedBy: string | null;
    approvedAt: string | null;
    expiresAt: string;
  } | null;
}

const props = defineProps<{
  selectedWorkspaceId: string;
  statusUpdatedAt?: string;
}>();

const emit = defineEmits<{
  (e: 'notice', message: string): void;
  (e: 'error', message: string): void;
  (e: 'purged'): void;
}>();

const plannerRecovery = ref<PlannerRecovery[]>([]);
const plannerJobFilter = ref('');
const plannerNext = ref<string | null>(null);
const plannerLoading = ref(false);
const plannerError = ref<string | null>(null);
let plannerRequest = 0;

const reconcileData = ref<Row | null>(null);
const reconcileLoading = ref(false);
const detailLoading = ref(false);
const detail = ref<Row | null>(null);
const storageQuotaData = ref<Row | null>(null);
const purgeReceipt = ref<Row | null>(null);
const purgeEligibility = ref<PurgeEligibility | null>(null);
const approvalReason = ref('');
const approvalSaving = ref(false);
let detailRequest = 0;
const quotaSaving = ref(false);
const purging = ref(false);

const quotaForm = ref({
  maxDocumentsPerWorkspace: 500,
  maxDocumentsPerCompany: 200,
  maxBytesPerWorkspace: '2147483648',
  maxExportsPerDay: 10,
});

const purgeForm = ref({
  idempotencyKey: '',
  confirmName: '',
});

// 本地已清理、引擎侧失败：用原幂等键重试，不再要求输入（已匿名为 PURGED 的）空间名。
const isPurgeRetry = computed(
  () => purgeReceipt.value?.status === 'FAILED' && detail.value?.workspace?.statusNote === 'PURGED',
);

const expiry = computed(() => purgeEligibility.value?.approval?.expiresAt);
watch(expiry, (expiresAt, _, onCleanup) => {
  if (!expiresAt) return;
  const timer = window.setTimeout(
    () => void loadDetail(props.selectedWorkspaceId),
    Math.max(1000, Date.parse(expiresAt) - Date.now()),
  );
  onCleanup(() => window.clearTimeout(timer));
});

const purgeBlock = computed(() => {
  const eligibility = purgeEligibility.value;
  if (!eligibility) return $t('opsWave3.purge.unavailable');
  if (!eligibility.canExecute) return $t('opsWave3.purge.forbidden');
  if (!eligibility.configured) return $t('opsWave3.purge.unavailable');
  if (isPurgeRetry.value) return '';
  if (purgeReceipt.value?.status === 'IN_PROGRESS') return $t('opsWave3.purge.inProgress');
  if (eligibility.blockedBy === 'active') return $t('opsWave3.purge.active');
  if (eligibility.blockedBy === 'purged') return $t('opsWave3.purge.purged');
  if (eligibility.approvalReady) return '';
  if (eligibility.blockedBy === 'unknown') return $t('opsWave3.purge.unknown');
  if (eligibility.blockedBy === 'cooldown') return $t('opsWave3.purge.cooldown', { days: eligibility.cooldownDays });
  return '';
});

const canPurge = computed(() => {
  const workspace = detail.value?.workspace;
  const name = workspace?.name;
  const status = purgeReceipt.value?.status;
  return Boolean(
    !detailLoading.value &&
    !purgeBlock.value &&
    workspace?.id === props.selectedWorkspaceId &&
    typeof name === 'string' &&
    name.length > 0 &&
    (isPurgeRetry.value || purgeForm.value.confirmName === name) &&
    status !== 'IN_PROGRESS' &&
    status !== 'COMPLETED' &&
    (workspace.statusNote !== 'PURGED' || status === 'FAILED'),
  );
});

function confirmDanger(options: {
  title: string;
  content: string;
  okText?: string;
}): Promise<boolean> {
  return new Promise((resolve) => {
    feedback.confirm({
      title: options.title,
      content: options.content,
      okText: options.okText ?? $t('opsWave3.common.confirm'),
      cancelText: $t('opsWave3.common.cancel'),
      okType: 'danger',
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers({ 'content-type': 'application/json', 'Accept-Language': preferences.app.locale });
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const response = await fetch(path, { credentials: 'include', ...init, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    let fallback: string | undefined;
    if (/\/purge(?:\/|$)/.test(path)) {
      fallback = response.status === 502
        ? $t('opsWave3.purge.errors.ENGINE_PURGE_FAILED')
        : $t('opsWave3.purge.errors.unexpected', { status: response.status });
      const code = body?.error?.code;
      if (typeof code === 'string') {
        const key = `opsWave3.purge.errors.${code}`;
        const translated = $t(key);
        if (translated !== key) fallback = translated;
      }
    }
    throw new Error(opsErrorText(body, response.status, fallback));
  }
  return body as T;
}

async function loadPlannerRecovery(after?: string) {
  const request = ++plannerRequest;
  const workspaceId = props.selectedWorkspaceId;
  if (!after) plannerRecovery.value = [];
  plannerNext.value = null;
  plannerError.value = null;
  plannerLoading.value = Boolean(workspaceId);
  if (!workspaceId) return;
  const query = new URLSearchParams();
  const jobId = plannerJobFilter.value.trim();
  if (jobId) query.set('jobId', jobId);
  if (after) query.set('after', after);
  try {
    const page = await api<{ items: PlannerRecovery[]; next: string | null }>(
      `/api/ops/workspaces/${encodeURIComponent(workspaceId)}/campaign-plan-recoveries?${query}`,
    );
    if (request !== plannerRequest) return;
    plannerRecovery.value.push(...page.items);
    plannerNext.value = page.next;
  } catch (err) {
    if (request === plannerRequest) plannerError.value = err instanceof Error ? err.message : String(err);
  } finally {
    if (request === plannerRequest) plannerLoading.value = false;
  }
}

function fmtTime(value?: string | null): string {
  return formatDateTime(value) || '—';
}

function fmtBytes(raw: unknown): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/** 兼容 PR #215 真实嵌套 summary 与旧 mock 平铺字段。 */
const reconcileSummary = computed(() => {
  const data = reconcileData.value;
  if (!data) return null;
  const s = data.summary ?? {};
  return {
    complete: typeof data.complete === 'boolean' ? data.complete : null,
    warning: typeof data.warning === 'string' ? data.warning : '',
    saasTotal: s.saasTotal ?? null,
    engineTotal: s.engineTotal ?? null,
    matchedCount: s.matchedCount ?? data.matchedCount ?? 0,
    onlyInSaasCount: s.onlyInSaasCount ?? data.onlyInSaas?.length ?? 0,
    onlyInEngineCount: s.onlyInEngineCount ?? data.onlyInEngine?.length ?? 0,
    nameMismatchCount: s.nameMismatchCount ?? data.nameMismatches?.length ?? 0,
    statusMismatchCount: data.statusMismatch?.length ?? 0,
    registryMissingCount: data.registryMissing?.length ?? 0,
    onlyInSaas: Array.isArray(data.onlyInSaas) ? (data.onlyInSaas as Row[]) : [],
    onlyInEngine: Array.isArray(data.onlyInEngine) ? (data.onlyInEngine as Row[]) : [],
    nameMismatches: Array.isArray(data.nameMismatches) ? (data.nameMismatches as Row[]) : [],
  };
});

/** 兼容 PR #215 真实 workspaceDetail（members/activeSessions/engine.sellerDocuments）与旧 mock 字段。 */
const detailSummary = computed(() => {
  const d = detail.value;
  if (!d) return null;
  const membersCount = Array.isArray(d.members) ? d.members.length : (d.saasCounts?.members ?? 0);
  const activeSessions = d.activeSessions ?? d.saasCounts?.activeSessions ?? 0;
  const engineDocs =
    storageQuotaData.value?.usage?.totalDocuments ??
    d.engine?.sellerDocuments?.total ??
    d.engineCounts?.sellerDocuments ??
    null;
  const engineBytes =
    storageQuotaData.value?.usage?.totalBytes ??
    d.engine?.sellerDocuments?.totalBytes ??
    null;
  const pendingUpload =
    storageQuotaData.value?.usage?.pendingUpload ??
    d.engine?.sellerDocuments?.pendingUpload ??
    null;
  const quota = storageQuotaData.value ?? d.storageQuota ?? null;
  return {
    status: d.workspace?.status ?? '—',
    membersCount,
    activeSessions,
    engineDocs,
    engineBytes,
    pendingUpload,
    isDefaultQuota: quota?.isDefault ?? true,
    quotaUpdatedAt: quota?.updatedAt ?? null,
    quotaUpdatedBy: quota?.updatedBy ?? null,
    registry: d.registry ?? null,
  };
});

async function loadReconcile(): Promise<void> {
  reconcileLoading.value = true;
  try {
    const res = await api<{ data: Row }>('/api/ops/reconcile/workspaces');
    reconcileData.value = res.data ?? null;
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    reconcileLoading.value = false;
  }
}

async function loadDetail(workspaceId: string): Promise<void> {
  const request = ++detailRequest;
  if (!workspaceId) {
    detailLoading.value = false;
    detail.value = null;
    storageQuotaData.value = null;
    purgeReceipt.value = null;
    purgeEligibility.value = null;
    return;
  }
  detailLoading.value = true;
  purgeEligibility.value = null;
  try {
    const [detailRes, quotaRes, purgeRes, eligibilityRes] = await Promise.all([
      api<{ data: Row }>(`/api/ops/workspaces/${encodeURIComponent(workspaceId)}/detail`),
      api<{ data: Row | null }>(`/api/ops/workspaces/${encodeURIComponent(workspaceId)}/storage-quota`).catch(
        () => ({ data: null }),
      ),
      api<{ data: Row | null }>(`/api/ops/workspaces/${encodeURIComponent(workspaceId)}/purge`).catch(() => ({
        data: null,
      })),
      api<{ data: PurgeEligibility }>(`/api/ops/workspaces/${encodeURIComponent(workspaceId)}/purge/eligibility`).catch(
        () => ({ data: null }),
      ),
    ]);
    if (request !== detailRequest) return;
    detail.value = detailRes.data ?? null;
    storageQuotaData.value = quotaRes.data ?? null;
    purgeReceipt.value = purgeRes.data ?? null;
    purgeEligibility.value = eligibilityRes.data;
    const quota = storageQuotaData.value ?? detail.value?.storageQuota;
    if (quota) {
      quotaForm.value = {
        maxDocumentsPerWorkspace: Number(quota.maxDocumentsPerWorkspace ?? 500),
        maxDocumentsPerCompany: Number(quota.maxDocumentsPerCompany ?? 200),
        maxBytesPerWorkspace: String(quota.maxBytesPerWorkspace ?? '2147483648'),
        maxExportsPerDay: Number(quota.maxExportsPerDay ?? 10),
      };
    }
    purgeForm.value = {
      idempotencyKey: purgeReceipt.value?.idempotencyKey ?? `purge-${workspaceId}`,
      confirmName: '',
    };
  } catch (err) {
    if (request === detailRequest) emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    if (request === detailRequest) detailLoading.value = false;
  }
}

async function saveStorageQuota(): Promise<void> {
  if (!props.selectedWorkspaceId || quotaSaving.value) return;
  const maxBytesRaw = quotaForm.value.maxBytesPerWorkspace.trim();
  if (!/^\d+$/.test(maxBytesRaw) || BigInt(maxBytesRaw) < 1n) {
    emit('error', '空间字节上限必须是正整数');
    return;
  }
  quotaSaving.value = true;
  try {
    await api(`/api/ops/workspaces/${encodeURIComponent(props.selectedWorkspaceId)}/storage-quota`, {
      method: 'PUT',
      body: JSON.stringify({
        maxDocumentsPerWorkspace: Number(quotaForm.value.maxDocumentsPerWorkspace),
        maxDocumentsPerCompany: Number(quotaForm.value.maxDocumentsPerCompany),
        maxBytesPerWorkspace: maxBytesRaw,
        maxExportsPerDay: Number(quotaForm.value.maxExportsPerDay),
      }),
    });
    emit('notice', '工作空间存储与导出配额已更新');
    await loadDetail(props.selectedWorkspaceId);
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    quotaSaving.value = false;
  }
}

async function changeApproval(approve: boolean): Promise<void> {
  const wsId = props.selectedWorkspaceId;
  const eligibility = purgeEligibility.value;
  const request = eligibility?.approval;
  if (!wsId || approvalSaving.value) return;
  if (approve && (!eligibility?.canApproveRequest || !request)) return;
  const reason = approvalReason.value.trim();
  if (!approve && (!eligibility?.canRequestApproval || !reason)) return;
  const path = `/api/ops/workspaces/${encodeURIComponent(wsId)}/purge/approvals`;
  approvalSaving.value = true;
  try {
    if (approve && request) {
      const confirmed = await confirmDanger({
        title: $t('opsWave3.purge.approve'),
        content: $t('opsWave3.purge.approveConfirm', { name: detail.value?.workspace?.name, id: wsId, reason: request.reason }),
        okText: $t('opsWave3.purge.approve'),
      });
      if (!confirmed || props.selectedWorkspaceId !== wsId) return;
      await api(`${path}/${encodeURIComponent(request.id)}/approve`, { method: 'POST' });
    } else {
      await api(path, { method: 'POST', body: JSON.stringify({ reason }) });
    }
    emit('notice', $t(approve ? 'opsWave3.purge.approvedNotice' : 'opsWave3.purge.requestedNotice'));
    if (props.selectedWorkspaceId === wsId) approvalReason.value = '';
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
  } finally {
    approvalSaving.value = false;
    if (props.selectedWorkspaceId === wsId) await loadDetail(wsId);
  }
}

async function executePurge(): Promise<void> {
  const wsId = props.selectedWorkspaceId;
  if (!wsId || !canPurge.value || purging.value) return;
  const { confirmName, idempotencyKey } = purgeForm.value;
  const retry = isPurgeRetry.value;
  const approvalId = !retry && purgeEligibility.value?.approvalReady ? purgeEligibility.value.approval?.id : undefined;
  purging.value = true;
  try {
    const confirmed = await confirmDanger({
      title: $t(retry ? 'opsWave3.purge.retry' : 'opsWave3.purge.confirmTitle'),
      content: retry
        ? $t('opsWave3.purge.retryConfirm', { id: wsId })
        : $t('opsWave3.purge.confirmBody', { name: confirmName, id: wsId }),
      okText: $t(retry ? 'opsWave3.purge.confirmRetry' : 'opsWave3.purge.confirmAction'),
    });
    if (!confirmed || props.selectedWorkspaceId !== wsId) return;
    const res = await api<{ data: Row }>(`/api/ops/workspaces/${encodeURIComponent(wsId)}/purge`, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: idempotencyKey.trim() || `purge-${wsId}`,
        ...(retry ? {} : { confirmName }),
        ...(approvalId ? { approvalId } : {}),
      }),
    });
    if (props.selectedWorkspaceId !== wsId) {
      emit('purged');
      return;
    }
    purgeReceipt.value = res.data ?? null;
    emit('notice', $t('opsWave3.purge.submitted', { id: wsId, status: purgeReceipt.value?.status ?? 'COMPLETED' }));
    emit('purged');
    await loadDetail(wsId);
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err));
    if (props.selectedWorkspaceId === wsId) await loadDetail(wsId);
  } finally {
    purging.value = false;
  }
}

watch(
  () => props.selectedWorkspaceId,
  (id) => {
    approvalReason.value = '';
    plannerJobFilter.value = '';
    void loadPlannerRecovery();
    void loadDetail(id);
  },
  { immediate: true },
);
watch(() => props.statusUpdatedAt, () => {
  void loadDetail(props.selectedWorkspaceId);
});
</script>

<template>
  <!-- terms-lint-disable-file: 运营台租户治理面板，供平台运营核对跨库对账、配额与整空间物理清理 -->
  <div class="ops__stack" data-gs="ops-workspace-governance">
    <DispatchReviews v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" :api="api" />
    <EventQuarantine v-if="selectedWorkspaceId" :workspace-id="selectedWorkspaceId" />
    <article v-if="selectedWorkspaceId" class="ops__card ops__card--wide" data-gs="ops-planner-recovery">
      <h3>{{ $t('gainosP0.campaigns.plannerOpsTitle') }}</h3>
      <form class="ops__toolbar" @submit.prevent="loadPlannerRecovery()">
        <label for="planner-job-filter">{{ $t('gainosP0.campaigns.plannerOpsJob') }}</label>
        <input
          id="planner-job-filter"
          v-model="plannerJobFilter"
          maxlength="36"
          :placeholder="$t('gainosP0.campaigns.plannerOpsJobPlaceholder')"
          @input="plannerNext = null"
        />
        <button type="submit" class="ops__btn" :disabled="plannerLoading">
          {{ $t('gainosP0.campaigns.plannerOpsSearch') }}
        </button>
      </form>
      <p v-if="plannerError" role="alert">{{ plannerError }}</p>
      <p v-else-if="!plannerLoading && !plannerRecovery.length">{{ $t('gainosP0.campaigns.plannerOpsEmpty') }}</p>
      <div v-if="plannerRecovery.length" class="ops__table-wrap">
        <table class="ops__table">
          <thead>
            <tr>
              <th>{{ $t('gainosP0.campaigns.plannerOpsJob') }}</th>
              <th>{{ $t('gainos.menu.campaigns') }}</th>
              <th>{{ $t('gainosP0.campaigns.plannerOpsDisposition') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in plannerRecovery" :key="row.jobId">
              <td><code>{{ row.jobId }}</code></td>
              <td><code>{{ row.campaignId }}</code></td>
              <td>
                {{ $t(row.responsibleUserId
                  ? 'gainosP0.campaigns.plannerOwnerNotified'
                  : 'gainosP0.campaigns.plannerQueuedForOps', { at: fmtTime(row.disposedAt) }) }}
                <p v-if="row.lateSuccessAt">
                  {{ $t('gainosP0.campaigns.plannerLateSuccess', { at: fmtTime(row.lateSuccessAt) }) }}
                </p>
                <p v-if="row.lateFailureAt || row.lateFailureEventAt">
                  {{ $t('gainosP0.campaigns.plannerLateFailure', { at: fmtTime(row.lateFailureAt ?? row.lateFailureEventAt) }) }}
                </p>
              </td>
            </tr>
          </tbody>
        </table>
        <button v-if="plannerNext" type="button" class="ops__btn" @click="loadPlannerRecovery(plannerNext)">
          {{ $t('gainosP0.campaigns.plannerOpsMore') }}
        </button>
      </div>
    </article>

    <article class="ops__card ops__card--wide">
      <div class="ops__toolbar">
        <h3>跨库工作空间对账（gain_saas ↔ 引擎）</h3>
        <span
          v-if="reconcileSummary && reconcileSummary.complete !== null"
          class="ops__badge"
          :class="reconcileSummary.complete ? 'is-ok' : 'is-warn'"
        >
          {{ reconcileSummary.complete ? '全集对账' : '部分对账（缺 OWNER 池）' }}
        </span>
        <button
          type="button"
          class="ops__btn"
          :disabled="reconcileLoading"
          data-gs="ops-reconcile-btn"
          @click="loadReconcile"
        >
          {{ reconcileLoading ? '对账中…' : '运行对账检查' }}
        </button>
      </div>
      <div v-if="reconcileSummary" class="ops__stack" data-gs="ops-reconcile-result">
        <p v-if="reconcileSummary.warning" class="ops__warn-note">{{ reconcileSummary.warning }}</p>
        <div class="ops__muted">
          <template v-if="reconcileSummary.saasTotal !== null">
            SaaS {{ reconcileSummary.saasTotal }} · 引擎 {{ reconcileSummary.engineTotal ?? 0 }} ·
          </template>
          匹配 {{ reconcileSummary.matchedCount }} · 仅在 SaaS {{ reconcileSummary.onlyInSaasCount }} · 仅在引擎
          {{ reconcileSummary.onlyInEngineCount }} · 名称漂移 {{ reconcileSummary.nameMismatchCount }}
          <template v-if="reconcileSummary.statusMismatchCount > 0 || reconcileSummary.registryMissingCount > 0">
            · 状态漂移 {{ reconcileSummary.statusMismatchCount }} · 缺 registry {{ reconcileSummary.registryMissingCount }}
          </template>
        </div>
        <div
          v-if="reconcileSummary.onlyInSaas.length > 0 || reconcileSummary.onlyInEngine.length > 0 || reconcileSummary.nameMismatches.length > 0"
          class="ops__table-wrap"
        >
          <table class="ops__table">
            <thead>
              <tr>
                <th>差异类型</th>
                <th>Workspace ID</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in reconcileSummary.onlyInSaas" :key="`saas-${item.id}`">
                <td><span class="ops__badge is-warn">仅在 SaaS</span></td>
                <td><code>{{ item.id }}</code></td>
                <td>{{ item.name }} · {{ item.status }} · 成员 {{ item.memberCount ?? 0 }}</td>
              </tr>
              <tr v-for="item in reconcileSummary.onlyInEngine" :key="`eng-${item.id}`">
                <td><span class="ops__badge is-bad">仅在引擎</span></td>
                <td><code>{{ item.id }}</code></td>
                <td>{{ item.name || '—' }} · 创建于 {{ fmtTime(item.createdAt) }}</td>
              </tr>
              <tr v-for="item in reconcileSummary.nameMismatches" :key="`name-${item.id}`">
                <td><span class="ops__badge is-warn">名称不一致</span></td>
                <td><code>{{ item.id }}</code></td>
                <td>SaaS: {{ item.saasName }} ↔ 引擎: {{ item.engineName }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </article>

    <article v-if="selectedWorkspaceId" class="ops__card ops__card--wide" data-gs="ops-workspace-detail-panel">
      <h3>工作空间治理详情 · {{ detail?.workspace?.name || selectedWorkspaceId }}</h3>
      <p v-if="detailLoading" class="ops__muted">加载治理详情…</p>

      <template v-else-if="detail && detailSummary">
        <p class="ops__muted" data-gs="ops-workspace-usage-summary">
          状态：{{ detailSummary.status }} · 成员：{{ detailSummary.membersCount }} · 活跃会话：
          {{ detailSummary.activeSessions }} · 引擎资料：{{ detailSummary.engineDocs ?? '—' }}
          <template v-if="detailSummary.engineBytes !== null">
            （已用 {{ fmtBytes(detailSummary.engineBytes) }} / 上限 {{ fmtBytes(quotaForm.maxBytesPerWorkspace) }}）
          </template>
          <template v-if="detailSummary.pendingUpload !== null && detailSummary.pendingUpload > 0">
            · 待提交上传 {{ detailSummary.pendingUpload }}
          </template>
        </p>

        <div class="ops__quota-block" data-gs="ops-storage-quota-section">
          <div class="ops__toolbar">
            <strong>存储与导出配额</strong>
            <span class="ops__badge" :class="detailSummary.isDefaultQuota ? 'is-muted' : 'is-ok'">
              {{ detailSummary.isDefaultQuota ? '平台默认配额' : '自定义配额' }}
            </span>
            <span v-if="detailSummary.quotaUpdatedAt" class="ops__muted">
              最近更新：{{ fmtTime(detailSummary.quotaUpdatedAt) }}
            </span>
          </div>
          <div class="ops__toolbar">
            <label class="ops__gov-label">
              <span>空间文档上限</span>
              <input v-model.number="quotaForm.maxDocumentsPerWorkspace" type="number" min="1" data-gs="ops-quota-ws-docs" />
            </label>
            <label class="ops__gov-label">
              <span>单公司文档上限</span>
              <input v-model.number="quotaForm.maxDocumentsPerCompany" type="number" min="1" data-gs="ops-quota-company-docs" />
            </label>
            <label class="ops__gov-label">
              <span>空间字节上限（{{ fmtBytes(quotaForm.maxBytesPerWorkspace) }}）</span>
              <input v-model="quotaForm.maxBytesPerWorkspace" type="text" data-gs="ops-quota-bytes" />
            </label>
            <label class="ops__gov-label">
              <span>每日导出上限</span>
              <input v-model.number="quotaForm.maxExportsPerDay" type="number" min="1" data-gs="ops-quota-exports" />
            </label>
            <button
              type="button"
              class="ops__btn ops__btn--primary"
              :disabled="quotaSaving"
              data-gs="ops-save-quota-btn"
              @click="saveStorageQuota"
            >
              {{ quotaSaving ? '保存中…' : '保存配额' }}
            </button>
          </div>
        </div>

        <hr class="ops__divider" />

        <div class="ops__stack" data-gs="ops-workspace-purge-section">
          <div class="ops__toolbar">
            <h4 class="ops__subhead">{{ $t('opsWave3.purge.title') }}</h4>
            <button type="button" class="ops__btn" :disabled="purging || approvalSaving" @click="loadDetail(selectedWorkspaceId)">
              {{ $t('opsWave3.common.refresh') }}
            </button>
          </div>
          <div class="ops__muted" data-gs="ops-purge-cooldown">
            {{ $t('opsWave3.purge.inactiveSince') }} {{ fmtTime(purgeEligibility?.inactiveSince) }}
            <template v-if="purgeEligibility?.blockedBy !== 'purged'">
              · {{ $t('opsWave3.purge.remaining') }}
              {{ purgeEligibility?.remainingDays == null ? '—' : $t('opsWave3.purge.days', { days: purgeEligibility.remainingDays }) }}
            </template>
          </div>
          <p v-if="purgeBlock" class="ops__warn-note" data-gs="ops-purge-blocked">{{ purgeBlock }}</p>
          <div v-if="purgeEligibility?.approval || purgeEligibility?.canRequestApproval || purgeEligibility?.approvalPendingForOtherExecutor" class="ops__stack">
            <label v-if="purgeEligibility.canRequestApproval" class="ops__gov-label">
              <span>{{ $t('opsWave3.purge.reason') }}</span>
              <textarea v-model="approvalReason" maxlength="500" rows="2" :placeholder="$t('opsWave3.purge.reasonHint')" />
            </label>
            <div v-if="purgeEligibility.approval" class="ops__muted" data-gs="ops-purge-approval">
              <div>{{ $t(purgeEligibility.approval.approvedAt ? 'opsWave3.purge.approved' : 'opsWave3.purge.pending') }}</div>
              <div>{{ $t('opsWave3.purge.reason') }} {{ purgeEligibility.approval.reason }}</div>
              <div>{{ $t('opsWave3.purge.requestedBy') }} {{ purgeEligibility.approval.requestedBy }}</div>
              <div v-if="purgeEligibility.approval.approvedAt">
                {{ $t('opsWave3.purge.approvedBy') }} {{ purgeEligibility.approval.approvedBy }} · {{ fmtTime(purgeEligibility.approval.approvedAt) }}
              </div>
              <div>{{ $t('opsWave3.purge.expiresAt') }} {{ fmtTime(purgeEligibility.approval.expiresAt) }}</div>
            </div>
            <p v-if="purgeEligibility.approvalPendingForOtherExecutor" class="ops__muted">{{ $t('opsWave3.purge.otherExecutor') }}</p>
            <div class="ops__toolbar">
              <button
                v-if="purgeEligibility.canRequestApproval"
                type="button" class="ops__btn" data-gs="ops-purge-request-approval"
                :disabled="approvalSaving || !approvalReason.trim()" @click="changeApproval(false)"
              >{{ $t('opsWave3.purge.request') }}</button>
              <button
                v-if="purgeEligibility.canApproveRequest"
                type="button" class="ops__btn ops__btn--danger" data-gs="ops-purge-approve"
                :disabled="approvalSaving" @click="changeApproval(true)"
              >{{ $t('opsWave3.purge.approve') }}</button>
            </div>
          </div>
          <div class="ops__toolbar">
            <label v-if="isPurgeRetry || !purgeBlock" class="ops__gov-label">
              <span>{{ $t('opsWave3.purge.idempotencyKey') }}</span>
              <input v-model="purgeForm.idempotencyKey" type="text" maxlength="128" :readonly="isPurgeRetry" data-gs="ops-purge-key" />
            </label>
            <span v-if="isPurgeRetry" class="ops__muted" data-gs="ops-purge-retry-hint">
              {{ $t('opsWave3.purge.retryHint') }}
            </span>
            <label v-else-if="!purgeBlock" class="ops__gov-label">
              <span>{{ $t('opsWave3.purge.confirmName', { name: detail.workspace?.name, id: detail.workspace?.id }) }}</span>
              <input v-model="purgeForm.confirmName" type="text" autocomplete="off" data-gs="ops-purge-confirm-name" />
            </label>
            <button
              type="button"
              class="ops__btn ops__btn--danger"
              :disabled="purging || !canPurge"
              data-gs="ops-purge-btn"
              @click="executePurge"
            >
              {{ $t(purging ? 'opsWave3.purge.processing' : isPurgeRetry ? 'opsWave3.purge.retry' : 'opsWave3.purge.execute') }}
            </button>
          </div>

          <div v-if="purgeReceipt" class="ops__muted" data-gs="ops-purge-receipt">
            {{ $t('opsWave3.purge.receiptStatus') }} <strong>{{ purgeReceipt.status }}</strong> ·
            {{ $t('opsWave3.purge.revoked') }} {{ purgeReceipt.revokedSessions }} ·
            {{ $t('opsWave3.purge.engineStatus') }} {{ purgeReceipt.enginePurgeStatus || '—' }} ·
            {{ $t('opsWave3.purge.errorCode') }} {{ purgeReceipt.errorCode || '—' }} ·
            {{ $t('opsWave3.purge.completedAt') }}
            {{ fmtTime(purgeReceipt.completedAt) }}
            <div v-if="purgeReceipt.forced && purgeReceipt.approvedAt">
              {{ $t('opsWave3.purge.requestedBy') }} {{ purgeReceipt.requestedBy }} ·
              {{ $t('opsWave3.purge.approvedBy') }} {{ purgeReceipt.approvedBy }} · {{ fmtTime(purgeReceipt.approvedAt) }} ·
              {{ $t('opsWave3.purge.reason') }} {{ purgeReceipt.exceptionReason }}
            </div>
          </div>
        </div>
      </template>
    </article>
  </div>
</template>

<style scoped>
.ops__quota-block {
  display: grid;
  gap: 10px;
}
.ops__gov-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--gs-fg-2);
}
.ops__subhead {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}
.ops__divider {
  margin: 4px 0;
  border: 0;
  border-top: 1px solid var(--gs-border);
}
.ops__warn-note {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--gs-warn-bg);
  color: var(--gs-warn-fg);
  font-size: 12.5px;
}
</style>
