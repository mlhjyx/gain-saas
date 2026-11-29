<script lang="ts" setup>
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { Input } from 'ant-design-vue';
import { formatMicrosCny } from '@gain-saas/shared';
import { loadLocaleMessages, type SupportedLanguagesType } from '@vben/locales';
import { preferences, updatePreferences } from '@vben/preferences';

import GsModal from '#/components/gainos/ui/gs-modal.vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

import OpsAgentsPanel from './components/ops-agents-panel.vue';
import OpsBillingReconciliationPanel from './components/ops-billing-reconciliation-panel.vue';
import OpsEvaluationPanel from './components/ops-evaluation-panel.vue';
import OpsProviderHealthPanel from './components/ops-provider-health-panel.vue';
import OpsWorkspaceGovernance from './components/ops-workspace-governance.vue';
import OpsWalletPanel from './components/ops-wallet-panel.vue';

defineOptions({ name: 'OpsConsole' });

type Row = Record<string, any>;

const route = useRoute();
const router = useRouter();

const authed = ref(false);
const checking = ref(true);
const loginEmail = ref('');
const loginPassword = ref('');
const loginError = ref('');
const loggingIn = ref(false);
const operator = ref<{ email: string } | null>(null);

const TABS = computed(() => [
  { key: 'overview', label: '概览' },
  { key: 'users', label: '用户' },
  { key: 'workspaces', label: '工作空间' },
  { key: 'cooperation-intents', label: '合作意向' },
  { key: 'providers', label: '数据源' },
  { key: 'provider-health', label: $t('opsWave3.tabs.providerHealth') },
  { key: 'ops-agents', label: $t('opsWave3.tabs.opsAgents') },
  { key: 'campaign-attribution', label: '战役归因' },
  { key: 'campaign-metrics', label: '战役指标' },
  { key: 'channels', label: '渠道数据源' },
  { key: 'sources', label: '监控源' },
  { key: 'wallet', label: '积分钱包' },
  { key: 'billing-reconciliation', label: $t('opsWave3.tabs.billingReconciliation') },
  { key: 'evaluation', label: $t('opsWave3.tabs.evaluation') },
  { key: 'budget', label: '预算' },
  { key: 'diagnostics', label: '诊断' },
  { key: 'schedules', label: '调度' },
  { key: 'revocations', label: '平台撤销' },
  { key: 'audit', label: '审计' },
]);
const VALID_TABS = new Set<string>([
  'overview',
  'users',
  'workspaces',
  'cooperation-intents',
  'providers',
  'provider-health',
  'ops-agents',
  'campaign-attribution',
  'campaign-metrics',
  'channels',
  'sources',
  'wallet',
  'billing-reconciliation',
  'evaluation',
  'budget',
  'diagnostics',
  'schedules',
  'revocations',
  'audit',
]);

async function toggleOpsLocale(): Promise<void> {
  const nextLocale: SupportedLanguagesType =
    preferences.app.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  await loadLocaleMessages(nextLocale);
  updatePreferences({ app: { locale: nextLocale } });
}
function tabFromRoute(): string {
  const raw = route.query.tab;
  const key = Array.isArray(raw) ? raw[0] : raw;
  return typeof key === 'string' && VALID_TABS.has(key) ? key : 'overview';
}
const active = ref<string>(tabFromRoute());

function confirmOpsAction(options: {
  title: string;
  content: string;
  okText?: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    feedback.confirm({
      title: options.title,
      content: options.content,
      okText: options.okText ?? '确认',
      cancelText: '取消',
      okType: options.danger ? 'danger' : 'primary',
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

const cancelRevocationModal = ref<{ id: string; scheduleId: string } | null>(null);
const cancelRevocationReason = ref('');
const cancelRevocationError = ref('');
const cancelRevocationOpen = computed({
  get: () => cancelRevocationModal.value !== null,
  set: (value: boolean) => {
    if (!value && !revocationBusy.value) {
      cancelRevocationModal.value = null;
      cancelRevocationReason.value = '';
      cancelRevocationError.value = '';
    }
  },
});
const loading = ref(false);
const error = ref('');
const notice = ref('');

const overview = ref<Row | null>(null);
const opsAlerts = ref<{
  status: 'OK' | 'WARN' | 'CRITICAL';
  checkedAt: string;
  counts: { critical: number; warn: number; ok: number };
  alerts: Array<{
    code: string;
    title: string;
    severity: 'OK' | 'WARN' | 'CRITICAL';
    summary: string;
    remediation: string;
  }>;
} | null>(null);
const providers = ref<Row[]>([]);
const sources = ref<Row[]>([]);
const budget = ref<{ accounts: Row[]; authorities: Row[] } | null>(null);
const workspaces = ref<Row[]>([]);
const workspaceOptions = computed(() =>
  workspaces.value
    .map((w) => ({
      id: String(w.id ?? ''),
      name: String(w.name ?? w.id ?? ''),
      status: typeof w.status === 'string' ? w.status : undefined,
    }))
    .filter((w) => Boolean(w.id)),
);
const users = ref<Row[]>([]);
const userQuery = ref('');
const userBusy = ref('');
const workspaceId = ref('');
const cooperationIntents = ref<Row[]>([]);
const cooperationTotal = ref(0);
const cooperationCounts = ref<{ NEW: number; CONTACTED: number; CLOSED: number }>({ NEW: 0, CONTACTED: 0, CLOSED: 0 });
const cooperationStatus = ref('');
const cooperationOffset = ref(0);
const COOPERATION_PAGE_SIZE = 50;
const cooperationBusy = ref('');
const cooperationNoteDrafts = ref<Record<string, string>>({});
const attributionRows = ref<Row[]>([]);
const campaignAttribution = ref<{
  funnel: Row;
  campaigns: Row[];
  reconciliation: { balanced: boolean; rows: Row[] };
} | null>(null);
const metricsWorkspaceId = ref('');
const campaignMetrics = ref<{
  approvals: { approved: number; declined: number; expired: number; pending: number; approvalRate: number | null };
  weekly: Row[];
  modification: { approvedPlans: number; meanDistance: number | null; zeroDistanceCount: number; perCampaign: Row[] };
  replans: { distribution: { rounds0: number; rounds1: number; rounds2: number; rounds3plus: number }; perCampaign: Row[] };
  cost: { status: string; source: string | null; costPerApprovedPlanMicros: number | null; reason?: string };
  replyMeetingRate: { status: string };
  window: { from: string; to: string };
} | null>(null);
const batchRows = ref<Row[]>([]);
const runs = ref<Row[]>([]);
const leads = ref<Row[]>([]);
const outbox = ref<Row[]>([]);
const auditEntries = ref<Row[]>([]);
const schedules = ref<Row[]>([]);
const scheduleWhitelist = ref<Array<{ type: string; label: string }>>([]);
const workflowRows = ref<Row[]>([]);
const workflowStatus = ref('');
const workflowLoading = ref(false);
const scheduleForm = ref({ scheduleId: '', workflowType: 'acquisitionSweepWorkflow', intervalMinutes: 60, note: '' });
const scheduleBusy = ref(false);
const revocationRows = ref<Row[]>([]);
const revocationPolicy = ref<Row[]>([]);
const revocationBusy = ref('');
const r4Flags = ref<{ triggerEnabled: boolean; autoConfirm: boolean }>({ triggerEnabled: false, autoConfirm: false });
const revocationForm = ref({ scheduleId: 'acq-sweep', reasonCode: 'OPERATOR_HOLD', note: '' });
const REVOCATION_REASONS = [
  { value: 'OPERATOR_HOLD', label: '运维停机（OPERATOR_HOLD）' },
  { value: 'SECURITY_RESPONSE', label: '安全响应（SECURITY_RESPONSE）' },
  { value: 'POLICY_DISABLED', label: '政策停用（POLICY_DISABLED）' },
] as const;
const REVOCATION_SCHEDULES = ['acq-sweep', 'intent-sweep', 'sanctions-refresh'] as const;
const sourceDetail = ref<{ source: Row; recentFetches: Row[] } | null>(null);
const fetchRows = ref<Row[]>([]);
const changeRows = ref<Row[]>([]);
const traceRows = ref<Row[]>([]);
const fetchStatus = ref('');
const changeType = ref('');
const traceStatus = ref('');
const sourceBusy = ref(false);
const sourceModal = ref<{ mode: 'create' | 'edit'; id?: string; sourceKey: string } | null>(null);
const sourceForm = ref({
  providerKey: '',
  sourceKey: '',
  label: '',
  region: '',
  seriesKey: '',
  sectorTags: '',
  cadenceMinutes: 0,
  configText: '{}',
});

const channelRows = ref<Row[]>([]);
const channelBusy = ref('');
const recordChannel = ref<Row | null>(null);
const recordRows = ref<Row[]>([]);
const recordCounts = ref<{ PENDING: number; APPROVED: number; REJECTED: number } | null>(null);
const recordStatusFilter = ref('');
const selectedRecordIds = ref<string[]>([]);
const recordsBusy = ref(false);
const reviewingRecords = ref(false);
const channelModal = ref<{ mode: 'create' | 'edit'; id?: string } | null>(null);
const channelForm = ref({
  name: '',
  mode: 'import',
  category: 'directory',
  status: 'DISABLED',
  license: '',
  tosUrl: '',
  robotsPolicy: '',
  owner: '',
  configText: '{}',
});
const CHANNEL_CATEGORIES = ['trade_fair', 'customs', 'association', 'directory', 'tender', 'other'] as const;
const CHANNEL_STATUSES = ['DISABLED', 'ENABLED', 'AUTO_DISABLED'] as const;

const activeLabel = computed(() => TABS.value.find((tab) => tab.key === active.value)?.label ?? '');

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

function fmt(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return new Date(value).toLocaleString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
function badgeClass(status: unknown): string {
  const value = String(status ?? '').toUpperCase();
  if (['ENABLED', 'ACTIVE', 'READY', 'SUCCEEDED', 'QUALIFIED', 'DONE', 'OK'].includes(value)) return 'is-ok';
  if (['DISABLED', 'PAUSED', 'ARCHIVED', 'FAILED', 'SUPPRESSED', 'ERROR', 'PARTIAL'].includes(value)) return 'is-warn';
  return 'is-muted';
}
function countOf(rows: Row[] | undefined): string {
  return rows?.map((row) => `${row.status ?? row.state ?? '—'} ${row.n}`).join(' · ') || '—';
}

async function loadOverview(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const [ov, alertsRes] = await Promise.all([
      api<Row>('/api/ops/overview'),
      api<NonNullable<typeof opsAlerts.value>>('/api/ops/alerts').catch(() => null),
    ]);
    overview.value = ov;
    opsAlerts.value =
      alertsRes &&
      Array.isArray(alertsRes.alerts) &&
      alertsRes.counts &&
      typeof alertsRes.counts.critical === 'number'
        ? alertsRes
        : null;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
async function loadProviders(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    providers.value = (await api<{ providers: Row[] }>('/api/ops/providers')).providers ?? [];
    // 数据源效能（Q33 PR-1）：工作空间维度漏斗，默认选第一个空间。
    if (workspaces.value.length === 0) {
      workspaces.value = (await api<{ workspaces: Row[] }>('/api/ops/workspaces')).workspaces ?? [];
    }
    if (!workspaceId.value && workspaces.value[0]) {
      workspaceId.value = String(workspaces.value[0].id);
    }
    await loadAttribution();
    await loadBatches();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
async function loadAttribution(): Promise<void> {
  if (!workspaceId.value) {
    attributionRows.value = [];
    return;
  }
  try {
    attributionRows.value =
      (
        await api<{ providers: Row[] }>(
          `/api/ops/workspaces/${workspaceId.value}/provider-attribution`,
        )
      ).providers ?? [];
  } catch (err) {
    attributionRows.value = [];
    error.value = err instanceof Error ? err.message : String(err);
  }
}
async function loadCampaignAttribution(): Promise<void> {
  if (workspaces.value.length === 0) {
    workspaces.value = (await api<{ workspaces: Row[] }>('/api/ops/workspaces')).workspaces ?? [];
  }
  if (!workspaceId.value && workspaces.value[0]) {
    workspaceId.value = String(workspaces.value[0].id);
  }
  if (!workspaceId.value) {
    campaignAttribution.value = null;
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    campaignAttribution.value = await api(
      `/api/ops/workspaces/${workspaceId.value}/attribution`,
    );
  } catch (err) {
    campaignAttribution.value = null;
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

/** 对账差异（µUSD，逐 campaign 求和绝对值后折算人民币 ¥）。 */
function reconciliationDiffLabel(balanced: boolean | undefined, rows: Row[] | undefined): string {
  if (balanced) return '台账对账 ✓';
  const diff = (rows ?? []).reduce((sum, row) => sum + Math.abs(Number(row.diffMicros ?? 0)), 0);
  return `台账差异 ${fmtCny(diff)}`;
}

function reconciliationFor(campaignId: unknown): Row | undefined {
  return campaignAttribution.value?.reconciliation.rows.find(
    (row) => String(row.campaignId) === String(campaignId),
  );
}

async function loadCampaignMetrics(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const query = metricsWorkspaceId.value ? `?workspaceId=${encodeURIComponent(metricsWorkspaceId.value)}` : '';
    campaignMetrics.value = await api(`/api/ops/campaign-metrics${query}`);
  } catch (err) {
    campaignMetrics.value = null;
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

function pctLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

function costPerApprovedLabel(cost: { status: string; costPerApprovedPlanMicros: number | null; reason?: string } | null): string {
  if (!cost) return '—';
  if (cost.status !== 'ok' || cost.costPerApprovedPlanMicros === null) {
    return cost.reason ? `待接线（${cost.reason}）` : '待接线';
  }
  return fmtCny(cost.costPerApprovedPlanMicros);
}

async function loadBatches(): Promise<void> {
  if (!workspaceId.value) {
    batchRows.value = [];
    return;
  }
  try {
    batchRows.value =
      (
        await api<{ batches: Row[] }>(
          `/api/ops/workspaces/${workspaceId.value}/candidate-batches`,
        )
      ).batches ?? [];
  } catch {
    batchRows.value = [];
  }
}
async function loadChannels(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const body = await api<{ channels: Row[] }>('/api/ops/channels');
    channelRows.value = body.channels ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

function openCreateChannel(): void {
  channelModal.value = { mode: 'create' };
  channelForm.value = {
    name: '', mode: 'import', category: 'directory', status: 'DISABLED',
    license: '', tosUrl: '', robotsPolicy: '', owner: '', configText: '{}',
  };
}

function openEditChannel(channel: Row): void {
  channelModal.value = { mode: 'edit', id: String(channel.id) };
  channelForm.value = {
    name: String(channel.name ?? ''),
    mode: String(channel.mode ?? 'import'),
    category: String(channel.category ?? 'directory'),
    status: String(channel.status ?? 'DISABLED'),
    license: String(channel.license ?? ''),
    tosUrl: String(channel.tosUrl ?? ''),
    robotsPolicy: String(channel.robotsPolicy ?? ''),
    owner: String(channel.owner ?? ''),
    configText: JSON.stringify(channel.config ?? {}, null, 2),
  };
}

function closeChannelModal(): void {
  channelModal.value = null;
}

async function saveChannel(): Promise<void> {
  if (!channelModal.value) return;
  const form = channelForm.value;
  let config: Record<string, unknown>;
  try {
    config = form.configText.trim() ? JSON.parse(form.configText) : {};
  } catch {
    error.value = '渠道配置必须是合法 JSON';
    return;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    error.value = '渠道配置必须是 JSON 对象';
    return;
  }
  channelBusy.value = 'save';
  error.value = '';
  try {
    if (channelModal.value.mode === 'create') {
      await api('/api/ops/channels', {
        method: 'POST',
        body: JSON.stringify({
          name: form.name.trim(),
          mode: form.mode,
          category: form.category,
          config,
          ...(form.license.trim() ? { license: form.license.trim() } : {}),
          ...(form.tosUrl.trim() ? { tosUrl: form.tosUrl.trim() } : {}),
          ...(form.robotsPolicy ? { robotsPolicy: form.robotsPolicy } : {}),
          ...(form.owner.trim() ? { owner: form.owner.trim() } : {}),
        }),
      });
      notice.value = `渠道 ${form.name.trim()} 已创建（DISABLED；登记许可+条款+robots 后方可启用）`;
    } else {
      await api(`/api/ops/channels/${channelModal.value.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: form.name.trim(),
          mode: form.mode,
          category: undefined,
          config,
          status: form.status,
          license: form.license.trim() || null,
          tosUrl: form.tosUrl.trim() || null,
          robotsPolicy: form.robotsPolicy || null,
          owner: form.owner.trim() || null,
        }),
      });
      notice.value = `渠道 ${form.name.trim()} 已更新`;
    }
    closeChannelModal();
    await loadChannels();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    channelBusy.value = '';
  }
}

async function fetchChannelRecords(channel: Row): Promise<void> {
  recordsBusy.value = true;
  error.value = '';
  try {
    const query = new URLSearchParams({ limit: '50' });
    if (recordStatusFilter.value) query.set('reviewStatus', recordStatusFilter.value);
    const body = await api<{
      data?: { records?: Row[]; counts?: { PENDING: number; APPROVED: number; REJECTED: number } };
      records?: Row[];
      counts?: { PENDING: number; APPROVED: number; REJECTED: number };
    }>(`/api/ops/channels/${channel.id}/records?${query.toString()}`);
    const payload = body?.data && typeof body.data === 'object' ? body.data : body;
    recordRows.value = Array.isArray(payload?.records) ? payload.records : [];
    recordCounts.value = payload?.counts ?? null;
    const validIds = new Set(recordRows.value.map((row) => String(row.id)));
    selectedRecordIds.value = selectedRecordIds.value.filter((id) => validIds.has(id));
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    recordRows.value = [];
    recordCounts.value = null;
  } finally {
    recordsBusy.value = false;
  }
}

async function openChannelRecords(channel: Row): Promise<void> {
  recordChannel.value = channel;
  recordRows.value = [];
  recordCounts.value = null;
  recordStatusFilter.value = 'PENDING';
  selectedRecordIds.value = [];
  await fetchChannelRecords(channel);
}

function closeChannelRecords(): void {
  recordChannel.value = null;
  recordRows.value = [];
  recordCounts.value = null;
  selectedRecordIds.value = [];
}

const allRecordsSelected = computed(
  () =>
    recordRows.value.length > 0 &&
    recordRows.value.every((row) => selectedRecordIds.value.includes(String(row.id))),
);

function toggleRecordSelection(recordId: string): void {
  selectedRecordIds.value = selectedRecordIds.value.includes(recordId)
    ? selectedRecordIds.value.filter((id) => id !== recordId)
    : [...selectedRecordIds.value, recordId];
}

function toggleAllRecordsSelection(): void {
  if (allRecordsSelected.value) {
    selectedRecordIds.value = [];
  } else {
    selectedRecordIds.value = recordRows.value.map((row) => String(row.id));
  }
}

function recordReviewStatusLabel(status: unknown): string {
  const value = String(status ?? 'PENDING').toUpperCase();
  if (value === 'APPROVED') return '已通过';
  if (value === 'REJECTED') return '已拒绝';
  return '待审核';
}

function recordReviewBadgeClass(status: unknown): string {
  const value = String(status ?? 'PENDING').toUpperCase();
  if (value === 'APPROVED') return 'is-ok';
  if (value === 'REJECTED') return 'is-bad';
  return 'is-warn';
}

async function submitRecordReview(
  verdict: 'APPROVED' | 'REJECTED',
  targetIds?: string[],
): Promise<void> {
  if (!recordChannel.value || reviewingRecords.value) return;
  const ids = [...new Set(targetIds ?? selectedRecordIds.value)];
  if (ids.length === 0) return;
  const actionLabel = verdict === 'APPROVED' ? '通过' : '拒绝';
  const ok = await confirmOpsAction({
    title: `批量${actionLabel}渠道记录`,
    content:
      verdict === 'REJECTED'
        ? `确认拒绝所选 ${ids.length} 条记录？当渠道已抽检 ≥20 条且拒绝率超过 20% 时，渠道将自动停用。`
        : `确认通过所选 ${ids.length} 条记录？通过后可进入绿色共享事实投影。`,
    okText: `确认${actionLabel}`,
    danger: verdict === 'REJECTED',
  });
  if (!ok) return;

  const rowById = new Map(recordRows.value.map((row) => [String(row.id), row]));
  const hashEntries: Array<[string, string]> = [];
  let allHaveValidHash = true;
  for (const id of ids) {
    const hash = rowById.get(id)?.contentHash;
    if (typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash)) {
      hashEntries.push([id, hash]);
    } else {
      allHaveValidHash = false;
      break;
    }
  }

  reviewingRecords.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await api<{
      data?: { reviewed?: number; autoDisabled?: boolean; counts?: { PENDING: number; APPROVED: number; REJECTED: number } };
    }>(`/api/ops/channels/${recordChannel.value.id}/records/review`, {
      method: 'POST',
      body: JSON.stringify({
        recordIds: ids,
        verdict,
        ...(allHaveValidHash && hashEntries.length === ids.length
          ? { expectedContentHashes: Object.fromEntries(hashEntries) }
          : {}),
      }),
    });
    const reviewed = res?.data?.reviewed ?? ids.length;
    const autoDisabled = Boolean(res?.data?.autoDisabled);
    notice.value = autoDisabled
      ? `已${actionLabel} ${reviewed} 条记录；拒绝率超过 20%，渠道 ${recordChannel.value.name} 已自动停用`
      : `已${actionLabel} ${reviewed} 条记录`;
    selectedRecordIds.value = selectedRecordIds.value.filter((id) => !ids.includes(id));
    await Promise.all([fetchChannelRecords(recordChannel.value), loadChannels()]);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    reviewingRecords.value = false;
  }
}

async function previewChannel(channel: Row): Promise<void> {
  channelBusy.value = String(channel.id);
  error.value = '';
  try {
    await api(`/api/ops/channels/${channel.id}/preview`, { method: 'POST', body: '{}' });
    notice.value = `渠道 ${channel.name} 试跑已受理`;
    await loadChannels();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    channelBusy.value = '';
  }
}

async function runChannel(channel: Row): Promise<void> {
  const ok = await confirmOpsAction({
    title: '立即运行平台渠道',
    content: `立即运行渠道 ${channel.name}？运行受平台抓取预算上限约束（单轮页数/单渠道日配额）。`,
    okText: '立即运行',
  });
  if (!ok) return;
  channelBusy.value = String(channel.id);
  error.value = '';
  try {
    await api(`/api/ops/channels/${channel.id}/run`, { method: 'POST', body: '{}' });
    notice.value = `渠道 ${channel.name} 运行已受理`;
    await loadChannels();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    channelBusy.value = '';
  }
}

async function loadSources(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    sources.value = (await api<{ sources: Row[] }>('/api/ops/sources')).sources ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
async function loadBudget(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    budget.value = (await api<{ data: { accounts: Row[]; authorities: Row[] } }>('/api/ops/budget')).data;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
const workspaceBusy = ref('');
const selectedGovWorkspaceId = ref('');

async function loadWorkspaceAdmin(): Promise<void> {
  try {
    workspaces.value = (await api<{ workspaces: Row[] }>('/api/ops/workspaces')).workspaces ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

async function handleWorkspaceStatus(workspace: Row, event: Event): Promise<void> {
  const select = event.target as HTMLSelectElement;
  const status = select.value;
  if (status === workspace.status) return;
  const ok = await confirmOpsAction({
    title: '变更工作空间状态',
    content: `确认把工作空间「${workspace.name || workspace.id}」改为 ${status}？停用/归档后该空间全部请求会被拒绝（数据保留，可改回 ACTIVE 恢复）。`,
    okText: '确认变更',
    danger: status !== 'ACTIVE',
  });
  if (!ok) {
    select.value = String(workspace.status ?? 'ACTIVE');
    return;
  }
  workspaceBusy.value = String(workspace.id);
  try {
    await api(`/api/ops/workspaces/${workspace.id}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
    notice.value = '工作空间状态已更新';
    await loadWorkspaceAdmin();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    workspaceBusy.value = '';
  }
}

async function loadWorkspaces(): Promise<void> {
  try {
    workspaces.value = (await api<{ workspaces: Row[] }>('/api/ops/workspaces')).workspaces ?? [];
    const first = workspaces.value[0];
    if (!workspaceId.value && first) {
      workspaceId.value = String(first.id);
      await loadDiagnostics();
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
async function loadDiagnostics(): Promise<void> {
  if (!workspaceId.value) return;
  loading.value = true;
  error.value = '';
  try {
    const traceQuery = new URLSearchParams({ limit: '100' });
    if (traceStatus.value) traceQuery.set('status', traceStatus.value);
    const [runRes, leadRes, outboxRes, traceRes] = await Promise.all([
      api<{ runs: Row[] }>(`/api/ops/workspaces/${workspaceId.value}/runs`),
      api<{ leads: Row[] }>(`/api/ops/workspaces/${workspaceId.value}/leads`),
      api<{ outbox: Row[] }>(`/api/ops/workspaces/${workspaceId.value}/outbox`),
      api<{ traces: Row[] }>(`/api/ops/workspaces/${workspaceId.value}/traces?${traceQuery.toString()}`),
    ]);
    runs.value = runRes.runs ?? [];
    leads.value = leadRes.leads ?? [];
    outbox.value = outboxRes.outbox ?? [];
    traceRows.value = traceRes.traces ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
async function loadGlobalDiagnostics(): Promise<void> {
  error.value = '';
  try {
    const fetchQuery = new URLSearchParams({ limit: '100' });
    if (fetchStatus.value) fetchQuery.set('status', fetchStatus.value);
    const changeQuery = new URLSearchParams({ limit: '100' });
    if (changeType.value) changeQuery.set('type', changeType.value);
    const [fetchRes, changeRes] = await Promise.all([
      api<{ fetches: Row[] }>(`/api/ops/fetches?${fetchQuery.toString()}`),
      api<{ changes: Row[] }>(`/api/ops/changes?${changeQuery.toString()}`),
    ]);
    fetchRows.value = fetchRes.fetches ?? [];
    changeRows.value = changeRes.changes ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
async function loadUsers(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const q = userQuery.value.trim();
    users.value = (await api<{ users: Row[] }>(`/api/ops/users${q ? `?q=${encodeURIComponent(q)}` : ''}`)).users ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

async function toggleUser(user: Row): Promise<void> {
  const next = user.status === 'active' ? 'disabled' : 'active';
  const action = next === 'disabled' ? '停用' : '启用';
  const ok = await confirmOpsAction({
    title: `${action}用户`,
    content: `确认${action}用户 ${user.email}？${next === 'disabled' ? '停用后该用户的会话会立即失效。' : ''}`,
    okText: `确认${action}`,
    danger: next === 'disabled',
  });
  if (!ok) return;
  userBusy.value = String(user.id);
  error.value = '';
  notice.value = '';
  try {
    await api(`/api/ops/users/${user.id}/status`, {
      method: 'POST',
      body: JSON.stringify({ status: next }),
    });
    notice.value = `已${action} ${user.email}`;
    await loadUsers();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    userBusy.value = '';
  }
}

async function loadCooperationIntents(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const params = new URLSearchParams();
    if (cooperationStatus.value) params.set('status', cooperationStatus.value);
    params.set('limit', String(COOPERATION_PAGE_SIZE));
    params.set('offset', String(cooperationOffset.value));
    const query = `?${params.toString()}`;
    const body = await api<{
      intents: Row[];
      total: number;
      counts: { NEW: number; CONTACTED: number; CLOSED: number };
    }>(`/api/ops/cooperation-intents${query}`);
    cooperationIntents.value = body.intents ?? [];
    cooperationTotal.value = body.total ?? 0;
    cooperationCounts.value = body.counts ?? { NEW: 0, CONTACTED: 0, CLOSED: 0 };
    for (const intent of cooperationIntents.value) {
      if (cooperationNoteDrafts.value[intent.id] === undefined) {
        cooperationNoteDrafts.value[intent.id] = intent.note ?? '';
      }
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

function changeCooperationFilter(): void {
  cooperationOffset.value = 0;
  void loadCooperationIntents();
}

function cooperationPage(delta: number): void {
  cooperationOffset.value = Math.max(0, cooperationOffset.value + delta * COOPERATION_PAGE_SIZE);
  void loadCooperationIntents();
}

async function updateCooperationIntent(row: Row, patch: { status?: string; note?: string }): Promise<void> {
  cooperationBusy.value = String(row.id);
  error.value = '';
  notice.value = '';
  try {
    await api(`/api/ops/cooperation-intents/${row.id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    notice.value = `已更新 ${row.name} 的合作意向`;
    await loadCooperationIntents();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    cooperationBusy.value = '';
  }
}

function saveCooperationNote(row: Row): void {
  const draft = (cooperationNoteDrafts.value[row.id] ?? '').trim();
  if (draft === (row.note ?? '')) return;
  void updateCooperationIntent(row, { note: draft });
}

function cooperationStatusLabel(status: unknown): string {
  if (status === 'CONTACTED') return '已联系';
  if (status === 'CLOSED') return '已关闭';
  return '新提交';
}

function cooperationStatusClass(status: unknown): string {
  if (status === 'CONTACTED') return 'is-ok';
  if (status === 'CLOSED') return 'is-muted';
  return 'is-warn';
}

async function loadAudit(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    auditEntries.value = (await api<{ entries: Row[] }>('/api/ops/audit?limit=100')).entries ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
async function loadSchedules(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const res = await api<{ schedules: Row[]; workflowWhitelist: Array<{ type: string; label: string }> }>('/api/ops/schedules');
    schedules.value = res.schedules ?? [];
    scheduleWhitelist.value = res.workflowWhitelist ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
  await loadWorkflows();
}
async function loadWorkflows(): Promise<void> {
  workflowLoading.value = true;
  try {
    const query = new URLSearchParams({ limit: '50' });
    if (workflowStatus.value) query.set('status', workflowStatus.value);
    workflowRows.value = (await api<{ workflows: Row[] }>(`/api/ops/workflows?${query.toString()}`)).workflows ?? [];
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    workflowLoading.value = false;
  }
}
async function scheduleAction(id: string, action: 'pause' | 'unpause' | 'trigger' | 'delete'): Promise<void> {
  const labels: Record<string, string> = { pause: '暂停', unpause: '恢复', trigger: '立即触发', delete: '删除' };
  const ok = await confirmOpsAction({
    title: `${labels[action]} schedule`,
    content: `确认${labels[action]} schedule ${id}？`,
    okText: `确认${labels[action]}`,
    danger: action === 'delete' || action === 'pause',
  });
  if (!ok) return;
  scheduleBusy.value = true;
  error.value = '';
  try {
    if (action === 'delete') {
      await api(`/api/ops/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } else {
      await api(`/api/ops/schedules/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' });
    }
    notice.value = `schedule ${id} 已${labels[action]}`;
    await loadSchedules();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    scheduleBusy.value = false;
  }
}
async function createSchedule(): Promise<void> {
  const form = scheduleForm.value;
  if (!form.scheduleId.trim()) {
    error.value = '请填写 schedule id';
    return;
  }
  const ok = await confirmOpsAction({
    title: '创建 schedule',
    content: `创建 schedule ${form.scheduleId}（${form.workflowType}，每 ${form.intervalMinutes} 分钟）？`,
    okText: '确认创建',
  });
  if (!ok) return;
  scheduleBusy.value = true;
  error.value = '';
  try {
    await api('/api/ops/schedules', { method: 'POST', body: JSON.stringify(form) });
    notice.value = `schedule ${form.scheduleId} 已创建`;
    scheduleForm.value = { scheduleId: '', workflowType: form.workflowType, intervalMinutes: 60, note: '' };
    await loadSchedules();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    scheduleBusy.value = false;
  }
}

async function loadRevocations(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const [list, policy] = await Promise.all([
      api<{ requests: Row[] }>('/api/ops/r4/revocations'),
      api<{ states: Row[]; triggerEnabled?: boolean; autoConfirm?: boolean }>('/api/ops/r4/policy-state'),
    ]);
    revocationRows.value = list.requests ?? [];
    revocationPolicy.value = policy.states ?? [];
    r4Flags.value = {
      triggerEnabled: policy.triggerEnabled ?? false,
      autoConfirm: policy.autoConfirm ?? false,
    };
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

/** 撤销请求状态 → 中文标签;原码保留在徽标 title/次要行,便于对审计。 */
const REVOCATION_STATE_LABELS: Record<string, string> = {
  ACKED: '已生效',
  PENDING_CONFIRMATION: '待确认',
  PENDING: '待投递',
  BLOCKED: '投递受阻',
  STORED_STATE_CONFLICT: '状态冲突',
  NO_LIVE_TARGET: '无生效授权',
  CANCELLED: '已取消',
};
const REVOCATION_SOURCE_LABELS: Record<string, string> = {
  POLICY_STATE: '政策停用',
  BINDING_REVOKED: '绑定撤销',
  OPERATOR: '运维手动',
};
function revocationStateLabel(state: unknown): string {
  const key = String(state ?? '');
  return REVOCATION_STATE_LABELS[key] ?? key;
}
function revocationSourceLabel(source: unknown): string {
  const key = String(source ?? '');
  return REVOCATION_SOURCE_LABELS[key] ?? key;
}
function reasonLabel(code: unknown): string {
  const key = String(code ?? '');
  return REVOCATION_REASONS.find((item) => item.value === key)?.label ?? key;
}

function revocationBadge(state: unknown): string {
  switch (String(state ?? '')) {
    case 'ACKED': return 'is-ok';
    case 'PENDING_CONFIRMATION':
    case 'PENDING': return 'is-warn';
    case 'BLOCKED':
    case 'STORED_STATE_CONFLICT': return 'is-bad';
    default: return 'is-muted'; // NO_LIVE_TARGET / CANCELLED 是已解决的终态,不是故障
  }
}

/** 最近一次投递尝试的摘要;attempts 由接口按 ordinal 倒序带 3 条。 */
function latestAttempt(row: Row): Row | null {
  const attempts = Array.isArray(row.attempts) ? (row.attempts as Row[]) : [];
  return attempts[0] ?? null;
}
function attemptSummary(attempt: Row | null): string {
  if (!attempt) return '—';
  const outcome = attempt.outcome ? String(attempt.outcome) : '无结果';
  const at = attempt.createdAt ? fmt(attempt.createdAt) : '';
  return `#${attempt.ordinal} ${outcome}${at ? ` · ${at}` : ''}`;
}

/** 底层微美元字段 → 可读人民币（¥）金额；引擎 cap/cost 字段以 microusd 计。 */
function fmtCny(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return formatMicrosCny(n);
}

async function createRevocation(): Promise<void> {
  const form = revocationForm.value;
  const reason = REVOCATION_REASONS.find((item) => item.value === form.reasonCode)?.label ?? form.reasonCode;
  const confirmed = await confirmOpsAction({
    title: '发起平台撤销',
    content:
      `确认对 ${form.scheduleId} 发起平台撤销（${reason}）？`
      + '影响：关闭该 schedule 的整个出网围栏，所有在途出网立即被阻断；这不是暂停，'
      + '且当前没有产品化的重开路径，恢复需要受审计的重开流程。操作会记入审计。',
    okText: '确认发起撤销',
    danger: true,
  });
  if (!confirmed) return;
  revocationBusy.value = 'create';
  error.value = '';
  try {
    await api('/api/ops/r4/revocations', { method: 'POST', body: JSON.stringify(form) });
    notice.value = `${form.scheduleId} 的撤销请求已进入队列（若已有未结请求则复用该请求）`;
    revocationForm.value = { ...form, note: '' };
    await loadRevocations();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    revocationBusy.value = '';
  }
}

async function confirmRevocation(id: string, scheduleId: string): Promise<void> {
  const confirmed = await confirmOpsAction({
    title: '确认投递撤销请求',
    content: `确认投递 ${scheduleId} 的撤销请求？投递后 fence 会立刻生效且当前不可重开。`,
    okText: '确认投递',
    danger: true,
  });
  if (!confirmed) return;
  revocationBusy.value = id;
  error.value = '';
  try {
    await api(`/api/ops/r4/revocations/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: '{}' });
    notice.value = '撤销请求已确认，进入投递';
    await loadRevocations();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    revocationBusy.value = '';
  }
}

function openCancelRevocation(id: string, scheduleId: string): void {
  cancelRevocationModal.value = { id, scheduleId };
  cancelRevocationReason.value = '';
  cancelRevocationError.value = '';
}

function closeCancelRevocation(): void {
  if (revocationBusy.value) return;
  cancelRevocationModal.value = null;
  cancelRevocationReason.value = '';
  cancelRevocationError.value = '';
}

async function submitCancelRevocation(): Promise<void> {
  const target = cancelRevocationModal.value;
  if (!target || revocationBusy.value) return;
  const reason = cancelRevocationReason.value.trim();
  if (!reason) {
    cancelRevocationError.value = '请填写取消原因（必填，会记入运营审计）';
    return;
  }
  revocationBusy.value = target.id;
  cancelRevocationError.value = '';
  error.value = '';
  try {
    await api(`/api/ops/r4/revocations/${encodeURIComponent(target.id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
    cancelRevocationModal.value = null;
    cancelRevocationReason.value = '';
    notice.value = '撤销请求已取消';
    await loadRevocations();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    cancelRevocationError.value = msg;
    error.value = msg;
  } finally {
    revocationBusy.value = '';
  }
}

async function switchTab(tab: string, syncUrl = true): Promise<void> {
  const normalized = VALID_TABS.has(tab) ? tab : 'overview';
  active.value = normalized;
  error.value = '';
  notice.value = '';
  if (syncUrl && route.query.tab !== normalized) {
    void router.replace({ query: { ...route.query, tab: normalized } });
  }
  if (normalized === 'overview') await loadOverview();
  if (normalized === 'users') await loadUsers();
  if (normalized === 'workspaces') await loadWorkspaceAdmin();
  if (normalized === 'cooperation-intents') await loadCooperationIntents();
  if (normalized === 'providers') await loadProviders();
  if (normalized === 'campaign-attribution') await loadCampaignAttribution();
  if (normalized === 'campaign-metrics') await loadCampaignMetrics();
  if (normalized === 'channels') await loadChannels();
  if (normalized === 'sources') await loadSources();
  if (
    normalized === 'provider-health' ||
    normalized === 'billing-reconciliation' ||
    normalized === 'evaluation'
  ) {
    if (workspaces.value.length === 0) await loadWorkspaces();
  }
  if (normalized === 'budget') await loadBudget();
  if (normalized === 'diagnostics') await Promise.all([loadWorkspaces(), loadGlobalDiagnostics()]);
  if (normalized === 'schedules') await loadSchedules();
  if (normalized === 'revocations') await loadRevocations();
  if (normalized === 'audit') await loadAudit();
}

watch(
  () => route.query.tab,
  () => {
    const nextTab = tabFromRoute();
    if (authed.value && nextTab !== active.value) {
      void switchTab(nextTab, false);
    } else if (!authed.value) {
      active.value = nextTab;
    }
  },
);

async function checkSession(): Promise<void> {
  try {
    const res = await api<{ data: { user: { email: string } } }>('/api/ops/auth/session');
    operator.value = res.data.user;
    authed.value = true;
    await switchTab(tabFromRoute(), false);
  } catch {
    authed.value = false;
  } finally {
    checking.value = false;
  }
}

async function login(): Promise<void> {
  loggingIn.value = true;
  loginError.value = '';
  try {
    const res = await api<{ data: { user: { email: string } } }>('/api/ops/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: loginEmail.value.trim(), password: loginPassword.value }),
    });
    operator.value = res.data.user;
    authed.value = true;
    loginPassword.value = '';
    await switchTab(tabFromRoute(), false);
  } catch (err) {
    loginError.value = err instanceof Error ? err.message : String(err);
  } finally {
    loggingIn.value = false;
  }
}

async function logout(): Promise<void> {
  await fetch('/api/ops/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => undefined);
  authed.value = false;
  operator.value = null;
  overview.value = null;
}

async function toggleProvider(provider: Row): Promise<void> {
  const next = String(provider.status) === 'ENABLED' ? 'DISABLED' : 'ENABLED';
  const ok = await confirmOpsAction({
    title: '切换数据源状态',
    content: `确认把数据源 ${provider.key} 置为 ${next}？这会立即影响新 run 的调用。`,
    okText: `置为 ${next}`,
    danger: next === 'DISABLED',
  });
  if (!ok) return;
  try {
    await api(`/api/ops/providers/${encodeURIComponent(String(provider.key))}/status`, {
      method: 'POST',
      body: JSON.stringify({ status: next }),
    });
    notice.value = `数据源 ${provider.key} 已改为 ${next}`;
    await loadProviders();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
async function acquireNow(source: Row): Promise<void> {
  const ok = await confirmOpsAction({
    title: '立即抓取监控源',
    content: `立即抓取 ${source.source_key}？实际抓取仍由 ACQ_SWEEP 调度执行。`,
    okText: '立即抓取',
  });
  if (!ok) return;
  try {
    await api(`/api/ops/sources/${source.id}/acquire-now`, { method: 'POST', body: '{}' });
    notice.value = '已置为立即到期;等待 ACQ_SWEEP 调度';
    await loadSources();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
async function setSourceStatus(source: Row, status: string, selectEl?: HTMLSelectElement): Promise<void> {
  const ok = await confirmOpsAction({
    title: '变更监控源状态',
    content: `把源 ${source.source_key} 置为 ${status}？`,
    okText: `置为 ${status}`,
    danger: status !== 'ACTIVE',
  });
  if (!ok) {
    if (selectEl) selectEl.value = String(source.status ?? 'ACTIVE');
    return;
  }
  try {
    await api(`/api/ops/sources/${source.id}/status`, { method: 'POST', body: JSON.stringify({ status }) });
    notice.value = `源 ${source.source_key} 已改为 ${status}`;
    await loadSources();
  } catch (err) {
    if (selectEl) selectEl.value = String(source.status ?? 'ACTIVE');
    error.value = err instanceof Error ? err.message : String(err);
  }
}
function handleSourceStatus(source: Row, event: Event): void {
  const selectEl = event.target as HTMLSelectElement;
  void setSourceStatus(source, selectEl.value, selectEl);
}
function closeSourceDetail(): void {
  sourceDetail.value = null;
}
async function deleteSource(source: Row): Promise<void> {
  const ok = await confirmOpsAction({
    title: '删除监控源',
    content: `删除源 ${source.source_key}？只有从未抓取过的源可删。`,
    okText: '确认删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/ops/sources/${source.id}`, { method: 'DELETE' });
    notice.value = `源 ${source.source_key} 已删除`;
    await loadSources();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
async function openSource(source: Row): Promise<void> {
  try {
    sourceDetail.value = await api<{ source: Row; recentFetches: Row[] }>(`/api/ops/sources/${source.id}`);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
function openCreateSource(): void {
  sourceModal.value = { mode: 'create', sourceKey: '' };
  sourceForm.value = {
    providerKey: '',
    sourceKey: '',
    label: '',
    region: '',
    seriesKey: '',
    sectorTags: '',
    cadenceMinutes: 0,
    configText: '{}',
  };
}
function openEditSource(source: Row): void {
  sourceModal.value = { mode: 'edit', id: String(source.id), sourceKey: String(source.source_key) };
  sourceForm.value = {
    providerKey: String(source.provider_key ?? ''),
    sourceKey: String(source.source_key ?? ''),
    label: String(source.label ?? ''),
    region: String(source.region ?? ''),
    seriesKey: String(source.series_key ?? ''),
    sectorTags: Array.isArray(source.sector_tags) ? source.sector_tags.join(', ') : '',
    cadenceMinutes: Number(source.cadence?.everyMs ?? 0) / 60_000,
    configText: JSON.stringify(source.config ?? {}, null, 2),
  };
}
function closeSourceModal(): void {
  sourceModal.value = null;
}
async function saveSource(): Promise<void> {
  if (!sourceModal.value) return;
  const form = sourceForm.value;
  let config: Record<string, unknown>;
  try {
    config = form.configText.trim() ? JSON.parse(form.configText) : {};
  } catch {
    error.value = 'config 必须是合法 JSON';
    return;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    error.value = 'config 必须是 JSON 对象';
    return;
  }
  const sectorTags = form.sectorTags
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const cadence = form.cadenceMinutes > 0 ? { kind: 'fixed', everyMs: Math.round(form.cadenceMinutes * 60_000) } : null;
  sourceBusy.value = true;
  error.value = '';
  try {
    if (sourceModal.value.mode === 'create') {
      await api('/api/ops/sources', {
        method: 'POST',
        body: JSON.stringify({
          providerKey: form.providerKey.trim(),
          sourceKey: form.sourceKey.trim(),
          label: form.label.trim(),
          config,
          sectorTags: sectorTags.length > 0 ? sectorTags : undefined,
          region: form.region.trim() || undefined,
          seriesKey: form.seriesKey.trim() || undefined,
          cadence: cadence ?? undefined,
        }),
      });
      notice.value = `源 ${form.sourceKey} 已创建(ACTIVE);置 next_fetch_at 后由 ACQ_SWEEP 抓取`;
    } else {
      await api(`/api/ops/sources/${sourceModal.value.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          label: form.label.trim(),
          config,
          sectorTags,
          region: form.region.trim() || null,
          seriesKey: form.seriesKey.trim() || null,
          cadence,
        }),
      });
      notice.value = `源 ${form.sourceKey} 已更新`;
    }
    sourceModal.value = null;
    await loadSources();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    sourceBusy.value = false;
  }
}
function downloadExport(path: string): void {
  const link = document.createElement('a');
  link.href = path;
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
}
function exportFetchesCsv(): void {
  downloadExport(fetchStatus.value ? `/api/ops/export/fetches?status=${fetchStatus.value}` : '/api/ops/export/fetches');
}
function exportLeadsCsv(): void {
  downloadExport(`/api/ops/export/leads?workspaceId=${workspaceId.value}`);
}

onMounted(checkSession);
</script>

<template>
  <!-- terms-lint-disable-file: 运营台是平台运营者的技术工作面（设计 §3.9：零术语红线只约束租户界面），保留 run/枚举原文便于排障 -->
  <div class="ops">
    <div v-if="checking" class="ops__state">检查运营会话…</div>

    <div v-else-if="!authed" class="ops__login">
      <section class="ops__brand">
        <span class="ops__mark">◎</span>
        <h1>GainOS 运营台</h1>
        <p>平台运营域:引擎健康、数据源 Kill Switch、监控源、预算与跨租户诊断。与租户工作空间完全隔离。</p>
        <ul>
          <li>独立登录域与 cookie</li>
          <li>写操作走白名单 + 全量审计</li>
          <li>高危动作二次确认</li>
        </ul>
      </section>
      <form class="ops__login-card" @submit.prevent="login">
        <h2>运营登录</h2>
        <p>使用运营账号,不是租户账号。</p>
        <label><span>邮箱</span><input v-model="loginEmail" type="email" autocomplete="username" placeholder="ops@gainos.local" /></label>
        <label><span>密码</span><input v-model="loginPassword" type="password" autocomplete="current-password" placeholder="至少 10 位" /></label>
        <p v-if="loginError" class="ops__error">{{ loginError }}</p>
        <button type="submit" :disabled="loggingIn">{{ loggingIn ? '登录中…' : '登录' }}</button>
      </form>
    </div>

    <template v-else>
      <header class="ops__header">
        <div class="ops__brand-inline"><span class="ops__mark">◎</span><strong>GainOS 运营台</strong><span class="ops__tag">Operator</span></div>
        <div class="ops__operator">
          <button type="button" data-gs="ops-locale-toggle" @click="toggleOpsLocale">
            {{ preferences.app.locale === 'zh-CN' ? 'EN' : '中文' }}
          </button>
          <span>{{ operator?.email }}</span>
          <button type="button" @click="logout">退出</button>
        </div>
      </header>
      <div class="ops__body">
        <aside class="ops__nav">
          <button v-for="tab in TABS" :key="tab.key" type="button" :class="{ 'is-active': active === tab.key }" @click="switchTab(tab.key)">{{ tab.label }}</button>
        </aside>
        <main class="ops__main">
          <header class="ops__main-head">
            <div><span class="ops__kicker">运营域</span><h2>{{ activeLabel }}</h2></div>
            <button type="button" class="ops__refresh" @click="switchTab(active)">刷新</button>
          </header>
          <p v-if="notice" class="ops__notice">{{ notice }}</p>
          <p v-if="error" class="ops__error" role="alert">{{ error }}</p>
          <p v-if="loading" class="ops__muted">加载中…</p>

          <section v-if="active === 'overview' && overview" class="ops__grid">
            <article v-if="opsAlerts && opsAlerts.counts && opsAlerts.alerts.length > 0" class="ops__card ops__card--wide">
              <h3>
                自动运维告警（5 项核心红线）
                <span
                  class="ops__pill"
                  :class="opsAlerts.status === 'OK' ? 'is-ok' : opsAlerts.status === 'WARN' ? 'is-warn' : 'is-bad'"
                >
                  {{ opsAlerts.status === 'OK' ? '全部正常' : `严重 ${opsAlerts.counts.critical} · 预警 ${opsAlerts.counts.warn}` }}
                </span>
              </h3>
              <ul class="ops__list">
                <li v-for="item in opsAlerts.alerts" :key="item.code">
                  <span
                    class="ops__pill"
                    :class="item.severity === 'OK' ? 'is-ok' : item.severity === 'WARN' ? 'is-warn' : 'is-bad'"
                  >{{ item.severity === 'OK' ? '正常' : item.severity === 'WARN' ? '预警' : '严重' }}</span>
                  <strong>{{ item.title }}</strong>：{{ item.summary }}
                  <span v-if="item.severity !== 'OK'" class="ops__muted">（处置：{{ item.remediation }}）</span>
                </li>
              </ul>
            </article>
            <article class="ops__card">
              <h3>引擎</h3>
              <p :class="overview.engine?.ready ? 'ops__ok' : 'ops__warn'">{{ overview.engine?.ready ? 'ready' : 'not ready' }}</p>
              <p class="ops__muted">HTTP {{ fmt(overview.engine?.httpStatus) }} · DB {{ overview.db?.ok ? 'ok' : 'failed' }}</p>
              <ul v-if="overview.engine?.failedComponents?.length" class="ops__list">
                <li v-for="item in overview.engine.failedComponents" :key="item.name">{{ item.name }}: {{ item.status }}</li>
              </ul>
            </article>
            <article class="ops__card">
              <h3>Schema 探针</h3>
              <p :class="overview.probe?.ok ? 'ops__ok' : 'ops__warn'">{{ overview.probe?.ok ? 'ok' : '漂移' }}</p>
              <ul v-if="overview.probe?.missing?.length" class="ops__list"><li v-for="item in overview.probe.missing" :key="item">{{ item }}</li></ul>
            </article>
            <article class="ops__card">
              <h3>数据源</h3>
              <p>{{ countOf(overview.providersByStatus) }}</p>
              <h3>监控源</h3>
              <p>{{ countOf(overview.sourcesByStatus) }}</p>
              <p class="ops__muted">到期源 {{ overview.dueSources }}</p>
            </article>
            <article class="ops__card">
              <h3>红灯</h3>
              <p>死信投递:{{ overview.redLights?.deadDeliveries === -1 ? '暂不可用' : fmt(overview.redLights?.deadDeliveries) }}</p>
              <p>预算耗尽账户:{{ fmt(overview.redLights?.exhaustedBudgetAccounts) }}</p>
              <p>未结平台撤销:{{ fmt(overview.redLights?.r4?.openRevocations) }}</p>
              <p>投递结果未知:{{ fmt(overview.redLights?.r4?.deliveryUnknown) }}</p>
              <p>平台授权轮次耗尽:{{ fmt(overview.redLights?.r4?.platformExhaustedAuthorities) }}</p>
              <p class="ops__muted">Temporal:{{ overview.redLights?.temporal?.reachable ? '可达' : '不可达' }}</p>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>近 24 小时抓取</h3>
              <p>{{ countOf(overview.fetchStats24h) }}</p>
              <h3>失败抓取</h3>
              <ul v-if="overview.failedFetches?.length" class="ops__list">
                <li v-for="item in overview.failedFetches" :key="item.id">{{ item.source_key }} · {{ fmt(item.started_at) }} · {{ item.error }}</li>
              </ul>
              <p v-else class="ops__muted">无</p>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>制裁名单 / 进程租约</h3>
              <ul class="ops__list">
                <li v-for="item in overview.sanctions" :key="item.key">{{ item.key }} · {{ item.status }} · {{ fmt(item.last_refreshed_at) }}</li>
                <li v-for="item in overview.leases" :key="`lease-${item.role}`">lease {{ item.role }} · {{ item.state }} · {{ fmt(item.last_seen_at) }}</li>
              </ul>
            </article>
          </section>

          <section v-else-if="active === 'users'" class="ops__stack">
            <div class="ops__toolbar">
              <h3>注册用户</h3>
              <input v-model="userQuery" placeholder="按邮箱搜索" @keyup.enter="loadUsers" />
              <button type="button" @click="loadUsers">搜索</button>
              <span class="ops__muted">停用会立即撤销该用户的全部租户会话</span>
            </div>
            <div class="ops__table-wrap">
              <table class="ops__table">
                <thead>
                  <tr><th>邮箱</th><th>状态</th><th>工作空间</th><th>活跃会话</th><th>最近会话</th><th>注册时间</th><th>操作</th></tr>
                </thead>
                <tbody>
                  <tr v-for="user in users" :key="user.id">
                    <td><strong>{{ user.email }}</strong><br /><span class="ops__muted">{{ user.id }}</span></td>
                    <td><span class="ops__pill" :class="user.status === 'active' ? 'is-ok' : 'is-bad'">{{ user.status === 'active' ? '启用' : '停用' }}</span></td>
                    <td>
                      <div v-for="workspace in user.workspaces" :key="workspace.id">
                        {{ workspace.name }} <span class="ops__muted">· {{ workspace.role }}</span>
                      </div>
                      <span v-if="!user.workspaces?.length" class="ops__muted">无</span>
                    </td>
                    <td>{{ user.activeSessions }}</td>
                    <td>{{ user.lastSeenAt ? fmt(user.lastSeenAt) : '—' }}</td>
                    <td>{{ fmt(user.createdAt) }}</td>
                    <td>
                      <button type="button" class="ops__danger" :disabled="userBusy === user.id" @click="toggleUser(user)">
                        {{ user.status === 'active' ? '停用' : '启用' }}
                      </button>
                    </td>
                  </tr>
                  <tr v-if="!users.length"><td colspan="7" class="ops__muted">没有匹配的用户</td></tr>
                </tbody>
              </table>
            </div>
          </section>

          <section v-else-if="active === 'cooperation-intents'" class="ops__stack">
            <div class="ops__toolbar">
              <h3>
                官网合作意向
                <span class="ops__muted">共 {{ cooperationTotal }} 条 · 新提交 {{ cooperationCounts.NEW }}</span>
              </h3>
              <select v-model="cooperationStatus" @change="changeCooperationFilter">
                <option value="">全部状态</option>
                <option value="NEW">新提交</option>
                <option value="CONTACTED">已联系</option>
                <option value="CLOSED">已关闭</option>
              </select>
              <button type="button" class="ops__btn" @click="loadCooperationIntents">刷新</button>
              <span class="ops__muted">
                第 {{ cooperationTotal ? cooperationOffset + 1 : 0 }}–{{ Math.min(cooperationOffset + cooperationIntents.length, cooperationTotal) }} 条 / 共 {{ cooperationTotal }} 条
              </span>
              <button type="button" class="ops__btn" :disabled="cooperationOffset === 0" @click="cooperationPage(-1)">上一页</button>
              <button type="button" class="ops__btn" :disabled="cooperationOffset + cooperationIntents.length >= cooperationTotal" @click="cooperationPage(1)">下一页</button>
            </div>
            <div class="ops__table-wrap">
              <table class="ops__table">
                <thead>
                  <tr>
                    <th>提交时间</th><th>姓名 / 公司</th><th>邮箱 / 联系</th><th>行业 / 区域</th>
                    <th>合作意向</th><th>状态</th><th>跟进备注</th><th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="intent in cooperationIntents" :key="intent.id">
                    <td>{{ fmt(intent.createdAt) }}</td>
                    <td><strong>{{ intent.name }}</strong><br /><span class="ops__muted">{{ intent.company || '—' }}</span></td>
                    <td>
                      <a :href="`mailto:${intent.email}`">{{ intent.email }}</a><br />
                      <span class="ops__muted">{{ intent.contact || '—' }}</span>
                    </td>
                    <td>{{ intent.industry || '—' }}<br /><span class="ops__muted">{{ intent.region || '—' }}</span></td>
                    <td class="ops__message">{{ intent.message || '—' }}</td>
                    <td>
                      <span class="ops__badge" :class="cooperationStatusClass(intent.status)">{{ cooperationStatusLabel(intent.status) }}</span>
                      <br /><span class="ops__muted">{{ intent.handledAt ? fmt(intent.handledAt) : '' }}</span>
                    </td>
                    <td>
                      <input
                        v-model="cooperationNoteDrafts[intent.id]"
                        class="ops__note-input"
                        placeholder="备注"
                        maxlength="200"
                        @keyup.enter="saveCooperationNote(intent)"
                      />
                      <button type="button" class="ops__btn" :disabled="cooperationBusy === intent.id" @click="saveCooperationNote(intent)">保存</button>
                    </td>
                    <td class="ops__row-actions">
                      <button
                        v-if="intent.status === 'NEW'"
                        type="button"
                        class="ops__btn ops__btn--primary"
                        :disabled="cooperationBusy === intent.id"
                        @click="updateCooperationIntent(intent, { status: 'CONTACTED' })"
                      >标记已联系</button>
                      <button
                        v-if="intent.status !== 'CLOSED'"
                        type="button"
                        class="ops__btn ops__btn--danger"
                        :disabled="cooperationBusy === intent.id"
                        @click="updateCooperationIntent(intent, { status: 'CLOSED' })"
                      >关闭</button>
                      <button
                        v-if="intent.status !== 'NEW'"
                        type="button"
                        class="ops__btn"
                        :disabled="cooperationBusy === intent.id"
                        @click="updateCooperationIntent(intent, { status: 'NEW' })"
                      >重新打开</button>
                    </td>
                  </tr>
                  <tr v-if="!cooperationIntents.length"><td colspan="8" class="ops__muted">还没有收到合作意向</td></tr>
                </tbody>
              </table>
            </div>
          </section>

          <section v-else-if="active === 'workspaces'" class="ops__stack">
            <div class="ops__table-wrap">
              <table class="ops__table">
                <thead><tr><th>工作空间</th><th>成员</th><th>状态</th><th>状态更新</th><th>备注</th><th>操作</th></tr></thead>
                <tbody>
                  <tr v-for="workspace in workspaces" :key="workspace.id">
                    <td><strong>{{ workspace.name || workspace.id }}</strong><br /><small class="ops__muted">{{ workspace.id }}</small></td>
                    <td>{{ workspace.members ?? '-' }}</td>
                    <td><span class="ops__badge" :class="badgeClass(workspace.status)">{{ workspace.status ?? 'ACTIVE' }}</span></td>
                    <td>{{ fmt(workspace.status_updated_at) }}</td>
                    <td class="ops__muted">{{ workspace.status_note ?? '' }}</td>
                    <td class="ops__row-actions">
                      <select
                        :value="workspace.status ?? 'ACTIVE'"
                        :disabled="workspaceBusy === String(workspace.id)"
                        @change="handleWorkspaceStatus(workspace, $event)"
                      >
                        <option value="ACTIVE">ACTIVE</option>
                        <option value="DISABLED">DISABLED</option>
                        <option value="ARCHIVED">ARCHIVED</option>
                      </select>
                      <button
                        type="button"
                        class="ops__btn"
                        @click="selectedGovWorkspaceId = String(workspace.id)"
                      >治理</button>
                    </td>
                  </tr>
                  <tr v-if="workspaces.length === 0"><td colspan="6" class="ops__muted">没有工作空间</td></tr>
                </tbody>
              </table>
            </div>
            <OpsWorkspaceGovernance
              :selected-workspace-id="selectedGovWorkspaceId"
              @error="error = $event"
              @notice="notice = $event"
              @purged="loadWorkspaceAdmin"
            />
          </section>

          <section v-else-if="active === 'providers'" class="ops__stack">
            <div class="ops__toolbar">
              <span class="ops__muted">数据源效能（按工作空间）：</span>
              <select v-model="workspaceId" @change="loadAttribution(); loadBatches()">
                <option v-for="workspace in workspaces" :key="workspace.id" :value="String(workspace.id)">
                  {{ workspace.name || workspace.id }}
                </option>
              </select>
            </div>
            <div class="ops__table-wrap">
              <table class="ops__table">
                <thead><tr><th>Provider</th><th>原始记录</th><th>成本(分)</th><th>物化公司</th><th>进管线</th><th>快判</th><th>深判正</th><th>推荐</th></tr></thead>
                <tbody>
                  <tr v-for="row in attributionRows" :key="row.provider_key">
                    <td>{{ row.provider_key }}</td>
                    <td>{{ row.raw_records }}</td>
                    <td>{{ row.cost_cents }}</td>
                    <td>{{ row.companies }}</td>
                    <td>{{ row.in_pipeline }}</td>
                    <td>{{ row.quick_judged }}</td>
                    <td>{{ row.deep_positive }}</td>
                    <td>{{ row.recommended }}</td>
                  </tr>
                  <tr v-if="attributionRows.length === 0"><td colspan="8" class="ops__muted">暂无归因数据（该空间还没有挖掘记录）</td></tr>
                </tbody>
              </table>
            </div>
            <div class="ops__toolbar">
              <span class="ops__muted">候选批次（最近 50 批，qualify 每批一条）：</span>
            </div>
            <div class="ops__table-wrap">
              <table class="ops__table">
                <thead><tr><th>时间</th><th>批次</th><th>产出</th><th>推荐</th><th>待审</th><th>拒绝</th><th>禁联</th><th>制裁隔离</th></tr></thead>
                <tbody>
                  <tr v-for="row in batchRows" :key="row.event_id">
                    <td>{{ String(row.occurred_at).slice(0, 16).replace('T', ' ') }}</td>
                    <td :title="row.run_ref ? `run ${row.run_ref}` : ''">#{{ row.batch_no }}<span v-if="row.batch_ref" class="ops__muted"> · {{ String(row.batch_ref).split(':')[1]?.slice(0, 8) }}</span></td>
                    <td>{{ row.scored }}</td>
                    <td>{{ row.queue_recommended }}</td>
                    <td>{{ row.queue_needs_review }}</td>
                    <td>{{ row.queue_rejected }}</td>
                    <td>{{ row.queue_suppressed }}</td>
                    <td>{{ row.queue_sanctions_hold }}</td>
                  </tr>
                  <tr v-if="batchRows.length === 0"><td colspan="8" class="ops__muted">暂无候选批次（该空间还没有 qualify 记录）</td></tr>
                </tbody>
              </table>
            </div>
            <div class="ops__table-wrap">
            <table class="ops__table">
              <thead><tr><th>Key</th><th>Class</th><th>状态</th><th>单次成本</th><th>配置</th><th></th></tr></thead>
              <tbody>
                <tr v-for="provider in providers" :key="provider.key">
                  <td>{{ provider.key }}</td>
                  <td>{{ fmt(provider.class) }}</td>
                  <td><span class="ops__badge" :class="badgeClass(provider.status)">{{ provider.status }}</span></td>
                  <td>{{ fmt(provider.cost_per_call_cents) }}</td>
                  <td class="ops__json">{{ fmt(provider.config) }}</td>
                  <td><button type="button" class="ops__btn" @click="toggleProvider(provider)">{{ provider.status === 'ENABLED' ? '停用' : '启用' }}</button></td>
                </tr>
                <tr v-if="providers.length === 0"><td colspan="6" class="ops__muted">没有数据源</td></tr>
              </tbody>
            </table>
            </div>
          </section>

          <section v-else-if="active === 'campaign-attribution'" class="ops__stack">
            <div class="ops__toolbar">
              <h3>战役归因</h3>
              <select v-model="workspaceId" @change="loadCampaignAttribution">
                <option v-for="workspace in workspaces" :key="workspace.id" :value="String(workspace.id)">
                  {{ workspace.name || workspace.id }}
                </option>
              </select>
              <span
                v-if="campaignAttribution"
                class="ops__badge"
                :class="campaignAttribution.reconciliation.balanced ? 'is-ok' : 'is-bad'"
              >
                {{ reconciliationDiffLabel(campaignAttribution.reconciliation.balanced, campaignAttribution.reconciliation.rows) }}
              </span>
            </div>
            <p class="ops__muted">
              直归因 v0（D-12-a）：outcome → 商机接受 → 战役；无战役的 outcome 记 ORGANIC，不进战役分母。
              positive = 会议 / 报价 / 赢单；回复为弱信号单列；丢单 / 无响应 / 不合格计入分母。
              成本与账本逐分对账（执行成本对花费账本，计划成本对引擎用量账本）。
            </p>
            <div v-if="campaignAttribution" class="ops__grid">
              <article class="ops__card">
                <h3>花费（战役合计，¥）</h3>
                <p>{{ fmtCny(campaignAttribution.funnel.spendTotalMicros) }}</p>
                <span class="ops__muted">执行 {{ fmtCny(campaignAttribution.funnel.execCostMicros) }} · 计划 {{ fmtCny(campaignAttribution.funnel.planCostMicros) }}</span>
              </article>
              <article class="ops__card">
                <h3>商机（QGO / SAO 接受）</h3>
                <p>{{ campaignAttribution.funnel.qgoCount }} / {{ campaignAttribution.funnel.saoCount }}</p>
              </article>
              <article class="ops__card">
                <h3>positive outcome</h3>
                <p>{{ campaignAttribution.funnel.positiveCount }}</p>
                <span class="ops__muted">会议 / 报价 / 赢单</span>
              </article>
              <article class="ops__card">
                <h3>回复（弱信号）</h3>
                <p>{{ campaignAttribution.funnel.replyCount }}</p>
                <span class="ops__muted">不计入 positive；步 11 前仅计人工登记的 REPLIED</span>
              </article>
              <article class="ops__card">
                <h3>负向（分母）</h3>
                <p>{{ campaignAttribution.funnel.negativeCount }}</p>
                <span class="ops__muted">丢单 / 无响应 / 不合格</span>
              </article>
            </div>
            <div class="ops__table-wrap">
              <table class="ops__table">
                <thead>
                  <tr>
                    <th>战役</th><th>状态</th><th>执行成本</th><th>计划成本</th>
                    <th>QGO</th><th>SAO(接受)</th><th>positive</th><th>回复(弱·人工)</th><th>负向</th>
                    <th>每 positive 成本</th><th>对账</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in campaignAttribution?.campaigns ?? []" :key="row.campaignId">
                    <td>{{ row.campaignName }}</td>
                    <td><span class="ops__badge" :class="badgeClass(row.campaignStatus)">{{ row.campaignStatus }}</span></td>
                    <td>{{ fmtCny(row.execCostMicros) }}</td>
                    <td>{{ fmtCny(row.planCostMicros) }}</td>
                    <td>{{ row.qgoCount }}</td>
                    <td>{{ row.saoCount }}</td>
                    <td>{{ row.positiveCount }}</td>
                    <td>{{ row.replyCount }}</td>
                    <td>{{ row.negativeCount }}</td>
                    <td>{{ row.costPerPositiveMicros === null ? '—' : fmtCny(row.costPerPositiveMicros) }}</td>
                    <td>
                      <span
                        class="ops__badge"
                        :class="(reconciliationFor(row.campaignId)?.diffMicros ?? 0) === 0 ? 'is-ok' : 'is-bad'"
                      >
                        {{ (reconciliationFor(row.campaignId)?.diffMicros ?? 0) === 0
                          ? '✓'
                          : `差异 ${fmtCny(Math.abs(Number(reconciliationFor(row.campaignId)?.diffMicros ?? 0)))}` }}
                      </span>
                    </td>
                  </tr>
                  <tr v-if="(campaignAttribution?.campaigns ?? []).length === 0">
                    <td colspan="11" class="ops__muted">该空间还没有战役；先在「任务」里创建并获批一个战役，产生执行与商机后这里出数。</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section v-else-if="active === 'campaign-metrics'" class="ops__stack">
            <div class="ops__toolbar">
              <h3>战役指标</h3>
              <select v-model="metricsWorkspaceId" @change="loadCampaignMetrics">
                <option value="">全部空间</option>
                <option v-for="workspace in workspaces" :key="workspace.id" :value="String(workspace.id)">
                  {{ workspace.name || workspace.id }}
                </option>
              </select>
            </div>
            <p class="ops__muted">
              M2.2 指标口径（设计 §5）：审批通过率 = APPROVED /（APPROVED+DECLINED+EXPIRED，周桶=UTC 周一）；
              每通过计划成本 = 规划轮次成本合计 / 通过数（含重规划成本；无归属数据时如实显示待接线，不显示 0）；
              人工修改距离 = 批准版本与首稿的叶子字段 diff 数（0 = 零修改通过）；重规划轮次按 campaign 分桶 0/1/2/3+。
              回复 / 会议率在步 12 归因接齐后并入。只读视图，租户不可见。
            </p>
            <div v-if="campaignMetrics" class="ops__grid">
              <article class="ops__card">
                <h3>审批通过率</h3>
                <p>{{ pctLabel(campaignMetrics.approvals.approvalRate) }}</p>
                <span class="ops__muted">
                  通过 {{ campaignMetrics.approvals.approved }} · 拒绝 {{ campaignMetrics.approvals.declined }} ·
                  过期 {{ campaignMetrics.approvals.expired }} · 待决 {{ campaignMetrics.approvals.pending }}
                </span>
              </article>
              <article class="ops__card">
                <h3>每通过计划成本</h3>
                <p>{{ costPerApprovedLabel(campaignMetrics.cost) }}</p>
                <span class="ops__muted">来源：{{ campaignMetrics.cost.source || '尚无归属数据' }}</span>
              </article>
              <article class="ops__card">
                <h3>人工修改距离（均值）</h3>
                <p>{{ campaignMetrics.modification.meanDistance ?? '—' }}</p>
                <span class="ops__muted">
                  批准 {{ campaignMetrics.modification.approvedPlans }} · 零修改 {{ campaignMetrics.modification.zeroDistanceCount }}
                </span>
              </article>
              <article class="ops__card">
                <h3>重规划轮次分布</h3>
                <p>
                  0 轮 {{ campaignMetrics.replans.distribution.rounds0 }} · 1 轮 {{ campaignMetrics.replans.distribution.rounds1 }} ·
                  2 轮 {{ campaignMetrics.replans.distribution.rounds2 }} · 3+ {{ campaignMetrics.replans.distribution.rounds3plus }}
                </p>
                <span class="ops__muted">回复 / 会议率：{{ campaignMetrics.replyMeetingRate.status === 'reserved' ? '预留（步 12）' : campaignMetrics.replyMeetingRate.status }}</span>
              </article>
            </div>
            <div v-if="campaignMetrics" class="ops__table-wrap">
              <table class="ops__table">
                <thead>
                  <tr><th>周（UTC 周一）</th><th>通过</th><th>拒绝</th><th>过期</th><th>待决</th><th>通过率</th></tr>
                </thead>
                <tbody>
                  <tr v-for="week in campaignMetrics.weekly" :key="String(week.weekStart)">
                    <td>{{ String(week.weekStart).slice(0, 10) }}</td>
                    <td>{{ week.approved }}</td>
                    <td>{{ week.declined }}</td>
                    <td>{{ week.expired }}</td>
                    <td>{{ week.pending }}</td>
                    <td>{{ pctLabel(week.approvalRate as number | null) }}</td>
                  </tr>
                  <tr v-if="campaignMetrics.weekly.length === 0"><td colspan="6" class="ops__muted">窗口内暂无审批</td></tr>
                </tbody>
              </table>
            </div>
            <div v-if="campaignMetrics && campaignMetrics.replans.perCampaign.length > 0" class="ops__table-wrap">
              <table class="ops__table">
                <thead>
                  <tr><th>战役</th><th>重规划轮次</th><th>修改距离</th></tr>
                </thead>
                <tbody>
                  <tr v-for="row in campaignMetrics.replans.perCampaign" :key="String(row.campaignId)">
                    <td>{{ row.campaignId }}</td>
                    <td>{{ row.rounds }}</td>
                    <td>{{ campaignMetrics.modification.perCampaign.find((m: Row) => String(m.campaignId) === String(row.campaignId))?.distance ?? '—' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section v-else-if="active === 'channels'" class="ops__stack">
            <article class="ops__card ops__card--wide">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 12px;">
                <h3>平台渠道数据源</h3>
                <button type="button" class="ops__btn ops__btn--primary" @click="openCreateChannel">新建渠道</button>
              </div>
              <p class="ops__muted">平台渠道的注册/治理只属于运营台（引擎 ops:write）；租户在设置页只能启用/停用已批准渠道并发起私有导入。试跑/运行需要 platform.channel_crawl 授权链，落地前引擎按 fail-closed 返回 409。</p>
              <table class="ops__table">
                <thead><tr><th>名称</th><th>模式</th><th>类别</th><th>状态</th><th>失败连击</th><th>最近运行</th><th>操作</th></tr></thead>
                <tbody>
                  <tr v-for="channel in channelRows" :key="channel.id">
                    <td>{{ channel.name }}</td>
                    <td>{{ channel.mode }}</td>
                    <td>{{ channel.category }}</td>
                    <td><span class="ops__badge" :class="badgeClass(channel.status)">{{ channel.status }}</span></td>
                    <td>{{ channel.failureStreak }}</td>
                    <td>{{ fmt(channel.lastRunAt) }}</td>
                    <td>
                      <button type="button" class="ops__btn" @click="openEditChannel(channel)">编辑</button>
                      <button type="button" class="ops__btn" :disabled="channelBusy === channel.id || channel.mode !== 'crawl'" @click="previewChannel(channel)">试跑</button>
                      <button type="button" class="ops__btn" :disabled="channelBusy === channel.id || channel.mode !== 'crawl'" @click="runChannel(channel)">运行</button>
                      <button type="button" class="ops__btn" @click="openChannelRecords(channel)">记录</button>
                    </td>
                  </tr>
                  <tr v-if="channelRows.length === 0"><td colspan="7" class="ops__muted">没有渠道；先新建一个导入渠道，或等运营在引擎侧完成 crawl 渠道治理后试跑</td></tr>
                </tbody>
              </table>
            </article>
          </section>

          <section v-else-if="active === 'sources'" class="ops__stack">
            <div class="ops__toolbar">
              <button type="button" class="ops__btn ops__btn--primary" @click="openCreateSource">新建源</button>
              <button type="button" class="ops__btn" @click="downloadExport('/api/ops/export/sources')">导出 CSV</button>
            </div>
            <div class="ops__table-wrap">
            <table class="ops__table">
              <thead><tr><th>Source</th><th>状态</th><th>最近抓取</th><th>下次</th><th>抓取/实体</th><th></th></tr></thead>
              <tbody>
                <tr v-for="source in sources" :key="source.id">
                  <td><strong>{{ source.source_key }}</strong><br /><small class="ops__muted">{{ source.label }}</small></td>
                  <td><span class="ops__badge" :class="badgeClass(source.status)">{{ source.status }}</span></td>
                  <td>{{ fmt(source.last_fetch_at) }}<br /><small class="ops__muted">{{ source.last_fetch_status }}</small></td>
                  <td>{{ fmt(source.next_fetch_at) }}</td>
                  <td>{{ source.fetch_count }} / {{ source.entity_count }}</td>
                  <td class="ops__row-actions">
                    <button type="button" class="ops__btn" @click="openSource(source)">详情</button>
                    <button type="button" class="ops__btn" @click="openEditSource(source)">编辑</button>
                    <button type="button" class="ops__btn" @click="acquireNow(source)">立即抓取</button>
                    <select :value="source.status" @change="handleSourceStatus(source, $event)">
                      <option value="ACTIVE">ACTIVE</option><option value="PAUSED">PAUSED</option><option value="ARCHIVED">ARCHIVED</option>
                    </select>
                    <button type="button" class="ops__btn ops__btn--danger" @click="deleteSource(source)">删除</button>
                  </td>
                </tr>
                <tr v-if="sources.length === 0"><td colspan="6" class="ops__muted">没有监控源</td></tr>
              </tbody>
            </table>
            <section v-if="sourceDetail" class="ops__detail">
              <header><strong>{{ sourceDetail.source.source_key }}</strong><button type="button" class="ops__btn" @click="closeSourceDetail">关闭</button></header>
              <p class="ops__muted">最近抓取</p>
              <table class="ops__table">
                <thead><tr><th>状态</th><th>总数</th><th>新增</th><th>失败原因</th><th>开始</th><th>结束</th></tr></thead>
                <tbody>
                  <tr v-for="fetch in sourceDetail.recentFetches" :key="fetch.id">
                    <td><span class="ops__badge" :class="badgeClass(fetch.status)">{{ fetch.status }}</span></td>
                    <td>{{ fmt(fetch.total) }}</td><td>{{ fmt(fetch.added) }}</td><td>{{ fmt(fetch.error) }}</td><td>{{ fmt(fetch.started_at) }}</td><td>{{ fmt(fetch.finished_at) }}</td>
                  </tr>
                </tbody>
              </table>
            </section>
            </div>
          </section>

          <section v-else-if="active === 'wallet'" class="ops__stack">
            <OpsWalletPanel @error="error = $event" @notice="notice = $event" />
          </section>

          <section v-else-if="active === 'provider-health'" class="ops__stack">
            <OpsProviderHealthPanel
              :workspaces="workspaceOptions"
              @error="error = $event"
              @notice="notice = $event"
            />
          </section>

          <section v-else-if="active === 'ops-agents'" class="ops__stack">
            <OpsAgentsPanel @error="error = $event" @notice="notice = $event" />
          </section>

          <section v-else-if="active === 'billing-reconciliation'" class="ops__stack">
            <OpsBillingReconciliationPanel
              :workspaces="workspaceOptions"
              @error="error = $event"
              @notice="notice = $event"
            />
          </section>

          <section v-else-if="active === 'evaluation'" class="ops__stack">
            <OpsEvaluationPanel
              :workspaces="workspaceOptions"
              @error="error = $event"
              @notice="notice = $event"
            />
          </section>

          <section v-else-if="active === 'budget' && budget" class="ops__stack">
            <article class="ops__card ops__card--wide">
              <h3>预算账户</h3>
              <table class="ops__table">
                <thead><tr><th>Account</th><th>Scope</th><th>Cap</th><th>Reserved</th><th>Charged</th><th>耗尽</th><th>更新</th></tr></thead>
                <tbody>
                  <tr v-for="account in budget.accounts" :key="account.id">
                    <td>{{ account.account_key }}</td><td>{{ account.scope_key }}</td><td>{{ fmtCny(account.cap_microusd) }}</td>
                    <td>{{ fmtCny(account.reserved_microusd) }}</td><td>{{ fmtCny(account.charged_microusd) }}</td>
                    <td>{{ account.exhausted ? '是' : '否' }}</td><td>{{ fmt(account.updated_at) }}</td>
                  </tr>
                  <tr v-if="budget.accounts.length === 0"><td colspan="7" class="ops__muted">无预算账户</td></tr>
                </tbody>
              </table>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>授权(最近 100)</h3>
              <table class="ops__table">
                <thead><tr><th>Workspace / 绑定</th><th>类型</th><th>Purpose</th><th>上限</th><th>轮次</th><th>过期 / 租约</th><th>已消费</th><th>撤销</th></tr></thead>
                <tbody>
                  <tr v-for="authority in budget.authorities" :key="authority.id">
                    <td>
                      <template v-if="authority.authority_kind === 'PLATFORM'">
                        <strong>平台(全部工作空间)</strong>
                      </template>
                      <template v-else>{{ authority.workspace_id || '—' }}</template>
                      <template v-if="authority.schedule_id || authority.workflow_id">
                        <br /><small class="ops__muted">{{ authority.schedule_id || '—' }}<template v-if="authority.workflow_id"> · {{ authority.workflow_id }}</template></small>
                      </template>
                    </td>
                    <td>{{ authority.authority_kind === 'PLATFORM' ? '平台授权' : (authority.authority_kind === 'WORKSPACE_GRANT' ? '工作空间 Grant' : authority.authority_kind) }}</td>
                    <td>{{ authority.purpose }}</td>
                    <td>
                      <template v-if="authority.authority_kind === 'PLATFORM'">
                        {{ fmtCny(authority.cap_per_run_microusd) }}/轮
                        <template v-if="authority.campaign_cap_microusd != null"><br /><small class="ops__muted">活动 {{ fmtCny(authority.campaign_cap_microusd) }}</small></template>
                      </template>
                      <template v-else>{{ fmtCny(authority.cap_microusd) }}</template>
                    </td>
                    <td>
                      <template v-if="authority.authority_kind === 'PLATFORM'">{{ authority.runs_consumed ?? 0 }}<template v-if="authority.max_runs != null"> / {{ authority.max_runs }}</template></template>
                      <template v-else>{{ authority.runs_consumed ?? 0 }}</template>
                    </td>
                    <td>{{ fmt(authority.expires_at) }}<template v-if="authority.admission_lease_expires_at"><br /><small class="ops__muted">租约 {{ fmt(authority.admission_lease_expires_at) }}</small></template></td>
                    <td>{{ fmt(authority.consumed_at) }}</td>
                    <td>{{ fmt(authority.revoked_at) }}</td>
                  </tr>
                  <tr v-if="budget.authorities.length === 0"><td colspan="8" class="ops__muted">无授权记录</td></tr>
                </tbody>
              </table>
              <p class="ops__muted">平台授权的金额上限按轮(cap_per_run)与活动累计(campaign)计;runs_consumed 达到 max_runs 后该授权耗尽,引擎会拒绝新的平台 run。</p>
            </article>
          </section>

          <section v-else-if="active === 'diagnostics'" class="ops__stack">
            <label class="ops__field"><span>工作空间</span>
              <select v-model="workspaceId" @change="loadDiagnostics">
                <option v-for="workspace in workspaces" :key="workspace.id" :value="workspace.id">{{ workspace.name || workspace.id }} · {{ workspace.id }}</option>
              </select>
            </label>
            <article class="ops__card ops__card--wide">
              <div class="ops__toolbar">
                <h3>抓取记录(平台级)</h3>
                <select v-model="fetchStatus" @change="loadGlobalDiagnostics">
                  <option value="">全部状态</option><option value="RUNNING">RUNNING</option><option value="DONE">DONE</option><option value="PARTIAL">PARTIAL</option><option value="FAILED">FAILED</option>
                </select>
                <button type="button" class="ops__btn" @click="exportFetchesCsv">导出 CSV</button>
              </div>
              <table class="ops__table"><thead><tr><th>源</th><th>状态</th><th>总数</th><th>增/改/删</th><th>成本分</th><th>错误</th><th>开始</th></tr></thead>
                <tbody><tr v-for="fetch in fetchRows" :key="fetch.id"><td>{{ fetch.source_key }}<br /><small class="ops__muted">{{ fetch.source_label }}</small></td><td><span class="ops__badge" :class="badgeClass(fetch.status)">{{ fetch.status }}</span></td><td>{{ fmt(fetch.total) }}</td><td>{{ fetch.added }} / {{ fetch.updated }} / {{ fetch.removed }}</td><td>{{ fmt(fetch.cost_cents) }}</td><td class="ops__json">{{ fmt(fetch.error) }}</td><td>{{ fmt(fetch.started_at) }}</td></tr>
                  <tr v-if="fetchRows.length === 0"><td colspan="7" class="ops__muted">无</td></tr></tbody>
              </table>
            </article>
            <article class="ops__card ops__card--wide">
              <div class="ops__toolbar">
                <h3>变更流(平台级)</h3>
                <input v-model="changeType" placeholder="change_type,如 NEW/CHANGED" @change="loadGlobalDiagnostics" />
              </div>
              <table class="ops__table"><thead><tr><th>源</th><th>实体</th><th>类型</th><th>明细</th><th>时间</th></tr></thead>
                <tbody><tr v-for="change in changeRows" :key="change.id"><td>{{ change.source_key }}</td><td>{{ change.entity_name || change.external_id }}</td><td>{{ change.change_type }}</td><td class="ops__json">{{ fmt(change.detail) }}</td><td>{{ fmt(change.created_at) }}</td></tr>
                  <tr v-if="changeRows.length === 0"><td colspan="5" class="ops__muted">无</td></tr></tbody>
              </table>
            </article>
            <article class="ops__card ops__card--wide">
              <div class="ops__toolbar">
                <h3>模型调用(租户级)</h3>
                <select v-model="traceStatus" @change="loadDiagnostics">
                  <option value="">全部状态</option><option value="OK">OK</option><option value="ERROR">ERROR</option><option value="RUNNING">RUNNING</option>
                </select>
              </div>
              <table class="ops__table"><thead><tr><th>Task / Op</th><th>Provider / Model</th><th>状态</th><th>延迟</th><th>Token</th><th>错误</th><th>时间</th></tr></thead>
                <tbody><tr v-for="trace in traceRows" :key="trace.id"><td>{{ trace.task }}<br /><small class="ops__muted">{{ trace.op }}</small></td><td>{{ trace.provider }}<br /><small class="ops__muted">{{ trace.model }}</small></td><td><span class="ops__badge" :class="badgeClass(trace.status)">{{ trace.status }}</span></td><td>{{ fmt(trace.latency_ms) }}</td><td>{{ fmt(trace.input_tokens) }} / {{ fmt(trace.output_tokens) }}</td><td class="ops__json">{{ fmt(trace.error_message) }}</td><td>{{ fmt(trace.created_at) }}</td></tr>
                  <tr v-if="traceRows.length === 0"><td colspan="7" class="ops__muted">无(引擎产生模型调用后才会有记录)</td></tr></tbody>
              </table>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>寻源任务</h3>
              <table class="ops__table"><thead><tr><th>ID</th><th>状态</th><th>统计</th><th>创建</th><th>完成</th></tr></thead>
                <tbody><tr v-for="run in runs" :key="run.id"><td>{{ run.id }}</td><td><span class="ops__badge" :class="badgeClass(run.status)">{{ run.status }}</span></td><td class="ops__json">{{ fmt(run.stats) }}</td><td>{{ fmt(run.created_at) }}</td><td>{{ fmt(run.completed_at) }}</td></tr>
                  <tr v-if="runs.length === 0"><td colspan="5" class="ops__muted">无</td></tr></tbody>
              </table>
            </article>
            <article class="ops__card ops__card--wide">
              <div class="ops__toolbar">
                <h3>线索</h3>
                <button type="button" class="ops__btn" @click="exportLeadsCsv">导出 CSV</button>
              </div>
              <table class="ops__table"><thead><tr><th>公司</th><th>队列</th><th>Fit</th><th>分数</th><th>Fit 说明</th><th>创建</th></tr></thead>
                <tbody><tr v-for="lead in leads" :key="lead.id"><td>{{ lead.company_name }}<br /><small class="ops__muted">{{ lead.company_domain }}</small></td><td>{{ lead.queue }}</td><td>{{ lead.fit_verdict }}</td><td>{{ fmt(lead.total_score) }}</td><td class="ops__json" :title="lead.fit_reasons || ''">{{ lead.fit_reasons || '—' }}</td><td>{{ fmt(lead.created_at) }}</td></tr>
                  <tr v-if="leads.length === 0"><td colspan="6" class="ops__muted">无</td></tr></tbody>
              </table>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>Outbox</h3>
              <table class="ops__table"><thead><tr><th>Type</th><th>Occurred</th><th>Published</th><th>Parked</th></tr></thead>
                <tbody><tr v-for="event in outbox" :key="event.id"><td>{{ event.event_type }}</td><td>{{ fmt(event.occurred_at) }}</td><td>{{ fmt(event.published_at) }}</td><td>{{ fmt(event.parked_at) }}</td></tr>
                  <tr v-if="outbox.length === 0"><td colspan="4" class="ops__muted">无</td></tr></tbody>
              </table>
            </article>
          </section>

          <section v-else-if="active === 'schedules'" class="ops__stack">
            <article class="ops__card ops__card--wide">
              <h3>调度</h3>
              <table class="ops__table">
                <thead><tr><th>ID</th><th>Workflow</th><th>队列</th><th>状态</th><th>间隔</th><th>备注</th><th></th></tr></thead>
                <tbody>
                  <tr v-for="schedule in schedules" :key="schedule.id">
                    <td>{{ schedule.id }}</td>
                    <td>{{ schedule.workflowType }}</td>
                    <td>{{ schedule.taskQueue }}</td>
                    <td><span class="ops__badge" :class="schedule.paused ? 'is-warn' : 'is-ok'">{{ schedule.paused ? 'PAUSED' : 'RUNNING' }}</span></td>
                    <td>{{ schedule.intervalMinutes ? `${schedule.intervalMinutes} min` : '—' }}</td>
                    <td class="ops__json">{{ schedule.note }}</td>
                    <td class="ops__row-actions">
                      <button type="button" class="ops__btn" :disabled="scheduleBusy" @click="scheduleAction(schedule.id, schedule.paused ? 'unpause' : 'pause')">{{ schedule.paused ? '恢复' : '暂停' }}</button>
                      <button type="button" class="ops__btn" :disabled="scheduleBusy" @click="scheduleAction(schedule.id, 'trigger')">立即触发</button>
                      <button type="button" class="ops__btn ops__btn--danger" :disabled="scheduleBusy" @click="scheduleAction(schedule.id, 'delete')">删除</button>
                    </td>
                  </tr>
                  <tr v-if="schedules.length === 0"><td colspan="7" class="ops__muted">没有 schedule(Temporal 不可达时也会为空)</td></tr>
                </tbody>
              </table>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>新建 schedule</h3>
              <div class="ops__inline-form">
                <label class="ops__field"><span>Schedule ID</span><input v-model="scheduleForm.scheduleId" placeholder="acq-sweep-2" /></label>
                <label class="ops__field"><span>Workflow</span>
                  <select v-model="scheduleForm.workflowType">
                    <option v-for="item in scheduleWhitelist" :key="item.type" :value="item.type">{{ item.label }} · {{ item.type }}</option>
                  </select>
                </label>
                <label class="ops__field"><span>间隔(分钟)</span><input v-model.number="scheduleForm.intervalMinutes" type="number" min="1" /></label>
                <label class="ops__field"><span>备注</span><input v-model="scheduleForm.note" /></label>
                <button type="button" class="ops__btn" :disabled="scheduleBusy" @click="createSchedule">创建</button>
              </div>
              <p class="ops__muted">高危操作二次确认;创建只允许白名单 workflow,队列固定 understanding。</p>
            </article>
            <article class="ops__card ops__card--wide">
              <div class="ops__toolbar">
                <h3>近期 workflow</h3>
                <select v-model="workflowStatus" @change="loadWorkflows">
                  <option value="">全部(默认仅非运行中)</option>
                  <option value="Running">Running</option>
                  <option value="Completed">Completed</option>
                  <option value="Failed">Failed</option>
                  <option value="Canceled">Canceled</option>
                  <option value="Terminated">Terminated</option>
                  <option value="TimedOut">TimedOut</option>
                </select>
                <button type="button" class="ops__btn" :disabled="workflowLoading" @click="loadWorkflows">刷新</button>
              </div>
              <p v-if="workflowLoading" class="ops__muted">加载中…</p>
              <table v-else class="ops__table">
                <thead><tr><th>Workflow</th><th>Type</th><th>状态</th><th>开始</th><th>结束</th></tr></thead>
                <tbody>
                  <tr v-for="workflow in workflowRows" :key="workflow.runId || workflow.workflowId">
                    <td class="ops__json">{{ workflow.workflowId }}</td>
                    <td>{{ workflow.workflowType }}</td>
                    <td><span class="ops__badge" :class="badgeClass(workflow.status)">{{ workflow.status }}</span></td>
                    <td>{{ fmt(workflow.startTime) }}</td>
                    <td>{{ fmt(workflow.closeTime) }}</td>
                  </tr>
                  <tr v-if="workflowRows.length === 0"><td colspan="5" class="ops__muted">没有匹配的 workflow</td></tr>
                </tbody>
              </table>
            </article>
          </section>

          <section v-else-if="active === 'revocations'" class="ops__stack">
            <article class="ops__card ops__card--wide">
              <div class="ops__toolbar">
                <h3>平台策略状态</h3>
                <span class="ops__badge" :class="r4Flags.triggerEnabled ? 'is-ok' : 'is-warn'">
                  撤销自动触发：{{ r4Flags.triggerEnabled ? '已启用' : '未启用' }}
                </span>
                <span class="ops__badge" :class="r4Flags.autoConfirm ? 'is-warn' : 'is-ok'">
                  自动确认：{{ r4Flags.autoConfirm ? '开启（自动来源请求确认后直接投递）' : '关闭（自动来源请求需人工确认）' }}
                </span>
              </div>
              <table class="ops__table">
                <thead><tr><th>Schedule</th><th>模式</th><th>更新人</th><th>更新时间</th></tr></thead>
                <tbody>
                  <tr v-for="state in revocationPolicy" :key="state.scheduleId">
                    <td>{{ state.scheduleId }}</td>
                    <td><span class="ops__badge" :class="state.mode === 'ENABLED' ? 'is-ok' : 'is-warn'">{{ state.mode === 'ENABLED' ? '启用（ENABLED）' : state.mode }}</span></td>
                    <td>{{ state.updatedBy }}</td>
                    <td>{{ fmt(state.updatedAt) }}</td>
                  </tr>
                  <tr v-if="revocationPolicy.length === 0"><td colspan="4" class="ops__muted">还没有策略状态记录（首次启用后会建立基线）。</td></tr>
                </tbody>
              </table>
              <p class="ops__muted">该状态是后端 policy asset 的镜像；两侧不一致会让引擎 readiness fail closed。开关状态来自服务端实际配置，与 .env 同步显示。</p>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>发起撤销</h3>
              <div class="ops__inline-form">
                <label class="ops__field"><span>Schedule</span>
                  <select v-model="revocationForm.scheduleId">
                    <option v-for="scheduleId in REVOCATION_SCHEDULES" :key="scheduleId" :value="scheduleId">{{ scheduleId }}</option>
                  </select>
                </label>
                <label class="ops__field"><span>原因</span>
                  <select v-model="revocationForm.reasonCode">
                    <option v-for="reason in REVOCATION_REASONS" :key="reason.value" :value="reason.value">{{ reason.label }}</option>
                  </select>
                </label>
                <label class="ops__field"><span>备注</span><input v-model="revocationForm.note" maxlength="300" placeholder="为什么撤销（会记入审计）" /></label>
                <button type="button" class="ops__btn ops__btn--danger" :disabled="!!revocationBusy || !r4Flags.triggerEnabled" @click="createRevocation">发起撤销</button>
              </div>
              <p class="ops__muted">
                撤销按 schedule 生效、当前不可重开；只有三个有 egress 的 schedule 可撤销。
                {{ r4Flags.triggerEnabled
                  ? (r4Flags.autoConfirm
                    ? '自动确认已开启：所有来源的请求确认后都会直接进入投递（当前为测试/特殊配置，注意风险）。'
                    : '操作员发起的请求立即投递；自动来源的请求会停在「待确认」，需在下方人工确认。')
                  : '撤销自动触发未启用，发起/确认/取消接口会被拒绝。' }}
              </p>
            </article>
            <article class="ops__card ops__card--wide">
              <h3>撤销请求</h3>
              <table class="ops__table">
                <thead><tr><th>创建</th><th>Schedule</th><th>原因 / 来源</th><th>状态</th><th>序列</th><th>投递</th><th></th></tr></thead>
                <tbody>
                  <tr v-for="row in revocationRows" :key="row.id">
                    <td>{{ fmt(row.createdAt) }}</td>
                    <td>{{ row.scheduleId }}</td>
                    <td>{{ reasonLabel(row.reasonCode) }}<br /><small class="ops__muted">{{ revocationSourceLabel(row.source) }} · {{ row.requestedBy }}</small></td>
                    <td>
                      <span class="ops__badge" :class="revocationBadge(row.state)" :title="row.state">{{ revocationStateLabel(row.state) }}</span>
                      <small class="ops__muted">{{ row.state }}</small>
                      <template v-if="row.deliveryUnknown">
                        <br /><span class="ops__badge is-warn" title="有投递尝试但未取得确定结果（未拿到 ACK，也不确定是否未提交）">投递结果未知</span>
                      </template>
                    </td>
                    <td>{{ row.fenceSequence }}</td>
                    <td class="ops__json">
                      <div>最近尝试：{{ attemptSummary(latestAttempt(row)) }}<template v-if="(row.attemptCount ?? 0) > 0"> · 共 {{ row.attemptCount }} 次</template></div>
                      <div v-if="row.state === 'ACKED'">receipt {{ row.ackReceiptId }} · generation {{ row.ackGeneration }}<template v-if="row.ackInFlightAttempts != null"> · in-flight {{ row.ackInFlightAttempts }}</template></div>
                      <div v-else-if="row.lastError">{{ row.lastError }}</div>
                    </td>
                    <td class="ops__row-actions">
                      <button v-if="row.state === 'PENDING_CONFIRMATION'" type="button" class="ops__btn ops__btn--danger" :disabled="!!revocationBusy || !r4Flags.triggerEnabled" @click="confirmRevocation(row.id, row.scheduleId)">确认投递</button>
                      <button v-if="['PENDING_CONFIRMATION', 'BLOCKED', 'STORED_STATE_CONFLICT'].includes(row.state)" type="button" class="ops__btn" data-gs="ops-cancel-revocation-btn" :disabled="!!revocationBusy || !r4Flags.triggerEnabled" @click="openCancelRevocation(row.id, row.scheduleId)">取消</button>
                    </td>
                  </tr>
                  <tr v-if="revocationRows.length === 0"><td colspan="7" class="ops__muted">还没有撤销请求。上方可对三个有 egress 的 schedule 发起撤销。</td></tr>
                </tbody>
              </table>
            </article>
          </section>

          <section v-else-if="active === 'audit'" class="ops__table-wrap">
            <table class="ops__table">
              <thead><tr><th>时间</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead>
              <tbody>
                <tr v-for="entry in auditEntries" :key="entry.id">
                  <td>{{ fmt(entry.at) }}</td><td>{{ entry.actorId }}</td><td>{{ entry.action }}</td><td>{{ fmt(entry.target) }}</td><td class="ops__json">{{ fmt(entry.detail) }}</td>
                </tr>
                <tr v-if="auditEntries.length === 0"><td colspan="5" class="ops__muted">暂无运营审计</td></tr>
              </tbody>
            </table>
          </section>
        </main>
      </div>

      <div v-if="recordChannel" class="ops__modal" @click.self="closeChannelRecords">
        <div class="ops__modal-card" data-gs="ops-channel-records-modal">
          <header>
            <h2>最近记录与抽检 · {{ recordChannel.name }}</h2>
            <button type="button" class="ops__btn" @click="closeChannelRecords">关闭</button>
          </header>
          <p class="ops__muted">抓取物化的公司与联系人记录（最近 50 条，按最后见到时间）。联系人字段为渠道页公开信息；请仅用于获客联系目的。</p>
          <div class="ops__toolbar">
            <select
              v-model="recordStatusFilter"
              :disabled="recordsBusy || reviewingRecords"
              data-gs="ops-record-status-filter"
              @change="recordChannel && fetchChannelRecords(recordChannel)"
            >
              <option value="">全部状态</option>
              <option value="PENDING">待审核</option>
              <option value="APPROVED">已通过</option>
              <option value="REJECTED">已拒绝</option>
            </select>
            <span v-if="recordCounts" class="ops__muted">
              待审 {{ recordCounts.PENDING }} · 已通过 {{ recordCounts.APPROVED }} · 已拒绝 {{ recordCounts.REJECTED }}
            </span>
            <button
              type="button"
              class="ops__btn ops__btn--primary"
              data-gs="ops-records-batch-approve"
              :disabled="reviewingRecords || selectedRecordIds.length === 0"
              @click="submitRecordReview('APPROVED')"
            >
              批量通过{{ selectedRecordIds.length ? ` (${selectedRecordIds.length})` : '' }}
            </button>
            <button
              type="button"
              class="ops__btn ops__btn--danger"
              data-gs="ops-records-batch-reject"
              :disabled="reviewingRecords || selectedRecordIds.length === 0"
              @click="submitRecordReview('REJECTED')"
            >
              批量拒绝{{ selectedRecordIds.length ? ` (${selectedRecordIds.length})` : '' }}
            </button>
          </div>
          <p v-if="recordsBusy" class="ops__muted">加载中…</p>
          <p v-else-if="recordRows.length === 0" class="ops__muted">当前筛选下没有记录；可切换状态或先试跑/运行该渠道。</p>
          <table v-else class="ops__table">
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    aria-label="全选当前记录"
                    :checked="allRecordsSelected"
                    :disabled="reviewingRecords"
                    @change="toggleAllRecordsSelection"
                  />
                </th>
                <th>公司</th>
                <th>国家</th>
                <th>联系人 / 邮箱</th>
                <th>审核状态</th>
                <th>最后见到</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="record in recordRows" :key="record.id">
                <td>
                  <input
                    type="checkbox"
                    :aria-label="`选择 ${record.name}`"
                    :checked="selectedRecordIds.includes(String(record.id))"
                    :disabled="reviewingRecords"
                    @change="toggleRecordSelection(String(record.id))"
                  />
                </td>
                <td>
                  <strong>{{ record.name }}</strong>
                  <br v-if="record.website" />
                  <a v-if="record.website" :href="record.website" target="_blank" rel="noreferrer">{{ record.website }}</a>
                </td>
                <td>{{ record.country || '—' }}</td>
                <td>
                  {{ record.contactName || '—' }}<small v-if="record.contactTitle" class="ops__muted"> · {{ record.contactTitle }}</small>
                  <br v-if="record.email" />
                  <span v-if="record.email" class="ops__muted">{{ record.email }}</span>
                </td>
                <td>
                  <span class="ops__badge" :class="recordReviewBadgeClass(record.reviewStatus)">
                    {{ recordReviewStatusLabel(record.reviewStatus) }}
                  </span>
                </td>
                <td>{{ fmt(record.lastSeenAt) }}</td>
                <td class="ops__row-actions">
                  <button
                    type="button"
                    class="ops__btn"
                    :disabled="reviewingRecords || record.reviewStatus === 'APPROVED'"
                    @click="submitRecordReview('APPROVED', [String(record.id)])"
                  >通过</button>
                  <button
                    type="button"
                    class="ops__btn ops__btn--danger"
                    :disabled="reviewingRecords || record.reviewStatus === 'REJECTED'"
                    @click="submitRecordReview('REJECTED', [String(record.id)])"
                  >拒绝</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div v-if="channelModal" class="ops__modal" @click.self="closeChannelModal">
        <form class="ops__modal-card" @submit.prevent="saveChannel">
          <header>
            <h2>{{ channelModal.mode === 'create' ? '新建平台渠道' : `编辑渠道 ${channelForm.name}` }}</h2>
            <button type="button" class="ops__btn" @click="closeChannelModal">关闭</button>
          </header>
          <div class="ops__form-grid">
            <label class="ops__field"><span>名称 *</span><input v-model="channelForm.name" required maxlength="200" /></label>
            <label class="ops__field"><span>模式 *</span>
              <select v-model="channelForm.mode"><option value="import">import</option><option value="crawl">crawl</option><option value="api">api</option></select>
            </label>
            <label class="ops__field"><span>类别 *</span>
              <select v-model="channelForm.category"><option v-for="category in CHANNEL_CATEGORIES" :key="category" :value="category">{{ category }}</option></select>
            </label>
            <label v-if="channelModal.mode === 'edit'" class="ops__field"><span>状态</span>
              <select v-model="channelForm.status"><option v-for="status in CHANNEL_STATUSES" :key="status" :value="status">{{ status }}</option></select>
            </label>
            <label class="ops__field"><span>许可（license）</span><input v-model="channelForm.license" maxlength="200" /></label>
            <label class="ops__field"><span>条款 URL</span><input v-model="channelForm.tosUrl" maxlength="2048" /></label>
            <label class="ops__field"><span>robots 结论</span>
              <select v-model="channelForm.robotsPolicy"><option value="">—</option><option value="A">A（允许抓取）</option><option value="B">B（部分允许）</option><option value="C">C（禁止，永不启用）</option></select>
            </label>
            <label class="ops__field"><span>负责人</span><input v-model="channelForm.owner" maxlength="200" /></label>
          </div>
          <label class="ops__field"><span>渠道配置 JSON *</span><textarea v-model="channelForm.configText" rows="7" spellcheck="false" /></label>
          <p class="ops__muted">启用前必须登记许可、条款与 robots 结论（crawl 仅允许 A）；新建默认 DISABLED。保存会写入运营审计。</p>
          <div class="ops__modal-actions">
            <button type="button" class="ops__btn" @click="closeChannelModal">取消</button>
            <button type="submit" class="ops__btn ops__btn--primary" :disabled="channelBusy === 'save'">{{ channelBusy === 'save' ? '保存中…' : '保存' }}</button>
          </div>
        </form>
      </div>

      <div v-if="sourceModal" class="ops__modal" @click.self="closeSourceModal">
        <form class="ops__modal-card" @submit.prevent="saveSource">
          <header>
            <h2>{{ sourceModal.mode === 'create' ? '新建监控源' : `编辑 ${sourceModal.sourceKey}` }}</h2>
            <button type="button" class="ops__btn" @click="closeSourceModal">关闭</button>
          </header>
          <div class="ops__form-grid">
            <label class="ops__field"><span>Provider Key *</span><input v-model="sourceForm.providerKey" :disabled="sourceModal.mode === 'edit'" placeholder="trade_fair | directory | public_web" required /></label>
            <label class="ops__field"><span>Source Key *</span><input v-model="sourceForm.sourceKey" :disabled="sourceModal.mode === 'edit'" placeholder="trade_fair:example-2026" required /></label>
            <label class="ops__field"><span>名称 *</span><input v-model="sourceForm.label" required /></label>
            <label class="ops__field"><span>地区</span><input v-model="sourceForm.region" placeholder="DE / CN / global" /></label>
            <label class="ops__field"><span>系列</span><input v-model="sourceForm.seriesKey" placeholder="跨届分组,如 euroblech" /></label>
            <label class="ops__field"><span>行业标签(逗号分隔)</span><input v-model="sourceForm.sectorTags" placeholder="metal_processing, machinery" /></label>
            <label class="ops__field"><span>抓取间隔(分钟,0=不定时)</span><input v-model.number="sourceForm.cadenceMinutes" type="number" min="0" step="1" /></label>
          </div>
          <label class="ops__field"><span>源配置 JSON *</span><textarea v-model="sourceForm.configText" rows="7" spellcheck="false" /></label>
          <p class="ops__muted">新建源默认 ACTIVE;仅当 next_fetch_at 到期才被 ACQ_SWEEP 调度。保存会写入运营审计。</p>
          <div class="ops__modal-actions">
            <button type="button" class="ops__btn" @click="closeSourceModal">取消</button>
            <button type="submit" class="ops__btn ops__btn--primary" :disabled="sourceBusy">{{ sourceBusy ? '保存中…' : '保存' }}</button>
          </div>
        </form>
      </div>

      <GsModal
        v-model:open="cancelRevocationOpen"
        :confirm-loading="!!revocationBusy"
        :subtitle="`取消 ${cancelRevocationModal?.scheduleId ?? ''} 的撤销请求（原因会记入运营审计，只会取消从未投递或已确定未提交的请求）。`"
        cancel-text="返回"
        danger
        ok-text="确认取消撤销"
        size="sm"
        title="取消平台撤销请求"
        @cancel="closeCancelRevocation"
        @ok="submitCancelRevocation"
      >
        <div class="ops__stack" data-gs="ops-cancel-revocation-modal">
          <label class="ops__field">
            <span>取消原因 *</span>
            <Input.TextArea
              v-model:value="cancelRevocationReason"
              :maxlength="300"
              :rows="3"
              data-gs="ops-cancel-revocation-reason"
              placeholder="请填写取消原因（必填，记入运营审计）"
            />
          </label>
          <p v-if="cancelRevocationError" class="ops__error" data-gs="ops-cancel-revocation-error" role="alert">
            {{ cancelRevocationError }}
          </p>
        </div>
      </GsModal>

    </template>
  </div>
</template>

<style scoped>
.ops { min-height: 100vh; background: var(--gs-bg); color: var(--gs-fg); font-family: inherit; }
.ops__state { min-height: 100vh; display: grid; place-items: center; color: var(--gs-fg-muted); }
.ops__login { min-height: 100vh; display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(360px, 480px); align-items: center; gap: 48px; padding: 6vh 8vw; box-sizing: border-box; }
.ops__brand { max-width: 560px; display: grid; gap: 14px; }
.ops__brand h1 { margin: 0; font-size: 34px; letter-spacing: -.02em; color: var(--gs-fg); }
.ops__brand p { margin: 0; color: var(--gs-fg-2); line-height: 1.8; }
.ops__brand ul { margin: 8px 0 0; padding-left: 18px; color: var(--gs-fg-muted); line-height: 2; }
.ops__mark { width: 44px; height: 44px; border-radius: 14px; display: grid; place-items: center; background: var(--gs-accent); color: var(--gs-accent-cta-fg); font-size: 22px; font-weight: 700; }
.ops__login-card { background: var(--gs-surface); border: 1px solid var(--gs-border-strong); border-radius: 20px; padding: 30px; display: grid; gap: 14px; box-shadow: var(--gs-shadow-modal); }
.ops__login-card h2 { margin: 0; font-size: 22px; color: var(--gs-fg); }
.ops__login-card p { margin: 0; color: var(--gs-fg-muted); font-size: 13px; }
.ops__login-card label, .ops__field { display: grid; gap: 6px; font-size: 13px; color: var(--gs-fg-2); }
.ops__login-card input, .ops__field select, .ops__field input { border: 1px solid var(--gs-border-strong); border-radius: 10px; padding: 10px 12px; font-size: 14px; background: var(--gs-surface); color: var(--gs-fg); }
.ops__login-card button { border: 0; border-radius: 10px; padding: 11px; background: var(--gs-accent); color: var(--gs-accent-cta-fg); font-weight: 650; font-size: 14px; cursor: pointer; }
.ops__header { height: 58px; display: flex; align-items: center; justify-content: space-between; padding: 0 22px; background: var(--gs-surface); border-bottom: 1px solid var(--gs-border); }
.ops__brand-inline { display: flex; align-items: center; gap: 10px; font-size: 15px; color: var(--gs-fg); }
.ops__brand-inline .ops__mark { width: 28px; height: 28px; border-radius: 9px; font-size: 14px; }
.ops__tag { font-size: 10.5px; letter-spacing: .12em; text-transform: uppercase; color: var(--gs-fg-muted); background: var(--gs-surface-2); border-radius: 999px; padding: 3px 8px; }
.ops__operator { display: flex; align-items: center; gap: 12px; font-size: 13px; color: var(--gs-fg-2); }
.ops__operator button { border: 1px solid var(--gs-border-strong); background: var(--gs-surface); color: var(--gs-fg); border-radius: 8px; padding: 5px 11px; font-size: 12.5px; cursor: pointer; }
.ops__body { display: grid; grid-template-columns: 190px minmax(0, 1fr); min-height: calc(100vh - 58px); }
.ops__nav { padding: 18px 12px; border-right: 1px solid var(--gs-border); background: var(--gs-surface); display: grid; align-content: start; gap: 4px; }
.ops__nav button { text-align: left; border: 0; background: transparent; border-radius: 9px; padding: 9px 12px; font-size: 13.5px; color: var(--gs-fg-2); cursor: pointer; }
.ops__nav button:hover { background: var(--gs-surface-2); color: var(--gs-fg); }
.ops__nav button.is-active { background: var(--gs-accent-soft); color: var(--gs-accent-fg); font-weight: 650; }
.ops__main { min-width: 0; padding: 24px clamp(18px, 2.4vw, 32px) 48px; display: grid; align-content: start; gap: 16px; }
.ops__main-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; }
.ops__kicker { font-size: 11px; letter-spacing: .18em; color: var(--gs-fg-muted); font-weight: 700; }
.ops__main-head h2 { margin: 4px 0 0; font-size: 22px; color: var(--gs-fg); }
.ops__refresh { border: 1px solid var(--gs-border-strong); background: var(--gs-surface); color: var(--gs-fg); border-radius: 9px; padding: 7px 14px; font-size: 12.5px; cursor: pointer; }
.ops__notice { margin: 0; padding: 10px 14px; border-radius: 10px; background: var(--gs-success-bg); color: var(--gs-success-fg); font-size: 13px; font-weight: 600; }
.ops__error { margin: 0; color: var(--gs-danger-fg); font-size: 13px; }
.ops__muted, .ops__login-card .ops__muted, .ops :deep(.ops__muted) { color: var(--gs-fg-muted); font-size: 12.5px; }
.ops__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 14px; min-width: 0; }
.ops__stack, .ops :deep(.ops__stack) { display: grid; gap: 14px; min-width: 0; }
.ops__pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; background: var(--gs-surface-2); color: var(--gs-fg-2); }
.ops__pill.is-ok { background: var(--gs-success-bg); color: var(--gs-success-fg); }
.ops__pill.is-bad { background: var(--gs-danger-bg); color: var(--gs-danger-fg); }
.ops__danger { border: 1px solid var(--gs-danger-border); background: var(--gs-surface); color: var(--gs-danger-fg); border-radius: 8px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
.ops__danger:disabled { opacity: .5; cursor: default; }
.ops__card, .ops :deep(.ops__card) { min-width: 0; background: var(--gs-surface); border: 1px solid var(--gs-border); border-radius: 14px; padding: 18px 20px; display: grid; gap: 8px; }
.ops__card--wide, .ops :deep(.ops__card--wide) { grid-column: 1 / -1; }
.ops__card h3, .ops :deep(.ops__card h3) { margin: 0; font-size: 13px; font-weight: 650; color: var(--gs-fg); }
.ops__card p, .ops :deep(.ops__card p) { margin: 0; font-size: 13px; color: var(--gs-fg-2); line-height: 1.6; }
.ops__ok { color: var(--gs-success-fg) !important; font-weight: 650; }
.ops__warn { color: var(--gs-warn-fg) !important; font-weight: 650; }
.ops__list { margin: 0; padding-left: 18px; display: grid; gap: 4px; font-size: 12.5px; color: var(--gs-fg-2); }
.ops__table-wrap, .ops :deep(.ops__table-wrap) { min-width: 0; max-width: 100%; background: var(--gs-surface); border: 1px solid var(--gs-border); border-radius: 14px; overflow: auto; }
.ops__table, .ops :deep(.ops__table) { width: 100%; border-collapse: collapse; font-size: 12.5px; color: var(--gs-fg); }
.ops__table th, .ops__table td, .ops :deep(.ops__table th), .ops :deep(.ops__table td) { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--gs-border); vertical-align: top; }
.ops__table th, .ops :deep(.ops__table th) { color: var(--gs-fg-muted); font-weight: 600; background: var(--gs-table-head); white-space: nowrap; }
.ops__table tr:last-child td, .ops :deep(.ops__table tr:last-child td) { border-bottom: 0; }
.ops__table a, .ops :deep(.ops__table a) { color: var(--gs-accent-fg); }
.ops__message { max-width: 320px; white-space: pre-wrap; word-break: break-word; }
.ops__note-input { width: 150px; border: 1px solid var(--gs-border-strong); border-radius: 6px; padding: 4px 6px; font-size: 12px; margin-right: 4px; background: var(--gs-surface); color: var(--gs-fg); }
.ops__json { max-width: 320px; word-break: break-all; color: var(--gs-fg-muted); }
.ops__badge, .ops :deep(.ops__badge) { font-size: 11px; font-weight: 650; border-radius: 999px; padding: 2px 8px; background: var(--gs-surface-2); color: var(--gs-fg-2); }
.ops__badge.is-ok, .ops :deep(.ops__badge.is-ok) { background: var(--gs-success-bg); color: var(--gs-success-fg); }
.ops__badge.is-warn, .ops :deep(.ops__badge.is-warn) { background: var(--gs-warn-bg); color: var(--gs-warn-fg); }
.ops__badge.is-bad, .ops :deep(.ops__badge.is-bad) { background: var(--gs-danger-bg); color: var(--gs-danger-fg); }
.ops__badge.is-muted, .ops :deep(.ops__badge.is-muted) { background: var(--gs-surface-2); color: var(--gs-fg-muted); }
.ops__btn, .ops :deep(.ops__btn) { border: 1px solid var(--gs-border-strong); background: var(--gs-surface); border-radius: 8px; padding: 5px 9px; font-size: 12px; cursor: pointer; color: var(--gs-fg); }
.ops__btn--danger, .ops :deep(.ops__btn--danger) { border-color: var(--gs-danger-border); color: var(--gs-danger-fg); }
.ops__row-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ops__row-actions select { border: 1px solid var(--gs-border-strong); border-radius: 8px; padding: 5px 6px; font-size: 12px; background: var(--gs-surface); color: var(--gs-fg); }
.ops__detail { border-top: 1px solid var(--gs-border); padding: 14px 16px; display: grid; gap: 8px; }
.ops__detail header { display: flex; justify-content: space-between; align-items: center; }
.ops__inline-form { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; }
.ops__inline-form .ops__field { min-width: 160px; }
.ops__toolbar, .ops :deep(.ops__toolbar) { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.ops__toolbar h3, .ops :deep(.ops__toolbar h3) { margin: 0; margin-right: auto; }
.ops__toolbar select, .ops__toolbar input, .ops :deep(.ops__toolbar select), .ops :deep(.ops__toolbar input) { border: 1px solid var(--gs-border-strong); border-radius: 8px; padding: 6px 9px; font-size: 12.5px; background: var(--gs-surface); color: var(--gs-fg); }
.ops__toolbar input { min-width: 220px; }
.ops :deep(.ops__toolbar input[type='checkbox']) { min-width: auto; }
.ops :deep(.ops__toolbar label) { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--gs-fg-2); }
.ops__btn--primary, .ops :deep(.ops__btn--primary) { background: var(--gs-accent); border-color: transparent; color: var(--gs-accent-cta-fg); font-weight: 650; }
.ops__btn:disabled, .ops :deep(.ops__btn:disabled) { opacity: .55; cursor: default; }
.ops__modal { position: fixed; inset: 0; background: var(--gs-mask); display: grid; place-items: center; padding: 24px; z-index: 1000; overflow: hidden; }
.ops__modal-card { width: min(760px, 100%); max-height: calc(100dvh - 48px); overflow-y: auto; overflow-x: hidden; background: var(--gs-surface); color: var(--gs-fg); border: 1px solid var(--gs-border); border-radius: 16px; padding: 22px 24px; display: flex; flex-direction: column; gap: 14px; box-shadow: var(--gs-shadow-modal); }
.ops__modal-card > header {
  display: flex; justify-content: space-between; align-items: center; gap: 12px;
  padding-bottom: 12px; border-bottom: 1px solid var(--gs-border);
}
.ops__modal-card h2 { margin: 0; font-size: 18px; color: var(--gs-fg); }
.ops__form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.ops__field textarea { border: 1px solid var(--gs-border-strong); border-radius: 10px; padding: 10px 12px; background: var(--gs-surface); color: var(--gs-fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; resize: vertical; }
.ops__modal-actions { display: flex; justify-content: flex-end; gap: 10px; }
.ops__check, .ops :deep(.ops__check) { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--gs-fg-2); }
.ops__model-picker { display: grid; gap: 8px; border-top: 1px solid var(--gs-surface-2); padding-top: 14px; }
.ops__model-picker h3 { margin: 0; font-size: 14px; color: var(--gs-fg); }
.ops__model-picker p { margin: 0; }
.ops__model-option { display: flex; align-items: center; gap: 8px; border: 1px solid var(--gs-border); border-radius: 10px; padding: 9px 11px; font-size: 12.5px; color: var(--gs-fg-2); cursor: pointer; word-break: break-all; }
.ops__model-option.is-selected { border-color: var(--gs-accent); background: var(--gs-accent-soft); color: var(--gs-accent-fg); font-weight: 600; }
.ops__model-option input { accent-color: var(--gs-accent); }
.ops__model-fallback { display: grid; gap: 6px; }
.ops__model-fallback p { margin: 0; }
@media (max-width: 800px) {
  .ops__login { grid-template-columns: 1fr; padding: 4vh 6vw; }
  .ops__body { grid-template-columns: 1fr; }
  .ops__nav { flex-direction: row; display: flex; overflow-x: auto; border-right: 0; border-bottom: 1px solid var(--gs-border); }
  .ops__main { padding: 18px 14px 40px; }
}
</style>
