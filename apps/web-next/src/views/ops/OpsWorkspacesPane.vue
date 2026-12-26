<script setup lang="ts">
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Copy,
  FileSearch,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Zap,
} from '@lucide/vue';
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import {
  eraseOpsCooperationIntent,
  getOpsAlerts,
  getOpsChannelRuntimeSummary,
  getOpsOverview,
  getOpsProviderHealth,
  getOpsWorkspaceAttribution,
  getOpsWorkspaceDetail,
  getOpsWorkspaceFollowupClass,
  getOpsWorkspaceStorageQuota,
  listOpsAuditLogs,
  listOpsCooperationIntents,
  listOpsProviders,
  listOpsSchedules,
  listOpsSources,
  listOpsWorkspaces,
  OpsApiError,
  pauseOpsSchedule,
  previewOpsCooperationErasure,
  refreshOpsProviderHealth,
  setOpsProviderStatus,
  setOpsSourceStatus,
  setOpsWorkspaceStatus,
  triggerOpsSchedule,
  unpauseOpsSchedule,
  updateOpsCooperationIntent,
  updateOpsWorkspaceStorageQuota,
} from '@/api/domains/ops';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { copyText } from '@/utils/clipboard';

const props = defineProps<{
  selectedWorkspaceId: string;
}>();

const emit = defineEmits<{
  'select-workspace': [payload: { workspaceId: string; targetTab?: 'dispatch' | 'quarantine' }];
  'session-expired': [];
}>();

const { t } = useI18n();
const emailSchema = z.email();
const uuidSchema = z.uuid();

type SubViewKey = 'workspaces' | 'providers' | 'schedules' | 'cooperation';

const subTab = ref<SubViewKey>('workspaces');
const subTabOptions = computed<TabOption[]>(() => [
  { value: 'workspaces', label: t('opsDesk.workspaces.subTabs.workspaces') },
  { value: 'providers', label: t('opsDesk.workspaces.subTabs.providers') },
  { value: 'schedules', label: t('opsDesk.workspaces.subTabs.schedules') },
  { value: 'cooperation', label: t('opsDesk.workspaces.subTabs.cooperation') },
]);

// ── 顶部全站态势（Overview + Alerts + Channel Runtime） ──
const postureLoading = ref(false);
const overviewData = ref<Record<string, unknown> | null>(null);
const alertsData = ref<{
  status?: string;
  counts?: { critical: number; warn: number; ok: number };
  alerts?: Array<{
    code: string;
    title: string;
    severity: string;
    summary: string;
    remediation: string;
  }>;
} | null>(null);
const channelSummary = ref<Record<string, unknown> | null>(null);
const alertsExpanded = ref(false);

// ── 子视图 1：工作空间治理 ──
interface WorkspaceListRow {
  id: string;
  name: string;
  status: string;
  status_updated_at?: string | null;
  status_note?: string | null;
  created_at?: string | null;
  members?: string | number;
}
const workspacesLoading = ref(false);
const workspaces = ref<WorkspaceListRow[]>([]);
const workspaceSearch = ref('');
const workspaceStatusFilter = ref('ALL');

const wsDrawerOpen = ref(false);
const wsDrawerLoading = ref(false);
const wsDrawerError = ref('');
const activeWorkspaceId = ref('');
const wsDetail = ref<Record<string, unknown> | null>(null);
const wsQuota = ref<Record<string, unknown> | null>(null);
const wsFollowup = ref<Record<string, unknown> | null>(null);
const wsAttribution = ref<Record<string, unknown> | null>(null);

const quotaMaxDocsWs = ref('');
const quotaMaxDocsCompany = ref('');
const quotaMaxMb = ref('');
const quotaMaxExports = ref('');
const quotaSaving = ref(false);
const quotaError = ref('');

const wsStatusDialogOpen = ref(false);
const wsTargetStatus = ref('ACTIVE');
const wsStatusNote = ref('');
const wsStatusError = ref('');
const wsStatusSaving = ref(false);

// ── 子视图 2：供应商与源站健康 ──
const providersLoading = ref(false);
const providers = ref<Array<Record<string, unknown>>>([]);
const providerHealth = ref<Record<string, unknown> | null>(null);
const refreshingHealth = ref(false);
const sources = ref<Array<Record<string, unknown>>>([]);
const sourceSearch = ref('');
const sourceStatusFilter = ref('ALL');

const providerDialogOpen = ref(false);
const providerDialogTarget = ref<{ key: string; nextStatus: string } | null>(null);
const providerDialogBusy = ref(false);

const sourceDialogOpen = ref(false);
const sourceDialogTarget = ref<{ id: string; key: string; nextStatus: string } | null>(null);
const sourceDialogBusy = ref(false);

// ── 子视图 3：定时调度与审计 ──
const schedulesLoading = ref(false);
const schedules = ref<Array<Record<string, unknown>>>([]);
const scheduleBusyId = ref<string | null>(null);
const pauseDialogOpen = ref(false);
const pauseTargetId = ref('');
const pauseNote = ref('');
const pauseSubmitting = ref(false);
const triggerDialogOpen = ref(false);
const triggerTargetId = ref('');
const triggerSubmitting = ref(false);

const auditLoading = ref(false);
const auditEntries = ref<Array<Record<string, unknown>>>([]);
const auditRealm = ref<'all' | 'ops' | 'tenant' | 'service'>('ops');
const auditOnlySelectedWs = ref(false);

// ── 子视图 4：合作意向与合规擦除 ──
const coopLoading = ref(false);
const coopStatusFilter = ref('ALL');
const coopIntents = ref<Array<Record<string, unknown>>>([]);
const coopCounts = ref<Record<string, number>>({ NEW: 0, CONTACTED: 0, CLOSED: 0, ERASED: 0 });

const coopUpdateOpen = ref(false);
const coopUpdateTargetId = ref('');
const coopUpdateStatus = ref('CONTACTED');
const coopUpdateNote = ref('');
const coopUpdateBusy = ref(false);

const eraseEmail = ref('');
const erasePreviewBusy = ref(false);
const eraseError = ref('');
const eraseConfirmOpen = ref(false);
const erasePreviewCount = ref(0);
const erasePreviewToken = ref('');
const eraseConfirmBusy = ref(false);

function checkAuthError(err: unknown): boolean {
  if (err instanceof OpsApiError && err.status === 401) {
    emit('session-expired');
    return true;
  }
  return false;
}

function errorMessage(err: unknown): string {
  if (err instanceof OpsApiError) return err.message || t('opsDesk.common.unknownError');
  return t('opsDesk.common.unknownError');
}

function formatDateTime(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '—';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw : d.toLocaleString();
}

function safeJson(value: unknown): string {
  if (!value) return '—';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function handleCopy(text: string) {
  const ok = await copyText(text);
  if (ok) toast.success(t('opsDesk.common.copied'));
  else toast.error(t('opsDesk.common.copyFailed'));
}

// ── 1. 顶部态势加载 ──
async function loadPosture() {
  postureLoading.value = true;
  try {
    const [ov, al, ch] = await Promise.allSettled([
      getOpsOverview(),
      getOpsAlerts(),
      getOpsChannelRuntimeSummary(),
    ]);
    for (const r of [ov, al, ch]) {
      if (r.status === 'rejected' && checkAuthError(r.reason)) return;
    }
    if (ov.status === 'fulfilled') overviewData.value = ov.value;
    if (al.status === 'fulfilled') {
      alertsData.value = al.value as typeof alertsData.value;
    }
    if (ch.status === 'fulfilled') channelSummary.value = ch.value;
  } finally {
    postureLoading.value = false;
  }
}

const engineReady = computed(() => {
  const engine = overviewData.value?.engine as Record<string, unknown> | undefined;
  return Boolean(engine?.ready);
});

const deadDeliveries = computed(() => {
  const red = overviewData.value?.redLights as Record<string, unknown> | undefined;
  return typeof red?.deadDeliveries === 'number' ? red.deadDeliveries : -1;
});

const temporalReachable = computed(() => {
  const red = overviewData.value?.redLights as Record<string, unknown> | undefined;
  const temp = red?.temporal as Record<string, unknown> | undefined;
  return Boolean(temp?.reachable);
});

const alertCounts = computed(() => {
  const c = alertsData.value?.counts;
  return {
    critical: Number(c?.critical ?? 0),
    warn: Number(c?.warn ?? 0),
    ok: Number(c?.ok ?? 0),
  };
});

const channelRuntimeHealthy = computed(() => {
  if (!channelSummary.value) return false;
  const s = channelSummary.value;
  if (typeof s.ready === 'boolean') return s.ready;
  if (typeof s.healthy === 'boolean') return s.healthy;
  if (typeof s.status === 'string') return ['ok', 'ready', 'healthy'].includes(s.status.toLowerCase());
  return true;
});

function severityTone(sev: string): 'danger' | 'warning' | 'success' | 'neutral' {
  if (sev === 'CRITICAL') return 'danger';
  if (sev === 'WARN') return 'warning';
  if (sev === 'OK') return 'success';
  return 'neutral';
}

// ── 2. 工作空间治理 ──
async function loadWorkspaces() {
  workspacesLoading.value = true;
  try {
    const res = await listOpsWorkspaces();
    workspaces.value = Array.isArray(res?.workspaces)
      ? (res.workspaces as unknown as WorkspaceListRow[])
      : [];
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    workspacesLoading.value = false;
  }
}

const workspaceStatusFilterOptions = computed<SelectOption[]>(() => [
  { value: 'ALL', label: t('opsDesk.workspaces.ws.statusFilterAll') },
  { value: 'ACTIVE', label: 'ACTIVE' },
  { value: 'DISABLED', label: 'DISABLED' },
  { value: 'ARCHIVED', label: 'ARCHIVED' },
]);

const filteredWorkspaces = computed(() => {
  const q = workspaceSearch.value.trim().toLowerCase();
  return workspaces.value.filter((ws) => {
    if (workspaceStatusFilter.value !== 'ALL' && ws.status !== workspaceStatusFilter.value) {
      return false;
    }
    if (!q) return true;
    return ws.name.toLowerCase().includes(q) || ws.id.toLowerCase().includes(q);
  });
});

function wsStatusTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'ACTIVE') return 'success';
  if (status === 'DISABLED') return 'warning';
  if (status === 'ARCHIVED') return 'danger';
  return 'neutral';
}

async function openWorkspaceDrawer(workspaceId: string) {
  activeWorkspaceId.value = workspaceId;
  wsDrawerOpen.value = true;
  wsDrawerLoading.value = true;
  wsDrawerError.value = '';
  quotaError.value = '';
  try {
    const [detailRes, quotaRes, followupRes, attrRes] = await Promise.allSettled([
      getOpsWorkspaceDetail(workspaceId),
      getOpsWorkspaceStorageQuota(workspaceId),
      getOpsWorkspaceFollowupClass(workspaceId),
      getOpsWorkspaceAttribution(workspaceId),
    ]);
    for (const r of [detailRes, quotaRes, followupRes, attrRes]) {
      if (r.status === 'rejected' && checkAuthError(r.reason)) return;
    }
    if (detailRes.status === 'fulfilled') wsDetail.value = detailRes.value;
    else wsDrawerError.value = errorMessage(detailRes.reason);

    if (quotaRes.status === 'fulfilled') {
      wsQuota.value = quotaRes.value;
      const q = quotaRes.value;
      quotaMaxDocsWs.value = String(q.maxDocumentsPerWorkspace ?? '');
      quotaMaxDocsCompany.value = String(q.maxDocumentsPerCompany ?? '');
      const rawBytes = Number(q.maxBytesPerWorkspace ?? 0);
      quotaMaxMb.value = rawBytes > 0 ? String(Math.round(rawBytes / 1_048_576)) : '';
      quotaMaxExports.value = String(q.maxExportsPerDay ?? '');
    }
    wsFollowup.value = followupRes.status === 'fulfilled' ? followupRes.value : null;
    wsAttribution.value = attrRes.status === 'fulfilled' ? attrRes.value : null;
  } finally {
    wsDrawerLoading.value = false;
  }
}

const activeWsRecord = computed(() => (wsDetail.value?.workspace ?? null) as Record<string, unknown> | null);
const activeWsSaasCounts = computed(() => (wsDetail.value?.saasCounts ?? null) as Record<string, unknown> | null);
const activeWsEngineCounts = computed(() => {
  const eng = wsDetail.value?.engine as Record<string, unknown> | undefined;
  return (eng?.counts ?? null) as Record<string, unknown> | null;
});
const activeWsEngineDocs = computed(() => {
  const eng = wsDetail.value?.engine as Record<string, unknown> | undefined;
  return (eng?.sellerDocuments ?? null) as Record<string, unknown> | null;
});

const workspaceTargetStatusOptions: SelectOption[] = [
  { value: 'ACTIVE', label: 'ACTIVE' },
  { value: 'DISABLED', label: 'DISABLED' },
  { value: 'ARCHIVED', label: 'ARCHIVED' },
];

function openWsStatusDialog() {
  const current = String(activeWsRecord.value?.status ?? 'ACTIVE');
  wsTargetStatus.value = current === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
  wsStatusNote.value = '';
  wsStatusError.value = '';
  wsStatusDialogOpen.value = true;
}

async function submitWsStatusChange() {
  if (!activeWorkspaceId.value || wsStatusSaving.value) return;
  const note = wsStatusNote.value.trim();
  if (note.toUpperCase() === 'PURGED') {
    wsStatusError.value = t('opsDesk.workspaces.ws.statusDialog.validationPurged');
    return;
  }
  wsStatusError.value = '';
  wsStatusSaving.value = true;
  try {
    await setOpsWorkspaceStatus(activeWorkspaceId.value, wsTargetStatus.value, note || undefined);
    wsStatusDialogOpen.value = false;
    toast.success(t('opsDesk.workspaces.ws.statusDialog.success'));
    await Promise.all([loadWorkspaces(), openWorkspaceDrawer(activeWorkspaceId.value)]);
  } catch (err) {
    if (!checkAuthError(err)) wsStatusError.value = errorMessage(err);
  } finally {
    wsStatusSaving.value = false;
  }
}

async function submitStorageQuota() {
  if (!activeWorkspaceId.value || quotaSaving.value) return;
  const maxDocsWs = Number(quotaMaxDocsWs.value);
  const maxDocsCo = Number(quotaMaxDocsCompany.value);
  const maxMb = Number(quotaMaxMb.value);
  const maxExp = quotaMaxExports.value.trim() ? Number(quotaMaxExports.value) : undefined;
  if (
    !Number.isInteger(maxDocsWs) ||
    maxDocsWs < 1 ||
    maxDocsWs > 100_000 ||
    !Number.isInteger(maxDocsCo) ||
    maxDocsCo < 1 ||
    maxDocsCo > maxDocsWs ||
    !Number.isInteger(maxMb) ||
    maxMb < 1 ||
    maxMb > 1_048_576 ||
    (maxExp !== undefined && (!Number.isInteger(maxExp) || maxExp < 1 || maxExp > 1000))
  ) {
    quotaError.value = t('opsDesk.workspaces.ws.drawer.quotaValidation');
    return;
  }
  quotaError.value = '';
  quotaSaving.value = true;
  try {
    await updateOpsWorkspaceStorageQuota(activeWorkspaceId.value, {
      maxDocumentsPerWorkspace: maxDocsWs,
      maxDocumentsPerCompany: maxDocsCo,
      maxBytesPerWorkspace: maxMb * 1_048_576,
      ...(maxExp !== undefined ? { maxExportsPerDay: maxExp } : {}),
    });
    toast.success(t('opsDesk.workspaces.ws.drawer.quotaSaved'));
    await openWorkspaceDrawer(activeWorkspaceId.value);
  } catch (err) {
    if (!checkAuthError(err)) quotaError.value = errorMessage(err);
  } finally {
    quotaSaving.value = false;
  }
}

// ── 3. 供应商与源站健康 ──
const sourceStatusOptions = computed<SelectOption[]>(() => [
  { value: 'ALL', label: t('opsDesk.common.all') },
  { value: 'ACTIVE', label: 'ACTIVE' },
  { value: 'PAUSED', label: 'PAUSED' },
  { value: 'ARCHIVED', label: 'ARCHIVED' },
  { value: 'RETIRED', label: 'RETIRED' },
]);

async function loadProvidersAndSources() {
  providersLoading.value = true;
  try {
    const [provRes, healthRes, srcRes] = await Promise.allSettled([
      listOpsProviders(),
      getOpsProviderHealth(uuidSchema.safeParse(props.selectedWorkspaceId).success ? props.selectedWorkspaceId : undefined),
      listOpsSources({
        status: sourceStatusFilter.value === 'ALL' ? undefined : sourceStatusFilter.value,
        q: sourceSearch.value.trim() || undefined,
        limit: 100,
      }),
    ]);
    for (const r of [provRes, healthRes, srcRes]) {
      if (r.status === 'rejected' && checkAuthError(r.reason)) return;
    }
    if (provRes.status === 'fulfilled') {
      providers.value = Array.isArray(provRes.value?.providers) ? provRes.value.providers : [];
    }
    if (healthRes.status === 'fulfilled') {
      providerHealth.value = healthRes.value;
    }
    if (srcRes.status === 'fulfilled') {
      sources.value = Array.isArray(srcRes.value?.sources) ? srcRes.value.sources : [];
    }
  } finally {
    providersLoading.value = false;
  }
}

async function handleRefreshProviderHealth() {
  if (refreshingHealth.value) return;
  refreshingHealth.value = true;
  try {
    const wid = uuidSchema.safeParse(props.selectedWorkspaceId).success ? props.selectedWorkspaceId : undefined;
    providerHealth.value = await refreshOpsProviderHealth(wid);
    toast.success(t('opsDesk.workspaces.providers.healthRefreshed'));
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    refreshingHealth.value = false;
  }
}

function openProviderToggleDialog(key: string, currentStatus: string) {
  providerDialogTarget.value = {
    key,
    nextStatus: currentStatus === 'ENABLED' ? 'DISABLED' : 'ENABLED',
  };
  providerDialogOpen.value = true;
}

async function submitProviderToggle() {
  const target = providerDialogTarget.value;
  if (!target || providerDialogBusy.value) return;
  providerDialogBusy.value = true;
  try {
    await setOpsProviderStatus(target.key, target.nextStatus);
    providerDialogOpen.value = false;
    toast.success(t('opsDesk.workspaces.providers.toggleSuccess'));
    await loadProvidersAndSources();
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    providerDialogBusy.value = false;
  }
}

function openSourceStatusDialog(id: string, key: string, nextStatus: string) {
  sourceDialogTarget.value = { id, key, nextStatus };
  sourceDialogOpen.value = true;
}

async function submitSourceStatus() {
  const target = sourceDialogTarget.value;
  if (!target || sourceDialogBusy.value) return;
  sourceDialogBusy.value = true;
  try {
    await setOpsSourceStatus(target.id, target.nextStatus);
    sourceDialogOpen.value = false;
    toast.success(t('opsDesk.workspaces.providers.sourceSuccess'));
    await loadProvidersAndSources();
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    sourceDialogBusy.value = false;
  }
}

// ── 4. 定时调度与审计 ──
const auditRealmOptions = computed<SelectOption[]>(() => [
  { value: 'all', label: t('opsDesk.workspaces.schedules.realmAll') },
  { value: 'ops', label: t('opsDesk.workspaces.schedules.realmOps') },
  { value: 'tenant', label: t('opsDesk.workspaces.schedules.realmTenant') },
  { value: 'service', label: t('opsDesk.workspaces.schedules.realmService') },
]);

async function loadSchedules() {
  schedulesLoading.value = true;
  try {
    const res = await listOpsSchedules();
    const list = Array.isArray(res?.schedules) ? (res.schedules as Array<Record<string, unknown>>) : [];
    schedules.value = list;
  } catch (err) {
    if (!checkAuthError(err)) {
      schedules.value = [];
      toast.error(errorMessage(err));
    }
  } finally {
    schedulesLoading.value = false;
  }
}

function scheduleIdOf(item: Record<string, unknown>): string {
  return String(item.scheduleId ?? item.id ?? '');
}

function isSchedulePaused(item: Record<string, unknown>): boolean {
  if (typeof item.paused === 'boolean') return item.paused;
  const state = item.state as Record<string, unknown> | undefined;
  return Boolean(state?.paused);
}

function openPauseDialog(id: string) {
  pauseTargetId.value = id;
  pauseNote.value = '';
  pauseDialogOpen.value = true;
}

async function submitPauseSchedule() {
  if (!pauseTargetId.value || pauseSubmitting.value) return;
  pauseSubmitting.value = true;
  try {
    await pauseOpsSchedule(pauseTargetId.value, pauseNote.value.trim() || undefined);
    pauseDialogOpen.value = false;
    toast.success(t('opsDesk.workspaces.schedules.pauseSuccess'));
    await loadSchedules();
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    pauseSubmitting.value = false;
  }
}

async function handleUnpauseSchedule(id: string) {
  scheduleBusyId.value = id;
  try {
    await unpauseOpsSchedule(id);
    toast.success(t('opsDesk.workspaces.schedules.unpauseSuccess'));
    await loadSchedules();
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    scheduleBusyId.value = null;
  }
}

function openTriggerDialog(id: string) {
  triggerTargetId.value = id;
  triggerDialogOpen.value = true;
}

async function submitTriggerSchedule() {
  if (!triggerTargetId.value || triggerSubmitting.value) return;
  triggerSubmitting.value = true;
  try {
    await triggerOpsSchedule(triggerTargetId.value);
    triggerDialogOpen.value = false;
    toast.success(t('opsDesk.workspaces.schedules.triggerSuccess'));
    await loadSchedules();
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    triggerSubmitting.value = false;
  }
}

async function loadAuditLogs() {
  auditLoading.value = true;
  try {
    const wid =
      auditOnlySelectedWs.value && uuidSchema.safeParse(props.selectedWorkspaceId).success
        ? props.selectedWorkspaceId
        : undefined;
    const res = await listOpsAuditLogs({
      limit: 100,
      realm: auditRealm.value === 'all' ? undefined : auditRealm.value,
      workspaceId: wid,
    });
    auditEntries.value = Array.isArray(res?.entries) ? res.entries : [];
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    auditLoading.value = false;
  }
}

// ── 5. 合作意向与合规擦除 ──
const coopStatusFilterOptions = computed<SelectOption[]>(() => [
  { value: 'ALL', label: t('opsDesk.common.all') },
  { value: 'NEW', label: t('opsDesk.workspaces.cooperation.statusLabels.NEW') },
  { value: 'CONTACTED', label: t('opsDesk.workspaces.cooperation.statusLabels.CONTACTED') },
  { value: 'CLOSED', label: t('opsDesk.workspaces.cooperation.statusLabels.CLOSED') },
  { value: 'ERASED', label: t('opsDesk.workspaces.cooperation.statusLabels.ERASED') },
]);

const coopUpdateStatusOptions = computed<SelectOption[]>(() => [
  { value: 'NEW', label: t('opsDesk.workspaces.cooperation.statusLabels.NEW') },
  { value: 'CONTACTED', label: t('opsDesk.workspaces.cooperation.statusLabels.CONTACTED') },
  { value: 'CLOSED', label: t('opsDesk.workspaces.cooperation.statusLabels.CLOSED') },
]);

async function loadCooperationIntents() {
  coopLoading.value = true;
  try {
    const res = await listOpsCooperationIntents({
      status: coopStatusFilter.value === 'ALL' ? undefined : coopStatusFilter.value,
      limit: 50,
      offset: 0,
    });
    coopIntents.value = Array.isArray(res?.intents)
      ? (res.intents as Array<Record<string, unknown>>)
      : [];
    if (res?.counts && typeof res.counts === 'object') {
      coopCounts.value = res.counts as Record<string, number>;
    }
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    coopLoading.value = false;
  }
}

function coopStatusTone(status: string): 'info' | 'warning' | 'success' | 'neutral' {
  if (status === 'NEW') return 'info';
  if (status === 'CONTACTED') return 'warning';
  if (status === 'CLOSED') return 'success';
  return 'neutral';
}

function openCoopUpdateDialog(row: Record<string, unknown>) {
  coopUpdateTargetId.value = String(row.id ?? '');
  const st = String(row.status ?? 'NEW');
  coopUpdateStatus.value = st === 'NEW' || st === 'CONTACTED' || st === 'CLOSED' ? st : 'CONTACTED';
  coopUpdateNote.value = typeof row.note === 'string' ? row.note : '';
  coopUpdateOpen.value = true;
}

async function submitCoopUpdate() {
  if (!coopUpdateTargetId.value || coopUpdateBusy.value) return;
  coopUpdateBusy.value = true;
  try {
    await updateOpsCooperationIntent(coopUpdateTargetId.value, {
      status: coopUpdateStatus.value,
      note: coopUpdateNote.value,
    });
    coopUpdateOpen.value = false;
    toast.success(t('opsDesk.workspaces.cooperation.updateDialog.success'));
    await loadCooperationIntents();
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    coopUpdateBusy.value = false;
  }
}

async function handlePreviewErasure() {
  eraseError.value = '';
  const trimmed = eraseEmail.value.trim();
  if (!emailSchema.safeParse(trimmed).success) {
    eraseError.value = t('opsDesk.workspaces.cooperation.erasure.validationEmail');
    return;
  }
  erasePreviewBusy.value = true;
  try {
    const res = await previewOpsCooperationErasure(trimmed);
    const count = Number(res?.count ?? 0);
    const token = typeof res?.previewToken === 'string' ? res.previewToken : '';
    if (count <= 0 || !token) {
      toast.info(t('opsDesk.workspaces.cooperation.erasure.zeroMatches'));
      return;
    }
    erasePreviewCount.value = count;
    erasePreviewToken.value = token;
    eraseConfirmOpen.value = true;
  } catch (err) {
    if (!checkAuthError(err)) eraseError.value = errorMessage(err);
  } finally {
    erasePreviewBusy.value = false;
  }
}

async function submitErasureConfirm() {
  if (!erasePreviewToken.value || eraseConfirmBusy.value) return;
  eraseConfirmBusy.value = true;
  try {
    const res = await eraseOpsCooperationIntent(eraseEmail.value.trim(), erasePreviewToken.value);
    const count = Number(res?.count ?? erasePreviewCount.value);
    eraseConfirmOpen.value = false;
    eraseEmail.value = '';
    erasePreviewToken.value = '';
    toast.success(t('opsDesk.workspaces.cooperation.erasure.success', { count }));
    await loadCooperationIntents();
  } catch (err) {
    if (!checkAuthError(err)) toast.error(errorMessage(err));
  } finally {
    eraseConfirmBusy.value = false;
  }
}

async function loadSubView(view: SubViewKey) {
  if (view === 'workspaces') await loadWorkspaces();
  else if (view === 'providers') await loadProvidersAndSources();
  else if (view === 'schedules') await Promise.all([loadSchedules(), loadAuditLogs()]);
  else if (view === 'cooperation') await loadCooperationIntents();
}

watch(subTab, (next) => {
  void loadSubView(next);
});

watch([auditRealm, auditOnlySelectedWs], () => {
  if (subTab.value === 'schedules') void loadAuditLogs();
});

watch(coopStatusFilter, () => {
  if (subTab.value === 'cooperation') void loadCooperationIntents();
});

onMounted(() => {
  void Promise.all([loadPosture(), loadWorkspaces()]);
});
</script>

<template>
  <section class="space-y-5" data-gs="ops-workspaces-pane">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 class="font-display text-lg font-semibold tracking-[-0.015em] text-ink-primary">
          {{ t('opsDesk.workspaces.title') }}
        </h2>
        <p class="mt-0.5 text-xs text-ink-secondary">
          {{ t('opsDesk.workspaces.subtitle') }}
        </p>
      </div>
      <UiButton variant="outline" size="xs" :loading="postureLoading" @click="loadPosture(); loadSubView(subTab)">
        <RefreshCw class="size-3.5" :stroke-width="1.7" />
        <span>{{ t('opsDesk.workspaces.refreshAll') }}</span>
      </UiButton>
    </div>

    <!-- 暖杏态势托盘（Overview + Alerts + Channel Runtime） -->
    <div class="gs-warm-tray space-y-3 p-4" data-gs="ops-posture-tray">
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div class="rounded-md border border-border-subtle bg-surface p-3.5">
          <div class="flex items-center justify-between text-xs text-ink-secondary">
            <span>{{ t('opsDesk.workspaces.tray.engineTitle') }}</span>
            <Activity class="size-3.5 text-brand-primary" :stroke-width="1.75" />
          </div>
          <div class="mt-2 flex items-center gap-2">
            <UiBadge :tone="engineReady ? 'success' : 'danger'" dot>
              {{ engineReady ? t('opsDesk.workspaces.tray.engineReady') : t('opsDesk.workspaces.tray.engineDegraded') }}
            </UiBadge>
          </div>
        </div>

        <div class="rounded-md border border-border-subtle bg-surface p-3.5">
          <div class="flex items-center justify-between text-xs text-ink-secondary">
            <span>{{ t('opsDesk.workspaces.tray.alertsTitle') }}</span>
            <AlertTriangle class="size-3.5 text-brass-accent" :stroke-width="1.75" />
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-1.5">
            <UiBadge :tone="severityTone(alertsData?.status || 'OK')" dot>
              {{ alertsData?.status || '—' }}
            </UiBadge>
            <span class="gs-tabular text-[11px] text-ink-secondary">
              {{ t('opsDesk.workspaces.tray.alertsSummary', alertCounts) }}
            </span>
          </div>
        </div>

        <div class="rounded-md border border-border-subtle bg-surface p-3.5">
          <div class="flex items-center justify-between text-xs text-ink-secondary">
            <span>{{ t('opsDesk.workspaces.tray.channelTitle') }}</span>
            <Zap class="size-3.5 text-brand-primary" :stroke-width="1.75" />
          </div>
          <div class="mt-2">
            <UiBadge :tone="channelRuntimeHealthy ? 'success' : 'warning'" dot>
              {{ channelRuntimeHealthy ? t('opsDesk.workspaces.tray.channelHealthy') : t('opsDesk.workspaces.tray.channelDegraded') }}
            </UiBadge>
          </div>
        </div>

        <div class="rounded-md border border-border-subtle bg-surface p-3.5">
          <div class="flex items-center justify-between text-xs text-ink-secondary">
            <span>{{ t('opsDesk.workspaces.tray.outboxTitle') }}</span>
            <ShieldAlert class="size-3.5 text-cinnabar-accent" :stroke-width="1.75" />
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-1.5">
            <UiBadge :tone="deadDeliveries > 0 ? 'danger' : deadDeliveries === 0 ? 'success' : 'neutral'" class="gs-tabular">
              {{
                deadDeliveries >= 0
                  ? t('opsDesk.workspaces.tray.deadCount', { count: deadDeliveries })
                  : t('opsDesk.workspaces.tray.deadUnavailable')
              }}
            </UiBadge>
            <UiBadge :tone="temporalReachable ? 'success' : 'warning'">
              {{ temporalReachable ? t('opsDesk.workspaces.tray.temporalOk') : t('opsDesk.workspaces.tray.temporalDown') }}
            </UiBadge>
          </div>
        </div>
      </div>

      <!-- 告警明细折叠条 -->
      <div v-if="alertsData?.alerts?.length">
        <button
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-brand-ink hover:underline"
          @click="alertsExpanded = !alertsExpanded"
        >
          <ChevronUp v-if="alertsExpanded" class="size-3.5" :stroke-width="1.8" />
          <ChevronDown v-else class="size-3.5" :stroke-width="1.8" />
          <span>
            {{
              alertsExpanded
                ? t('opsDesk.workspaces.tray.alertsToggleHide')
                : t('opsDesk.workspaces.tray.alertsToggleShow', { count: alertsData.alerts.length })
            }}
          </span>
        </button>

        <div v-if="alertsExpanded" class="mt-2.5 grid gap-2 sm:grid-cols-2">
          <div
            v-for="item in alertsData.alerts"
            :key="item.code"
            class="rounded-md border border-border-subtle bg-surface p-3 text-xs"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-ink-primary">{{ item.title }}</span>
              <UiBadge :tone="severityTone(item.severity)">{{ item.severity }}</UiBadge>
            </div>
            <p class="mt-1 text-ink-secondary">{{ item.summary }}</p>
            <p class="mt-1 text-[11px] text-ink-muted">
              {{ t('opsDesk.workspaces.tray.remediationPrefix') }}{{ item.remediation }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <!-- 4 子视图切换 -->
    <UiTabs v-model="subTab" :items="subTabOptions" />

    <!-- ========== 子视图 1：工作空间治理 ========== -->
    <div v-if="subTab === 'workspaces'" class="space-y-3" data-gs="ops-subview-workspaces">
      <div class="gs-card flex flex-wrap items-center justify-between gap-2.5 p-3.5">
        <div class="flex flex-1 flex-wrap items-center gap-2">
          <input
            v-model="workspaceSearch"
            type="text"
            :placeholder="t('opsDesk.workspaces.ws.searchPlaceholder')"
            class="h-8.5 min-w-[220px] flex-1 rounded-sm border border-border-default bg-surface px-3 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
          />
          <UiSelect v-model="workspaceStatusFilter" :options="workspaceStatusFilterOptions" />
        </div>
        <span class="gs-tabular text-xs text-ink-muted">
          {{ t('opsDesk.workspaces.ws.totalCount', { count: filteredWorkspaces.length }) }}
        </span>
      </div>

      <div v-if="workspacesLoading" class="gs-card flex items-center justify-center gap-2 py-10 text-xs text-ink-secondary">
        <Loader2 class="size-4 animate-spin text-brand-primary" :stroke-width="1.75" />
        <span>{{ t('common.loading') }}</span>
      </div>

      <div v-else-if="filteredWorkspaces.length === 0" class="gs-card px-6 py-10 text-center text-xs text-ink-secondary">
        {{ t('opsDesk.workspaces.ws.empty') }}
      </div>

      <div v-else class="gs-table-shell overflow-x-auto">
        <table class="w-full min-w-[840px] border-collapse text-left">
          <thead class="gs-table-head">
            <tr>
              <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.ws.colName') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.ws.colStatus') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.ws.colMembers') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.ws.colCreated') }}</th>
              <th class="px-4 py-2.5 text-right">{{ t('opsDesk.workspaces.ws.colActions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="ws in filteredWorkspaces" :key="ws.id" class="gs-table-row">
              <td class="px-4 py-3">
                <div class="text-xs font-semibold text-ink-primary">{{ ws.name }}</div>
                <div class="mt-0.5 flex items-center gap-1">
                  <span class="font-mono text-[11px] text-ink-muted">{{ ws.id }}</span>
                  <button
                    type="button"
                    class="inline-flex size-5 cursor-pointer items-center justify-center rounded-xs text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
                    :title="t('opsDesk.common.copy')"
                    @click="handleCopy(ws.id)"
                  >
                    <Copy class="size-3" :stroke-width="1.6" />
                  </button>
                </div>
              </td>
              <td class="px-4 py-3">
                <UiBadge :tone="wsStatusTone(ws.status)" dot>{{ ws.status }}</UiBadge>
                <div v-if="ws.status_note" class="mt-0.5 text-[11px] text-ink-muted">{{ ws.status_note }}</div>
              </td>
              <td class="gs-tabular px-4 py-3 font-mono text-xs text-ink-secondary">
                {{ ws.members ?? '0' }}
              </td>
              <td class="gs-tabular px-4 py-3 text-xs text-ink-secondary">
                {{ formatDateTime(ws.created_at) }}
              </td>
              <td class="px-4 py-3">
                <div class="flex flex-wrap items-center justify-end gap-1.5">
                  <UiButton
                    variant="outline"
                    size="xs"
                    @click="emit('select-workspace', { workspaceId: ws.id, targetTab: 'dispatch' })"
                  >
                    {{ t('opsDesk.workspaces.ws.btnToDispatch') }}
                  </UiButton>
                  <UiButton
                    variant="outline"
                    size="xs"
                    @click="emit('select-workspace', { workspaceId: ws.id, targetTab: 'quarantine' })"
                  >
                    {{ t('opsDesk.workspaces.ws.btnToQuarantine') }}
                  </UiButton>
                  <UiButton variant="secondary" size="xs" @click="openWorkspaceDrawer(ws.id)">
                    <FileSearch class="size-3" :stroke-width="1.7" />
                    <span>{{ t('opsDesk.workspaces.ws.btnInspect') }}</span>
                  </UiButton>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- ========== 子视图 2：供应商与源站健康 ========== -->
    <div v-else-if="subTab === 'providers'" class="space-y-5" data-gs="ops-subview-providers">
      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-ink-primary">
            {{ t('opsDesk.workspaces.providers.providersTitle') }}
          </h3>
          <UiButton variant="outline" size="xs" :loading="refreshingHealth" @click="handleRefreshProviderHealth">
            <RefreshCw class="size-3.5" :stroke-width="1.7" />
            <span>
              {{ refreshingHealth ? t('opsDesk.workspaces.providers.refreshingHealth') : t('opsDesk.workspaces.providers.refreshHealthBtn') }}
            </span>
          </UiButton>
        </div>

        <div v-if="providersLoading" class="gs-card flex items-center justify-center gap-2 py-8 text-xs text-ink-secondary">
          <Loader2 class="size-4 animate-spin text-brand-primary" :stroke-width="1.75" />
          <span>{{ t('common.loading') }}</span>
        </div>

        <div v-else-if="providers.length === 0" class="gs-card px-6 py-8 text-center text-xs text-ink-secondary">
          {{ t('opsDesk.workspaces.providers.emptyProviders') }}
        </div>

        <div v-else class="gs-table-shell overflow-x-auto">
          <table class="w-full min-w-[700px] border-collapse text-left">
            <thead class="gs-table-head">
              <tr>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colKey') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colClass') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colCost') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colStatus') }}</th>
                <th class="px-4 py-2.5 text-right">{{ t('opsDesk.workspaces.providers.colAction') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in providers" :key="String(p.key)" class="gs-table-row">
                <td class="px-4 py-2.5 font-mono text-xs font-medium text-ink-primary">{{ p.key }}</td>
                <td class="px-4 py-2.5 text-xs text-ink-secondary">{{ p.class || '—' }}</td>
                <td class="gs-tabular px-4 py-2.5 font-mono text-xs text-ink-secondary">{{ p.cost_per_call_cents ?? 0 }}</td>
                <td class="px-4 py-2.5">
                  <UiBadge :tone="p.status === 'ENABLED' ? 'success' : 'warning'" dot>{{ p.status }}</UiBadge>
                </td>
                <td class="px-4 py-2.5 text-right">
                  <UiButton
                    :variant="p.status === 'ENABLED' ? 'outline' : 'emerald'"
                    size="xs"
                    @click="openProviderToggleDialog(String(p.key), String(p.status))"
                  >
                    {{ p.status === 'ENABLED' ? t('opsDesk.workspaces.providers.btnDisable') : t('opsDesk.workspaces.providers.btnEnable') }}
                  </UiButton>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="providerHealth" class="gs-card p-3.5">
          <div class="mb-1.5 text-xs font-semibold text-ink-secondary">
            {{ t('opsDesk.workspaces.providers.healthSummaryTitle') }}
          </div>
          <pre class="max-h-40 overflow-auto rounded-sm bg-shell p-2.5 font-mono text-[11px] text-ink-primary">{{ safeJson(providerHealth) }}</pre>
        </div>
      </div>

      <!-- 监测源站 -->
      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-ink-primary">
            {{ t('opsDesk.workspaces.providers.sourcesTitle') }}
          </h3>
          <div class="flex flex-wrap items-center gap-2">
            <input
              v-model="sourceSearch"
              type="text"
              :placeholder="t('opsDesk.workspaces.providers.sourceSearchPlaceholder')"
              class="h-8 rounded-sm border border-border-default bg-surface px-3 text-xs text-ink-primary placeholder:text-ink-muted"
              @keyup.enter="loadProvidersAndSources"
            />
            <UiSelect v-model="sourceStatusFilter" :options="sourceStatusOptions" />
            <UiButton variant="outline" size="xs" @click="loadProvidersAndSources">
              {{ t('opsDesk.common.query') }}
            </UiButton>
          </div>
        </div>

        <div v-if="sources.length === 0" class="gs-card px-6 py-8 text-center text-xs text-ink-secondary">
          {{ t('opsDesk.workspaces.providers.emptySources') }}
        </div>

        <div v-else class="gs-table-shell overflow-x-auto">
          <table class="w-full min-w-[780px] border-collapse text-left">
            <thead class="gs-table-head">
              <tr>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colSourceKey') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colProvider') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colCounts') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.providers.colSourceStatus') }}</th>
                <th class="px-4 py-2.5 text-right">{{ t('opsDesk.workspaces.providers.colSourceAction') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in sources" :key="String(s.id)" class="gs-table-row">
                <td class="px-4 py-2.5">
                  <div class="text-xs font-medium text-ink-primary">{{ s.label || s.source_key }}</div>
                  <div class="font-mono text-[11px] text-ink-muted">{{ s.source_key }}</div>
                </td>
                <td class="px-4 py-2.5 font-mono text-xs text-ink-secondary">{{ s.provider_key }}</td>
                <td class="gs-tabular px-4 py-2.5 font-mono text-xs text-ink-secondary">
                  {{ s.fetch_count ?? 0 }} / {{ s.entity_count ?? 0 }}
                </td>
                <td class="px-4 py-2.5">
                  <UiBadge :tone="s.status === 'ACTIVE' ? 'success' : s.status === 'PAUSED' ? 'warning' : 'neutral'">
                    {{ s.status }}
                  </UiBadge>
                </td>
                <td class="px-4 py-2.5 text-right">
                  <div class="flex justify-end gap-1">
                    <UiButton
                      v-if="s.status !== 'ACTIVE' && s.status !== 'RETIRED'"
                      variant="emerald"
                      size="xs"
                      @click="openSourceStatusDialog(String(s.id), String(s.source_key), 'ACTIVE')"
                    >
                      ACTIVE
                    </UiButton>
                    <UiButton
                      v-if="s.status === 'ACTIVE'"
                      variant="outline"
                      size="xs"
                      @click="openSourceStatusDialog(String(s.id), String(s.source_key), 'PAUSED')"
                    >
                      PAUSED
                    </UiButton>
                    <UiButton
                      v-if="s.status !== 'ARCHIVED' && s.status !== 'RETIRED'"
                      variant="secondary"
                      size="xs"
                      @click="openSourceStatusDialog(String(s.id), String(s.source_key), 'ARCHIVED')"
                    >
                      ARCHIVED
                    </UiButton>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- ========== 子视图 3：定时调度与审计 ========== -->
    <div v-else-if="subTab === 'schedules'" class="space-y-5" data-gs="ops-subview-schedules">
      <div class="space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="text-sm font-semibold text-ink-primary">
            {{ t('opsDesk.workspaces.schedules.schedulesTitle') }}
          </h3>
          <UiButton variant="outline" size="xs" :loading="schedulesLoading" @click="loadSchedules">
            <RefreshCw class="size-3.5" :stroke-width="1.7" />
            <span>{{ t('opsDesk.common.refresh') }}</span>
          </UiButton>
        </div>

        <div v-if="schedules.length === 0" class="gs-card px-6 py-8 text-center text-xs text-ink-secondary">
          {{ t('opsDesk.workspaces.schedules.emptySchedules') }}
        </div>

        <div v-else class="gs-table-shell overflow-x-auto">
          <table class="w-full min-w-[760px] border-collapse text-left">
            <thead class="gs-table-head">
              <tr>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colScheduleId') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colSpec') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colNextRun') }}</th>
                <th class="px-4 py-2.5 text-right">{{ t('opsDesk.workspaces.schedules.colActions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in schedules" :key="scheduleIdOf(item)" class="gs-table-row">
                <td class="px-4 py-2.5 font-mono text-xs font-medium text-ink-primary">
                  {{ scheduleIdOf(item) }}
                </td>
                <td class="px-4 py-2.5">
                  <UiBadge :tone="isSchedulePaused(item) ? 'warning' : 'success'" dot>
                    {{ isSchedulePaused(item) ? t('opsDesk.workspaces.schedules.pausedTag') : t('opsDesk.workspaces.schedules.runningTag') }}
                  </UiBadge>
                  <div v-if="item.note" class="mt-0.5 text-[11px] text-ink-muted">{{ item.note }}</div>
                </td>
                <td class="gs-tabular px-4 py-2.5 text-xs text-ink-secondary">
                  {{ formatDateTime(item.nextActionTime || item.nextRunAt) }}
                </td>
                <td class="px-4 py-2.5 text-right">
                  <div class="flex justify-end gap-1.5">
                    <UiButton
                      v-if="!isSchedulePaused(item)"
                      variant="outline"
                      size="xs"
                      @click="openPauseDialog(scheduleIdOf(item))"
                    >
                      <Pause class="size-3" :stroke-width="1.7" />
                      <span>{{ t('opsDesk.workspaces.schedules.btnPause') }}</span>
                    </UiButton>
                    <UiButton
                      v-else
                      variant="emerald"
                      size="xs"
                      :loading="scheduleBusyId === scheduleIdOf(item)"
                      @click="handleUnpauseSchedule(scheduleIdOf(item))"
                    >
                      <Play class="size-3" :stroke-width="1.7" />
                      <span>{{ t('opsDesk.workspaces.schedules.btnUnpause') }}</span>
                    </UiButton>
                    <UiButton
                      variant="secondary"
                      size="xs"
                      @click="openTriggerDialog(scheduleIdOf(item))"
                    >
                      <Zap class="size-3" :stroke-width="1.7" />
                      <span>{{ t('opsDesk.workspaces.schedules.btnTrigger') }}</span>
                    </UiButton>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 审计日志 -->
      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-ink-primary">
            {{ t('opsDesk.workspaces.schedules.auditTitle') }}
          </h3>
          <div class="flex flex-wrap items-center gap-2.5">
            <UiSelect v-model="auditRealm" :options="auditRealmOptions" />
            <label
              v-if="selectedWorkspaceId"
              class="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink-secondary"
            >
              <input
                v-model="auditOnlySelectedWs"
                type="checkbox"
                class="size-3.5 rounded border-border-default accent-[var(--gs-brand-vivid)]"
              />
              <span>{{ t('opsDesk.workspaces.schedules.onlySelectedWs') }}</span>
            </label>
            <UiButton variant="outline" size="xs" :loading="auditLoading" @click="loadAuditLogs">
              <RefreshCw class="size-3.5" :stroke-width="1.7" />
              <span>{{ t('opsDesk.common.refresh') }}</span>
            </UiButton>
          </div>
        </div>

        <div v-if="auditEntries.length === 0" class="gs-card px-6 py-8 text-center text-xs text-ink-secondary">
          {{ t('opsDesk.workspaces.schedules.emptyAudit') }}
        </div>

        <div v-else class="gs-table-shell overflow-x-auto">
          <table class="w-full min-w-[820px] border-collapse text-left">
            <thead class="gs-table-head">
              <tr>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colAuditTime') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colAuditRealm') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colAuditAction') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colAuditActor') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.schedules.colAuditTarget') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in auditEntries" :key="String(entry.id)" class="gs-table-row">
                <td class="gs-tabular px-4 py-2.5 text-xs text-ink-secondary">{{ formatDateTime(entry.at) }}</td>
                <td class="px-4 py-2.5">
                  <UiBadge :tone="entry.realm === 'ops' ? 'warning' : entry.realm === 'service' ? 'info' : 'neutral'" class="font-mono text-[11px]">
                    {{ entry.realm }}
                  </UiBadge>
                </td>
                <td class="px-4 py-2.5 font-mono text-xs text-ink-primary">{{ entry.action }}</td>
                <td class="px-4 py-2.5 font-mono text-[11px] text-ink-muted">{{ entry.actorId }}</td>
                <td class="px-4 py-2.5 font-mono text-[11px] text-ink-secondary">
                  <div>{{ entry.target || '—' }}</div>
                  <div v-if="entry.workspaceId" class="text-ink-muted">ws: {{ entry.workspaceId }}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- ========== 子视图 4：合作意向与合规擦除 ========== -->
    <div v-else class="space-y-5" data-gs="ops-subview-cooperation">
      <!-- 合作意向列表 -->
      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="text-sm font-semibold text-ink-primary">
              {{ t('opsDesk.workspaces.cooperation.listTitle') }}
            </h3>
            <UiBadge tone="info">NEW: {{ coopCounts.NEW ?? 0 }}</UiBadge>
            <UiBadge tone="warning">CONTACTED: {{ coopCounts.CONTACTED ?? 0 }}</UiBadge>
            <UiBadge tone="success">CLOSED: {{ coopCounts.CLOSED ?? 0 }}</UiBadge>
            <UiBadge tone="neutral">ERASED: {{ coopCounts.ERASED ?? 0 }}</UiBadge>
          </div>
          <div class="flex items-center gap-2">
            <UiSelect v-model="coopStatusFilter" :options="coopStatusFilterOptions" />
            <UiButton variant="outline" size="xs" :loading="coopLoading" @click="loadCooperationIntents">
              <RefreshCw class="size-3.5" :stroke-width="1.7" />
              <span>{{ t('opsDesk.common.refresh') }}</span>
            </UiButton>
          </div>
        </div>

        <div v-if="coopIntents.length === 0" class="gs-card px-6 py-8 text-center text-xs text-ink-secondary">
          {{ t('opsDesk.workspaces.cooperation.emptyList') }}
        </div>

        <div v-else class="gs-table-shell overflow-x-auto">
          <table class="w-full min-w-[820px] border-collapse text-left">
            <thead class="gs-table-head">
              <tr>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.cooperation.colContact') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.cooperation.colEmail') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.cooperation.colRegion') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.cooperation.colStatus') }}</th>
                <th class="px-4 py-2.5">{{ t('opsDesk.workspaces.cooperation.colCreated') }}</th>
                <th class="px-4 py-2.5 text-right">{{ t('opsDesk.workspaces.cooperation.colAction') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in coopIntents" :key="String(row.id)" class="gs-table-row">
                <td class="px-4 py-2.5">
                  <template v-if="row.status === 'ERASED'">
                    <span class="text-xs italic text-ink-muted">{{ t('opsDesk.workspaces.cooperation.erasedMask') }}</span>
                  </template>
                  <template v-else>
                    <div class="text-xs font-medium text-ink-primary">{{ row.name || '—' }}</div>
                    <div class="text-[11px] text-ink-muted">{{ row.company || '—' }}</div>
                  </template>
                </td>
                <td class="px-4 py-2.5 font-mono text-xs text-ink-secondary">
                  {{ row.status === 'ERASED' ? '—' : row.email || '—' }}
                </td>
                <td class="px-4 py-2.5 text-xs text-ink-secondary">
                  {{ row.status === 'ERASED' ? '—' : [row.industry, row.region].filter(Boolean).join(' · ') || '—' }}
                </td>
                <td class="px-4 py-2.5">
                  <UiBadge :tone="coopStatusTone(String(row.status))">
                    {{ row.status }}
                  </UiBadge>
                </td>
                <td class="gs-tabular px-4 py-2.5 text-xs text-ink-secondary">
                  {{ formatDateTime(row.createdAt) }}
                </td>
                <td class="px-4 py-2.5 text-right">
                  <UiButton
                    variant="outline"
                    size="xs"
                    :disabled="row.status === 'ERASED'"
                    @click="openCoopUpdateDialog(row)"
                  >
                    {{ t('opsDesk.workspaces.cooperation.btnUpdate') }}
                  </UiButton>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 合规擦除卡片 -->
      <div class="gs-card space-y-3 border-cinnabar-border p-4" data-gs="ops-cooperation-erasure-card">
        <div class="flex items-start gap-2.5">
          <Trash2 class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
          <div>
            <h3 class="text-sm font-semibold text-ink-primary">
              {{ t('opsDesk.workspaces.cooperation.erasure.title') }}
            </h3>
            <p class="mt-0.5 text-xs text-ink-secondary">
              {{ t('opsDesk.workspaces.cooperation.erasure.desc') }}
            </p>
          </div>
        </div>

        <div v-if="eraseError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
          {{ eraseError }}
        </div>

        <form class="flex flex-col gap-2.5 sm:flex-row sm:items-end" @submit.prevent="handlePreviewErasure">
          <div class="flex-1 space-y-1">
            <label for="ops-erase-email" class="block text-xs font-medium text-ink-primary">
              {{ t('opsDesk.workspaces.cooperation.erasure.emailLabel') }}
            </label>
            <input
              id="ops-erase-email"
              v-model="eraseEmail"
              type="email"
              :placeholder="t('opsDesk.workspaces.cooperation.erasure.emailPlaceholder')"
              class="h-9 w-full rounded-sm border border-border-default bg-surface px-3 text-xs text-ink-primary placeholder:text-ink-muted"
            />
          </div>
          <UiButton type="submit" variant="danger" size="sm" :loading="erasePreviewBusy">
            {{
              erasePreviewBusy
                ? t('opsDesk.workspaces.cooperation.erasure.previewing')
                : t('opsDesk.workspaces.cooperation.erasure.previewBtn')
            }}
          </UiButton>
        </form>
      </div>
    </div>

    <!-- 工作空间详情抽屉 -->
    <UiDrawer
      v-model:open="wsDrawerOpen"
      size="lg"
      :title="t('opsDesk.workspaces.ws.drawer.title')"
      :description="t('opsDesk.workspaces.ws.drawer.desc')"
    >
      <div v-if="wsDrawerLoading" class="flex items-center gap-2 py-8 text-xs text-ink-secondary">
        <Loader2 class="size-4 animate-spin text-brand-primary" :stroke-width="1.75" />
        <span>{{ t('opsDesk.workspaces.ws.drawer.loading') }}</span>
      </div>

      <div v-else-if="wsDrawerError" role="alert" class="gs-panel-cinnabar px-4 py-3 text-xs">
        {{ wsDrawerError }}
      </div>

      <div v-else-if="activeWsRecord" class="space-y-5">
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-subtle p-3.5">
          <div>
            <div class="text-sm font-semibold text-ink-primary">{{ activeWsRecord.name }}</div>
            <div class="mt-0.5 font-mono text-[11px] text-ink-muted">{{ activeWsRecord.id }}</div>
          </div>
          <div class="flex items-center gap-2">
            <UiBadge :tone="wsStatusTone(String(activeWsRecord.status))" dot>
              {{ activeWsRecord.status }}
            </UiBadge>
            <UiButton variant="outline" size="xs" @click="openWsStatusDialog">
              {{ t('opsDesk.workspaces.ws.drawer.changeStatusBtn') }}
            </UiButton>
          </div>
        </div>

        <!-- 双库统计 -->
        <div class="space-y-2">
          <h4 class="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
            {{ t('opsDesk.workspaces.ws.drawer.sectionStats') }}
          </h4>
          <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <div class="rounded-sm border border-border-subtle bg-surface p-2.5 text-xs">
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.activeSessions') }}</div>
              <div class="gs-tabular mt-1 font-mono text-sm font-semibold text-ink-primary">{{ wsDetail?.activeSessions ?? 0 }}</div>
            </div>
            <div class="rounded-sm border border-border-subtle bg-surface p-2.5 text-xs">
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.saasCampaigns') }}</div>
              <div class="gs-tabular mt-1 font-mono text-sm font-semibold text-ink-primary">{{ activeWsSaasCounts?.campaigns ?? 0 }}</div>
            </div>
            <div class="rounded-sm border border-border-subtle bg-surface p-2.5 text-xs">
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.saasSends30d') }}</div>
              <div class="gs-tabular mt-1 font-mono text-sm font-semibold text-ink-primary">{{ activeWsSaasCounts?.outreachSends30d ?? 0 }}</div>
            </div>
            <div class="rounded-sm border border-border-subtle bg-surface p-2.5 text-xs">
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.engineCompanies') }}</div>
              <div class="gs-tabular mt-1 font-mono text-sm font-semibold text-ink-primary">{{ activeWsEngineCounts?.companies ?? 0 }}</div>
            </div>
            <div class="rounded-sm border border-border-subtle bg-surface p-2.5 text-xs">
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.engineLeads') }}</div>
              <div class="gs-tabular mt-1 font-mono text-sm font-semibold text-ink-primary">{{ activeWsEngineCounts?.leads ?? 0 }}</div>
            </div>
            <div class="rounded-sm border border-border-subtle bg-surface p-2.5 text-xs">
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.engineDocs') }}</div>
              <div class="gs-tabular mt-1 font-mono text-sm font-semibold text-ink-primary">{{ activeWsEngineDocs?.total ?? 0 }}</div>
            </div>
          </div>
        </div>

        <!-- 存储配额管理 -->
        <form class="space-y-3 rounded-md border border-border-subtle bg-surface p-3.5" @submit.prevent="submitStorageQuota">
          <h4 class="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
            {{ t('opsDesk.workspaces.ws.drawer.sectionQuota') }}
          </h4>
          <div v-if="quotaError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
            {{ quotaError }}
          </div>
          <div class="grid gap-2.5 sm:grid-cols-2">
            <div class="space-y-1">
              <label class="block text-[11px] font-medium text-ink-secondary">
                {{ t('opsDesk.workspaces.ws.drawer.maxDocsWsLabel') }}
              </label>
              <input v-model="quotaMaxDocsWs" type="number" min="1" max="100000" class="h-8.5 w-full rounded-sm border border-border-default bg-surface px-2.5 font-mono text-xs text-ink-primary" />
            </div>
            <div class="space-y-1">
              <label class="block text-[11px] font-medium text-ink-secondary">
                {{ t('opsDesk.workspaces.ws.drawer.maxDocsCompanyLabel') }}
              </label>
              <input v-model="quotaMaxDocsCompany" type="number" min="1" max="50000" class="h-8.5 w-full rounded-sm border border-border-default bg-surface px-2.5 font-mono text-xs text-ink-primary" />
            </div>
            <div class="space-y-1">
              <label class="block text-[11px] font-medium text-ink-secondary">
                {{ t('opsDesk.workspaces.ws.drawer.maxBytesMbLabel') }}
              </label>
              <input v-model="quotaMaxMb" type="number" min="1" max="1048576" class="h-8.5 w-full rounded-sm border border-border-default bg-surface px-2.5 font-mono text-xs text-ink-primary" />
            </div>
            <div class="space-y-1">
              <label class="block text-[11px] font-medium text-ink-secondary">
                {{ t('opsDesk.workspaces.ws.drawer.maxExportsDayLabel') }}
              </label>
              <input v-model="quotaMaxExports" type="number" min="1" max="1000" class="h-8.5 w-full rounded-sm border border-border-default bg-surface px-2.5 font-mono text-xs text-ink-primary" />
            </div>
          </div>
          <div class="flex justify-end">
            <UiButton type="submit" size="xs" :loading="quotaSaving">
              {{ t('opsDesk.workspaces.ws.drawer.saveQuotaBtn') }}
            </UiButton>
          </div>
        </form>

        <!-- 跟进分级与归因 -->
        <div class="space-y-2">
          <h4 class="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
            {{ t('opsDesk.workspaces.ws.drawer.sectionFollowup') }}
          </h4>
          <div class="grid gap-2.5 sm:grid-cols-2">
            <div class="rounded-md border border-border-subtle bg-shell p-3">
              <div class="mb-1 text-[11px] font-medium text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.followupClassLabel') }}</div>
              <pre class="max-h-36 overflow-auto font-mono text-[11px] text-ink-primary">{{ safeJson(wsFollowup) }}</pre>
            </div>
            <div class="rounded-md border border-border-subtle bg-shell p-3">
              <div class="mb-1 text-[11px] font-medium text-ink-muted">{{ t('opsDesk.workspaces.ws.drawer.attributionLabel') }}</div>
              <pre class="max-h-36 overflow-auto font-mono text-[11px] text-ink-primary">{{ safeJson(wsAttribution) }}</pre>
            </div>
          </div>
        </div>
      </div>

      <template #footer>
        <UiButton
          variant="outline"
          size="xs"
          @click="wsDrawerOpen = false; emit('select-workspace', { workspaceId: activeWorkspaceId, targetTab: 'dispatch' })"
        >
          {{ t('opsDesk.workspaces.ws.btnToDispatch') }}
        </UiButton>
        <UiButton
          variant="outline"
          size="xs"
          @click="wsDrawerOpen = false; emit('select-workspace', { workspaceId: activeWorkspaceId, targetTab: 'quarantine' })"
        >
          {{ t('opsDesk.workspaces.ws.btnToQuarantine') }}
        </UiButton>
        <UiButton variant="secondary" size="xs" @click="wsDrawerOpen = false">
          {{ t('opsDesk.common.close') }}
        </UiButton>
      </template>
    </UiDrawer>

    <!-- 对话框：工作空间状态变更 -->
    <UiDialog
      v-model:open="wsStatusDialogOpen"
      :title="t('opsDesk.workspaces.ws.statusDialog.title')"
      :description="t('opsDesk.workspaces.ws.statusDialog.desc')"
    >
      <div class="space-y-3">
        <div v-if="wsStatusError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
          {{ wsStatusError }}
        </div>
        <div class="space-y-1">
          <span class="block text-xs font-medium text-ink-primary">{{ t('opsDesk.workspaces.ws.statusDialog.targetStatusLabel') }}</span>
          <UiSelect v-model="wsTargetStatus" :options="workspaceTargetStatusOptions" class="h-9 w-full" />
        </div>
        <div class="space-y-1">
          <label class="block text-xs font-medium text-ink-primary">{{ t('opsDesk.workspaces.ws.statusDialog.noteLabel') }}</label>
          <textarea
            v-model="wsStatusNote"
            rows="2"
            maxlength="300"
            :placeholder="t('opsDesk.workspaces.ws.statusDialog.notePlaceholder')"
            class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted"
          />
        </div>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="wsStatusSaving" @click="wsStatusDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton variant="danger" size="sm" :loading="wsStatusSaving" @click="submitWsStatusChange">
          {{ t('opsDesk.workspaces.ws.statusDialog.submit') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 对话框：供应商启停确认 -->
    <UiDialog
      v-model:open="providerDialogOpen"
      :title="t('opsDesk.workspaces.providers.toggleDialogTitle')"
      :description="t('opsDesk.workspaces.providers.toggleDialogDesc', { key: providerDialogTarget?.key ?? '', status: providerDialogTarget?.nextStatus ?? '' })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="providerDialogBusy" @click="providerDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton size="sm" :loading="providerDialogBusy" @click="submitProviderToggle">
          {{ t('opsDesk.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 对话框：源站状态确认 -->
    <UiDialog
      v-model:open="sourceDialogOpen"
      :title="t('opsDesk.workspaces.providers.sourceDialogTitle')"
      :description="t('opsDesk.workspaces.providers.sourceDialogDesc', { key: sourceDialogTarget?.key ?? '', status: sourceDialogTarget?.nextStatus ?? '' })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="sourceDialogBusy" @click="sourceDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton size="sm" :loading="sourceDialogBusy" @click="submitSourceStatus">
          {{ t('opsDesk.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 对话框：暂停调度 -->
    <UiDialog
      v-model:open="pauseDialogOpen"
      :title="t('opsDesk.workspaces.schedules.pauseDialogTitle')"
      :description="t('opsDesk.workspaces.schedules.pauseDialogDesc', { id: pauseTargetId })"
    >
      <div class="space-y-1">
        <label class="block text-xs font-medium text-ink-primary">{{ t('opsDesk.workspaces.schedules.pauseNoteLabel') }}</label>
        <input
          v-model="pauseNote"
          type="text"
          maxlength="200"
          :placeholder="t('opsDesk.workspaces.schedules.pauseNotePlaceholder')"
          class="h-9 w-full rounded-sm border border-border-default bg-surface px-3 text-xs text-ink-primary"
        />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="pauseSubmitting" @click="pauseDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton size="sm" :loading="pauseSubmitting" @click="submitPauseSchedule">
          {{ t('opsDesk.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 对话框：立即触发调度 -->
    <UiDialog
      v-model:open="triggerDialogOpen"
      :title="t('opsDesk.workspaces.schedules.triggerDialogTitle')"
      :description="t('opsDesk.workspaces.schedules.triggerDialogDesc', { id: triggerTargetId })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="triggerSubmitting" @click="triggerDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton size="sm" :loading="triggerSubmitting" @click="submitTriggerSchedule">
          {{ t('opsDesk.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 对话框：更新合作意向 -->
    <UiDialog
      v-model:open="coopUpdateOpen"
      :title="t('opsDesk.workspaces.cooperation.updateDialog.title')"
      :description="t('opsDesk.workspaces.cooperation.updateDialog.desc')"
    >
      <div class="space-y-3">
        <div class="space-y-1">
          <span class="block text-xs font-medium text-ink-primary">{{ t('opsDesk.workspaces.cooperation.updateDialog.statusLabel') }}</span>
          <UiSelect v-model="coopUpdateStatus" :options="coopUpdateStatusOptions" class="h-9 w-full" />
        </div>
        <div class="space-y-1">
          <label class="block text-xs font-medium text-ink-primary">{{ t('opsDesk.workspaces.cooperation.updateDialog.noteLabel') }}</label>
          <textarea
            v-model="coopUpdateNote"
            rows="3"
            maxlength="1000"
            :placeholder="t('opsDesk.workspaces.cooperation.updateDialog.notePlaceholder')"
            class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted"
          />
        </div>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="coopUpdateBusy" @click="coopUpdateOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton size="sm" :loading="coopUpdateBusy" @click="submitCoopUpdate">
          {{ t('opsDesk.workspaces.cooperation.updateDialog.submit') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 对话框：合规擦除二次确认 -->
    <UiDialog
      v-model:open="eraseConfirmOpen"
      :title="t('opsDesk.workspaces.cooperation.erasure.confirmTitle')"
      :description="t('opsDesk.workspaces.cooperation.erasure.confirmDesc', { count: erasePreviewCount, email: eraseEmail.trim() })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="eraseConfirmBusy" @click="eraseConfirmOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton variant="danger" size="sm" :loading="eraseConfirmBusy" @click="submitErasureConfirm">
          {{ t('opsDesk.workspaces.cooperation.erasure.confirmBtn', { count: erasePreviewCount }) }}
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>
