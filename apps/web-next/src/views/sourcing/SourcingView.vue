<script setup lang="ts">
import { formatDateTime as displayTime } from '@/utils/format';
import { marketLabel, revisionLabel, stoppedStateKey } from './presentation';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { acceptBody, sanctionsHeld } from '@/domains/customers/lead-eligibility';
import { dispatchOutcome, UNRESOLVED_DISPATCH_STATES, type PendingRun } from '@/api/domains/sourcing';
import { createUuidV4, isUnknownOutcomeError } from '@/utils/id';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  Activity,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Compass,
  Edit3,
  Eye,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Trash2,
  TrendingUp,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { formatCountryLabel } from '@/utils/country';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import type { LeadListItem } from '@/api/domains/customers';
import {
  canAcceptLead,
  DISCOVERY_DELIVERY_TARGETS,
  sourcingApi,
  type BuyerProfile,
  type BuyerProfileRule,
  type CreateBuyerProfileInput,
  type DiscoveryDeliveryTarget,
  type DiscoveryRunEstimate,
  type SourcingTask,
  type TaskRunItem,
} from '@/api/domains/sourcing';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { atelierMedia } from '@/assets/generated';
import { companyAvatarProps, EntityAvatar, GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';
import { useSessionStore } from '@/stores/session';
import LeadDetailDrawer from './LeadDetailDrawer.vue';
import SourcingRunConfirmDialog from './SourcingRunConfirmDialog.vue';

export type SourcingTabKey = 'leads' | 'tasks' | 'strategy';

const props = withDefaults(
  defineProps<{
    initialTab?: SourcingTabKey;
  }>(),
  {
    initialTab: undefined,
  },
);

const write = useWriteIntent();
const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const bgTasksStore = useBgTasksStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const companyId = computed(() => sessionStore.companyId);
const isDayZero = computed(() => sessionStore.isAuthenticated && companyId.value === null);

// ── 1. 子视图 Tab 与路由双向同步（/sourcing/leads | /sourcing/tasks | /sourcing/strategy） ──

function resolveTabFromPath(path: string): SourcingTabKey | null {
  if (path.startsWith(ROUTES.SOURCING_TASKS)) return 'tasks';
  if (path.startsWith(ROUTES.SOURCING_STRATEGY)) return 'strategy';
  if (path.startsWith(ROUTES.SOURCING_LEADS)) return 'leads';
  return null;
}

const activeTab = ref<SourcingTabKey>(
  resolveTabFromPath(route.path) ?? props.initialTab ?? 'leads',
);

watch(
  () => [route.path, props.initialTab] as const,
  ([path, init]) => {
    const resolved = resolveTabFromPath(path) ?? init;
    if (resolved && resolved !== activeTab.value) {
      activeTab.value = resolved;
    }
  },
);

function handleTabModelUpdate(nextVal: string) {
  const nextTab: SourcingTabKey =
    nextVal === 'tasks' || nextVal === 'strategy' ? nextVal : 'leads';
  activeTab.value = nextTab;
  const targetRoute =
    nextTab === 'tasks'
      ? ROUTES.SOURCING_TASKS
      : nextTab === 'strategy'
        ? ROUTES.SOURCING_STRATEGY
        : ROUTES.SOURCING_LEADS;
  if (route.path !== targetRoute) {
    void router.replace({ path: targetRoute, query: route.query });
  }
}

const tabItems = computed<TabOption[]>(() => [
  { value: 'leads', label: t('sourcing.tabs.leads') },
  { value: 'tasks', label: t('sourcing.tabs.tasks') },
  { value: 'strategy', label: t('sourcing.tabs.strategy') },
]);

// ── 2. 买家画像列表与当前选中画像（严禁 companyId === null 时发请求） ──

const profilesQuery = useQuery({
  queryKey: computed(() => [...queryKeys.sourcing.icps(), companyId.value ?? 'none'] as const),
  queryFn: ({ signal }) => sourcingApi.listBuyerProfiles(companyId.value!, signal),
  enabled: computed(() => sessionStore.isAuthenticated && Boolean(companyId.value)),
  staleTime: 30_000,
});

const profiles = computed<BuyerProfile[]>(() => profilesQuery.data.value ?? []);
const selectedIcpId = ref<string>('');

watch(
  profiles,
  (list) => {
    if (list.length === 0) {
      selectedIcpId.value = '';
      return;
    }
    if (selectedIcpId.value && list.some((p) => p.id === selectedIcpId.value)) {
      return;
    }
    const activeOne = list.find((p) => p.status.toLowerCase() === 'active');
    selectedIcpId.value = activeOne?.id ?? list[0]?.id ?? '';
  },
  { immediate: true },
);

const selectedProfileSummary = computed<BuyerProfile | null>(
  () => profiles.value.find((p) => p.id === selectedIcpId.value) ?? null,
);

const profileSelectOptions = computed<SelectOption[]>(() =>
  profiles.value.map((p) => ({
    value: p.id,
    label: `${p.name} · ${t('sourcing.header.profileVersion', { version: p.version })} (${
      p.status.toLowerCase() === 'active'
        ? t('sourcing.header.profileActiveTag')
        : t('sourcing.header.profileDraftTag')
    })`,
  })),
);

// ── 3. Tab 1：线索池（队列计数 + 列表分页 + 采纳守卫 + 详情抽屉） ──

type LeadQueueFilter = 'all' | 'recommended' | 'needs_review' | 'sanctions_hold' | 'rejected' | 'suppressed';
const selectedQueue = ref<LeadQueueFilter>('all');
const leadSearch = ref('');
const currentCursor = ref<string | undefined>(undefined);
const cursorHistory = ref<Array<string | undefined>>([]);
const PAGE_LIMIT = 20;

// 切换画像或队列时重置游标分页
watch([selectedIcpId, selectedQueue], () => {
  currentCursor.value = undefined;
  cursorHistory.value = [];
});

const leadQueuesQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.leadQueues(selectedIcpId.value || 'none')),
  queryFn: ({ signal }) => sourcingApi.getLeadQueues(selectedIcpId.value, signal),
  enabled: computed(() => Boolean(companyId.value && selectedIcpId.value)),
  staleTime: 20_000,
});

const leadsQueryParams = computed(() => ({
  icpId: selectedIcpId.value || undefined,
  queue: selectedQueue.value === 'all' ? undefined : selectedQueue.value,
  cursor: currentCursor.value,
  limit: PAGE_LIMIT,
}));

const leadsQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.leads(leadsQueryParams.value)),
  queryFn: ({ signal }) => sourcingApi.listLeads(leadsQueryParams.value, signal),
  enabled: computed(
    () => Boolean(companyId.value && selectedIcpId.value) && activeTab.value === 'leads',
  ),
  staleTime: 15_000,
});

const queueCapsules = computed(() => {
  const counts = leadQueuesQuery.data.value;
  const total = counts
    ? counts.recommended +
      counts.needs_review +
      counts.sanctions_hold +
      counts.rejected +
      counts.suppressed
    : null;
  return [
    { key: 'all' as const, label: t('sourcing.queues.all'), count: total },
    { key: 'recommended' as const, label: t('sourcing.queues.recommended'), count: counts?.recommended ?? null },
    { key: 'needs_review' as const, label: t('sourcing.queues.needs_review'), count: counts?.needs_review ?? null },
    { key: 'sanctions_hold' as const, label: t('sourcing.queues.sanctions_hold'), count: counts?.sanctions_hold ?? null },
    { key: 'rejected' as const, label: t('sourcing.queues.rejected'), count: counts?.rejected ?? null },
    { key: 'suppressed' as const, label: t('sourcing.queues.suppressed'), count: counts?.suppressed ?? null },
  ];
});

const rawLeads = computed<LeadListItem[]>(() => leadsQuery.data.value?.data ?? []);

const filteredLeads = computed<LeadListItem[]>(() => {
  const q = leadSearch.value.trim().toLowerCase();
  if (!q) return rawLeads.value;
  return rawLeads.value.filter((lead) => {
    const name = lead.company?.name?.toLowerCase() ?? '';
    const domain = lead.company?.domain?.toLowerCase() ?? '';
    const country = lead.company?.country?.toLowerCase() ?? '';
    return name.includes(q) || domain.includes(q) || country.includes(q) ||
      formatCountryLabel(country, locale.value).toLowerCase().includes(q);
  });
});

const hasNextLeadPage = computed(() =>
  Boolean(leadsQuery.data.value?.page?.hasMore && leadsQuery.data.value?.page?.nextCursor),
);
const hasPrevLeadPage = computed(() => cursorHistory.value.length > 0);
const currentPageNumber = computed(() => cursorHistory.value.length + 1);

function goNextLeadPage() {
  const next = leadsQuery.data.value?.page?.nextCursor;
  if (!next) return;
  cursorHistory.value = [...cursorHistory.value, currentCursor.value];
  currentCursor.value = next;
}

function goPrevLeadPage() {
  if (cursorHistory.value.length === 0) return;
  const nextStack = [...cursorHistory.value];
  const prevCursor = nextStack.pop();
  cursorHistory.value = nextStack;
  currentCursor.value = prevCursor;
}

// 线索详情抽屉
const drawerOpen = ref(false);
const activeDrawerLead = ref<LeadListItem | null>(null);

function openLeadDrawer(lead: LeadListItem) {
  activeDrawerLead.value = lead;
  drawerOpen.value = true;
}

// 列表单行快捷采纳（严格走 canAcceptLead 守卫，且已采纳线索不再渲染采纳按钮）
function isLeadAcceptable(lead: LeadListItem): boolean {
  return !leadsQuery.isFetching.value && !leadsQuery.isError.value && canAcceptLead(lead);
}

const acceptingLeadId = ref<string | null>(null);
const quickAcceptMutation = useMutation({
  mutationFn: (lead: LeadListItem) => {
    acceptingLeadId.value = lead.id;
    return write(`lead:accept:${lead.id}`, acceptBody(lead), (body, idempotencyKey) =>
      sourcingApi.acceptLead(lead.id, body, { idempotencyKey, leadSnapshot: lead }));
  },
  onSuccess: (_res, lead) => {
    toast.success(
      t('sourcing.leads.acceptSuccess', {
        name: lead.company?.name?.trim() || t('sourcing.leads.unknownCompany'),
      }),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    if (err instanceof ApiError && (err.status === 409 || /REVISION|MISMATCH/.test(err.engineCode ?? err.code))) {
      toast.error(t('sourcing.leads.reconfirm'));
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
      return;
    }
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.leads.acceptFailed'));
  },
  onSettled: () => {
    acceptingLeadId.value = null;
  },
});

function normalizeLeadScore(lead: LeadListItem): number | null {
  const raw = lead.totalScore;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw <= 1 && raw >= 0) return Math.round(raw * 100);
  return Math.round(Math.min(100, Math.max(0, raw)));
}

function leadStatusBadge(lead: LeadListItem): {
  label: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info';
} {
  const s = (lead.status ?? '').toLowerCase();
  const q = (lead.queue ?? '').toLowerCase();
  const verification = lead.fitReasons?.buyerVerification?.status;
  if (sanctionsHeld(lead.sanctions?.status) || lead.sanctionsHold || s === 'sanctions_hold' || q === 'sanctions_hold') {
    return { label: t('sourcing.leads.statusSanctionsHold'), tone: 'danger' };
  }
  if (verification === 'pending' || q === 'pending') {
    return { label: t('sourcing.leads.statusPending'), tone: 'warning' };
  }
  if (verification === 'excluded') {
    return { label: t('sourcing.leads.statusRejected'), tone: 'neutral' };
  }
  if (s === 'accepted') {
    return { label: t('sourcing.leads.statusAccepted'), tone: 'success' };
  }
  if (s === 'suppressed' || q === 'suppressed') {
    return { label: t('sourcing.leads.statusSuppressed'), tone: 'neutral' };
  }
  if (s === 'rejected' || s === 'excluded' || q === 'rejected' || q === 'excluded') {
    return { label: t('sourcing.leads.statusRejected'), tone: 'neutral' };
  }
  if (s === 'pending') {
    return { label: t('sourcing.leads.statusPending'), tone: 'warning' };
  }
  if (q === 'recommended' && canAcceptLead(lead)) {
    return { label: t('sourcing.leads.statusRecommended'), tone: 'success' };
  }
  return { label: t('sourcing.leads.statusNeedsReview'), tone: 'info' };
}

// ── 4. Tab 2：寻源任务与运行（CRUD + 暂停恢复 + 受控执行 + 实时进度 + 取消 + 增发更多） ──

const tasksQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.tasks(selectedIcpId.value || undefined)),
  queryFn: ({ signal }) => sourcingApi.listTasks(selectedIcpId.value || undefined, signal),
  enabled: computed(() => Boolean(companyId.value)),
  staleTime: 15_000,
});

const tasks = computed<SourcingTask[]>(() => tasksQuery.data.value ?? []);
const activeTasksCount = computed(
  () => tasks.value.filter((task) => task.status.toLowerCase() === 'active').length,
);

const runLinksQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.sourcing.runLinks({ icpId: selectedIcpId.value || undefined }),
  ),
  queryFn: ({ signal }) =>
    sourcingApi.listDiscoveryRunLinks({ icpId: selectedIcpId.value || undefined }, signal),
  enabled: computed(
    () => Boolean(companyId.value && selectedIcpId.value) && activeTab.value === 'tasks',
  ),
  staleTime: 20_000,
});

const expandedTaskIds = ref<Set<string>>(new Set());
function toggleExpandTask(taskId: string) {
  const next = new Set(expandedTaskIds.value);
  if (next.has(taskId)) next.delete(taskId);
  else next.add(taskId);
  expandedTaskIds.value = next;
}

// 新建任务弹窗
const createTaskDialogOpen = ref(false);
const newTaskName = ref('');
const newTaskError = ref(false);

const createTaskMutation = useMutation({
  mutationFn: (name: string) =>
    write(`task:create:${selectedIcpId.value}:${name}`, {
      name,
      icpId: selectedIcpId.value || null,
    }, sourcingApi.createTask),
  onSuccess: (created) => {
    toast.success(t('sourcing.tasks.createSuccess', { name: created.name }));
    createTaskDialogOpen.value = false;
    newTaskName.value = '';
    newTaskError.value = false;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.createFailed'));
  },
});

function submitCreateTask() {
  const trimmed = newTaskName.value.trim();
  if (!trimmed) {
    newTaskError.value = true;
    return;
  }
  newTaskError.value = false;
  createTaskMutation.mutate(trimmed);
}

// 暂停 / 恢复任务
const toggleTaskStatusMutation = useMutation({
  mutationFn: ({ taskId, status }: { taskId: string; status: 'active' | 'paused' }) =>
    sourcingApi.updateTask(taskId, { status }),
  onSuccess: (_res, vars) => {
    toast.success(
      vars.status === 'paused' ? t('sourcing.tasks.pauseSuccess') : t('sourcing.tasks.resumeSuccess'),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.updateFailed'));
  },
});

// 受控寻源确认弹窗
const runDialogOpen = ref(false);
const runDialogTask = ref<SourcingTask | null>(null);

const pendingRuns = sessionStore.sessionResource('pending-runs', () => new Map<string, PendingRun>());
let openingRun = 0;
async function openRunDialogForTask(task: SourcingTask, preferredPlan?: string) {
  const request = ++openingRun;
  const generation = sessionStore.sessionGeneration;
  try {
    const icp = task.icpId || selectedIcpId.value;
    const local = [...pendingRuns.keys()].find(key => key.startsWith(task.id + ':'))?.split(':')[1];
    const planId = preferredPlan || local || task.runs.find(run => run.ownRun &&
      UNRESOLVED_DISPATCH_STATES.has(run.dispatchState ?? ''))?.planId ||
      (icp ? (await sourcingApi.listQueryPlans(icp))[0]?.id : undefined);
    const detail = await sourcingApi.getTask(task.id, planId);
    if (request !== openingRun || generation !== sessionStore.sessionGeneration) return;
    runDialogTask.value = { ...detail, selectedPlanId: planId };
    runDialogOpen.value = true;
  } catch (err) {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.runDialog.previewError'));
  }
}

function handleStartSourcingCta() {
  const activeTask = tasks.value.find((task) => task.status.toLowerCase() === 'active');
  if (activeTask) {
    openRunDialogForTask(activeTask);
    return;
  }
  handleTabModelUpdate('tasks');
  createTaskDialogOpen.value = true;
}

// 查看实时三段流式进度（运行中每 6s 自动轮询）
const inspectedRunId = ref<string | null>(null);
const runProgressQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.discoveryProgress(inspectedRunId.value ?? 'none')),
  queryFn: ({ signal }) => sourcingApi.getDiscoveryRunProgress(inspectedRunId.value!, signal),
  enabled: computed(() => Boolean(inspectedRunId.value) && activeTab.value === 'tasks'),
  refetchInterval: (query) => {
    const data = query.state.data as Record<string, unknown> | undefined;
    const status = String(data?.runStatus ?? '').toUpperCase();
    return status === 'RUNNING' || status === 'PENDING' ? 6_000 : false;
  },
});

const parsedRunProgress = computed(() => {
  const raw = runProgressQuery.data.value;
  if (!raw || typeof raw !== 'object') return null;
  const pipelineMode = String(raw.pipelineMode ?? 'streaming');
  const runStatus = String(raw.runStatus ?? 'RUNNING');
  const stages = (raw.stages as Record<string, Record<string, unknown>> | undefined) ?? null;
  return {
    pipelineMode,
    runStatus,
    l0: stages?.l0Recall ?? null,
    l1: stages?.l1ExtractFit ?? null,
    l2: stages?.l2TopKEnrich ?? null,
  };
});

// 取消运行二次确认弹窗（禁止 window.confirm）
const cancelRunDialogOpen = ref(false);
const pendingCancelRunId = ref<string | null>(null);

function requestCancelRun(runId: string) {
  pendingCancelRunId.value = runId;
  cancelRunDialogOpen.value = true;
}

const cancelRunMutation = useMutation({
  mutationFn: (runId: string) => sourcingApi.cancelDiscoveryRun(runId),
  onSuccess: () => {
    toast.success(t('sourcing.tasks.runCancelSuccess'));
    cancelRunDialogOpen.value = false;
    pendingCancelRunId.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.runCancelFailed'));
  },
});

// 增发更多：先估算 estimateMoreDiscovery，再显式确认 requestMoreDiscovery
const moreDialogOpen = ref(false);
const moreContext = ref<{ task: SourcingTask; run: TaskRunItem } | null>(null);
const moreTarget = ref<DiscoveryDeliveryTarget>(500);
const moreEstimate = ref<DiscoveryRunEstimate | null>(null);
const moreEstimateLoading = ref(false);
const moreEstimateError = ref<string | null>(null);
const moreActionId = ref<string>(createUuidV4());

async function loadMoreEstimate() {
  if (!moreContext.value) return;
  moreEstimateLoading.value = true;
  moreEstimateError.value = null;
  moreEstimate.value = null;
  try {
    const est = await sourcingApi.estimateMoreDiscovery(
      moreContext.value.task.id,
      moreContext.value.run.id,
      moreTarget.value,
    );
    moreEstimate.value = est;
  } catch (err) {
    moreEstimateError.value =
      (err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.moreEstimateFailed');
  } finally {
    moreEstimateLoading.value = false;
  }
}

async function openMoreDialog(task: SourcingTask, run: TaskRunItem) {
  if (!run.planId) return;
  try {
    const detail = await sourcingApi.getTask(task.id, run.planId);
    if (detail.pendingIntent || pendingRuns.has(task.id + ':' + run.planId)) {
      await openRunDialogForTask(task, run.planId);
      return;
    }
  } catch {
    toast.error(t('sourcing.tasks.moreEstimateFailed'));
    return;
  }
  moreContext.value = { task, run };
  moreActionId.value = createUuidV4();
  const currentIdx = run.deliveryTarget
    ? DISCOVERY_DELIVERY_TARGETS.indexOf(run.deliveryTarget)
    : 0;
  const nextTarget =
    DISCOVERY_DELIVERY_TARGETS[Math.min(DISCOVERY_DELIVERY_TARGETS.length - 1, Math.max(0, currentIdx + 1))] ??
    500;
  moreTarget.value = nextTarget;
  moreDialogOpen.value = true;
  void loadMoreEstimate();
}

function handleSelectMoreTarget(tier: DiscoveryDeliveryTarget) {
  moreTarget.value = tier;
  moreActionId.value = createUuidV4();
  void loadMoreEstimate();
}

const requestMoreMutation = useMutation({
  mutationFn: () => {
    if (!moreContext.value || !moreEstimate.value) {
      return Promise.reject(new Error('Missing estimate context'));
    }
    const { task, run } = moreContext.value;
    const slot = task.id + ':' + run.planId;
    if (!run.planId || pendingRuns.has(slot)) throw new Error(t('sourcing.runDialog.unknownStillPending'));
    const actionId = moreActionId.value;
    const input = {
      actionId, resultVersion: moreEstimate.value.resultVersion,
      deliveryTarget: moreTarget.value, resumeRunId: moreEstimate.value.sourceRunId,
    };
    pendingRuns.set(slot, { key: actionId, more: { run: run.id, input } });
    return sourcingApi.requestMoreDiscovery(task.id, run.id, input)
      .then(result => ({ result, slot, task, planId: run.planId })).catch(err => {
      if (!isUnknownOutcomeError(err)) pendingRuns.delete(slot);
      else {
        moreDialogOpen.value = false;
        void openRunDialogForTask(task, run.planId ?? undefined);
      }
      throw err;
    });
  },
  onSuccess: ({ result, slot, task, planId }) => {
    moreDialogOpen.value = false;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    const outcome = dispatchOutcome(result);
    if (outcome === 'pending') {
      void openRunDialogForTask(task, planId ?? undefined);
      return;
    }
    pendingRuns.delete(slot);
    if (outcome === 'failed') {
      toast.error(t('sourcing.runDialog.stopped', { state: t(stoppedStateKey(result.dispatchState ?? result.status)) }));
      return;
    }
    toast.success(t('sourcing.tasks.moreSuccess'));
    moreDialogOpen.value = false;
    moreContext.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.moreFailed'));
  },
});

// ── 5. Tab 3：买家画像与策略（画像详情 + 激活 + 规则 CRUD [删除仅 Admin] + 推荐市场 + 240s 新建画像胶囊） ──

const profileDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.icpDetail(selectedIcpId.value || 'none')),
  queryFn: ({ signal }) => sourcingApi.getBuyerProfile(selectedIcpId.value, signal),
  enabled: computed(
    () => Boolean(companyId.value && selectedIcpId.value) && activeTab.value === 'strategy',
  ),
  staleTime: 20_000,
});

const activeProfileDetail = computed<BuyerProfile | null>(
  () => profileDetailQuery.data.value ?? selectedProfileSummary.value,
);

const activateProfileMutation = useMutation({
  mutationFn: (profile: BuyerProfile) =>
    sourcingApi.activateBuyerProfile(profile.id, { expectedVersion: profile.version }),
  onSuccess: (updated) => {
    toast.success(t('sourcing.strategy.activateSuccess', { name: updated.name }));
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.strategy.activateFailed'));
  },
});

// 推荐市场查询（严禁 companyId === null 时发请求）
const marketRecsQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.marketRecommendations(companyId.value ?? 'none')),
  queryFn: ({ signal }) => sourcingApi.getMarketRecommendations(companyId.value!, { limit: 8 }, signal),
  enabled: computed(() => Boolean(companyId.value) && activeTab.value === 'strategy'),
  staleTime: 60_000,
});

interface MarketRecCard {
  code: string;
  name: string;
  score: number | null;
  rationale: string | null;
}

const recommendedMarkets = computed<MarketRecCard[]>(() => {
  const raw = marketRecsQuery.data.value;
  if (!raw || typeof raw !== 'object') return [];
  const listCandidate =
    (Array.isArray(raw.recommendations) && raw.recommendations) ||
    (Array.isArray(raw.markets) && raw.markets) ||
    (Array.isArray(raw.items) && raw.items) ||
    [];
  const out: MarketRecCard[] = [];
  for (const item of listCandidate) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const code = String(rec.country ?? rec.countryCode ?? rec.code ?? rec.market ?? '').trim();
    const name = String(rec.countryName ?? rec.name ?? code).trim();
    if (!code && !name) continue;
    const scoreRaw = typeof rec.score === 'number' ? rec.score : typeof rec.priorityScore === 'number' ? rec.priorityScore : null;
    const score =
      scoreRaw !== null && Number.isFinite(scoreRaw)
        ? scoreRaw <= 1 && scoreRaw >= 0
          ? Math.round(scoreRaw * 100)
          : Math.round(scoreRaw)
        : null;
    const rationale =
      (typeof rec.rationale === 'string' && rec.rationale.trim()) ||
      (typeof rec.reason === 'string' && rec.reason.trim()) ||
      null;
    out.push({ code: code || name, name: name || code, score, rationale });
  }
  return out.slice(0, 8);
});

// 规则新增 / 编辑弹窗
const ruleDialogOpen = ref(false);
const editingRuleId = ref<string | null>(null);
const ruleKind = ref('include');
const ruleField = ref('industry');
const ruleOperator = ref('contains');
const ruleValue = ref('');
const ruleWeight = ref('10');
const ruleRationale = ref('');

const ruleKindOptions = computed<SelectOption[]>(() => [
  { value: 'include', label: t('sourcing.strategy.include') },
  { value: 'boost', label: t('sourcing.strategy.boost') },
  { value: 'exclude', label: t('sourcing.strategy.exclude') },
]);

const ruleOperatorOptions = computed<SelectOption[]>(() => [
  { value: 'contains', label: t('sourcing.strategy.contains') },
  { value: 'equals', label: t('sourcing.strategy.equals') },
  { value: 'in', label: t('sourcing.strategy.in') },
  { value: 'not_contains', label: t('sourcing.strategy.not_contains') },
]);

function ruleFieldLabel(field: string) {
  const code = field.toLowerCase();
  return ['industry', 'country', 'market', 'product', 'keyword'].includes(code)
    ? t('sourcing.strategy.' + code)
    : field;
}

function openCreateRuleDialog() {
  editingRuleId.value = null;
  ruleKind.value = 'include';
  ruleField.value = 'industry';
  ruleOperator.value = 'contains';
  ruleValue.value = '';
  ruleWeight.value = '10';
  ruleRationale.value = '';
  ruleDialogOpen.value = true;
}

function openEditRuleDialog(rule: BuyerProfileRule) {
  editingRuleId.value = rule.id;
  ruleKind.value = rule.kind;
  ruleField.value = rule.field;
  ruleOperator.value = rule.operator;
  ruleValue.value =
    typeof rule.value === 'string' ? rule.value : JSON.stringify(rule.value ?? '');
  ruleWeight.value = String(rule.weight ?? 10);
  ruleRationale.value = rule.rationale ?? '';
  ruleDialogOpen.value = true;
}

const saveRuleMutation = useMutation({
  mutationFn: () => {
    const weightNum = Number(ruleWeight.value);
    const payload = {
      kind: ruleKind.value,
      field: ruleField.value.trim(),
      operator: ruleOperator.value,
      value: ruleValue.value.trim(),
      weight: Number.isFinite(weightNum) ? weightNum : 10,
      ...(ruleRationale.value.trim() ? { rationale: ruleRationale.value.trim() } : {}),
    };
    if (editingRuleId.value) {
      return sourcingApi.updateBuyerProfileRule(editingRuleId.value, payload);
    }
    return sourcingApi.createBuyerProfileRule(selectedIcpId.value, payload);
  },
  onSuccess: () => {
    toast.success(
      editingRuleId.value
        ? t('sourcing.strategy.ruleUpdateSuccess')
        : t('sourcing.strategy.ruleCreateSuccess'),
    );
    ruleDialogOpen.value = false;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.strategy.ruleSaveFailed'));
  },
});

// Admin 专属删除规则确认弹窗（普通 Member 彻底不渲染触发按钮，零 403）
const deleteRuleDialogOpen = ref(false);
const pendingDeleteRule = ref<BuyerProfileRule | null>(null);

function requestDeleteRule(rule: BuyerProfileRule) {
  if (!isAdmin.value) return;
  pendingDeleteRule.value = rule;
  deleteRuleDialogOpen.value = true;
}

const deleteRuleMutation = useMutation({
  mutationFn: (ruleId: string) => {
    if (!isAdmin.value) return Promise.reject(new Error('Admin role required'));
    return sourcingApi.deleteBuyerProfileRule(ruleId);
  },
  onSuccess: () => {
    toast.success(t('sourcing.strategy.ruleDeleteSuccess'));
    deleteRuleDialogOpen.value = false;
    pendingDeleteRule.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.strategy.ruleDeleteFailed'));
  },
});

// 新建买家画像弹窗（240s 长耗时 + 写入 useBgTasksStore 联动顶栏胶囊）
const createProfileDialogOpen = ref(false);
const newProfileName = ref('');
const newProfileMarkets = ref('');
const newProfileProducts = ref('');
const newProfileScenario = ref<'distribution' | 'equipment_integration' | 'factory_direct'>('distribution');
const creatingProfile = ref(false);

const scenarioOptions = computed<SelectOption[]>(() => [
  { value: 'distribution', label: t('sourcing.strategy.scenarioDistribution') },
  { value: 'equipment_integration', label: t('sourcing.strategy.scenarioEquipmentIntegration') },
  { value: 'factory_direct', label: t('sourcing.strategy.scenarioFactoryDirect') },
]);

async function handleSubmitCreateProfile() {
  if (!companyId.value || creatingProfile.value) return;
  creatingProfile.value = true;

  const markets = newProfileMarkets.value
    .split(/[,，\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const productLines = newProfileProducts.value
    .split(/[,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const input: CreateBuyerProfileInput = {
    ...(newProfileName.value.trim() ? { name: newProfileName.value.trim() } : {}),
    ...(markets.length > 0 ? { confirmedTargetMarkets: markets } : {}),
    ...(productLines.length > 0 ? { productLines } : {}),
    procurementScenario: newProfileScenario.value,
  };

  const bgTaskId = `sourcing-create-profile-${Date.now()}`;
  const controller = new AbortController();
  bgTasksStore.registerTask(
    {
      id: bgTaskId,
      kind: 'long-request',
      title: t('sourcing.strategy.createProfileBgTitle'),
      stageLabel: t('sourcing.strategy.createProfileBgStage'),
      progress: null,
      resultRoute: ROUTES.SOURCING_STRATEGY,
    },
    controller,
  );

  // 关闭弹窗允许用户在 240s 生成期间自由浏览其他页面，顶栏进度胶囊持续跟踪
  createProfileDialogOpen.value = false;

  try {
    const company = companyId.value;
    const created = await write(`profile:create:${company}`, input, (body, attemptId) =>
      sourcingApi.createBuyerProfile(company, { ...body, attemptId }, controller.signal));
    bgTasksStore.updateTask(bgTaskId, {
      status: 'succeeded',
      progress: 100,
      stageLabel: t('sourcing.strategy.createProfileSuccess', { name: created.name }),
    });
    toast.success(t('sourcing.strategy.createProfileSuccess', { name: created.name }));
    newProfileName.value = '';
    newProfileMarkets.value = '';
    newProfileProducts.value = '';
    await queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    selectedIcpId.value = created.id;
  } catch (err) {
    if (err instanceof ApiError && err.isAborted) {
      bgTasksStore.updateTask(bgTaskId, { status: 'aborted' });
      toast.info(t('sourcing.strategy.createProfileAborted'));
    } else {
      const msg = (err instanceof ApiError && err.userCopy?.title) || t('sourcing.strategy.createProfileFailed');
      bgTasksStore.updateTask(bgTaskId, { status: 'failed', errorMessage: msg });
      toast.error(msg);
    }
  } finally {
    creatingProfile.value = false;
  }
}

// ── 辅助格式化函数 ──

const formatDateTime = (raw: unknown) => displayTime(raw, '—', 'MM-DD HH:mm');

function formatDeliveryTarget(target: DiscoveryDeliveryTarget | undefined): string {
  if (!target) return '—';
  return target === 'all'
    ? t('sourcing.tasks.runTargetAll')
    : t('sourcing.tasks.runTargetCount', { count: target });
}

function taskStatusMeta(status: string): { label: string; tone: 'success' | 'warning' | 'neutral' } {
  const s = status.toLowerCase();
  if (s === 'active') return { label: t('sourcing.tasks.statusActive'), tone: 'success' };
  if (s === 'paused') return { label: t('sourcing.tasks.statusPaused'), tone: 'warning' };
  if (s === 'archived') return { label: t('sourcing.tasks.statusArchived'), tone: 'neutral' };
  return { label: t('sourcing.tasks.statusUnknown'), tone: 'neutral' };
}

function runStatusMeta(status: string): {
  label: string;
  tone: 'info' | 'success' | 'warning' | 'danger' | 'neutral';
} {
  const s = status.toUpperCase();
  if (s === 'RUNNING') return { label: t('sourcing.tasks.runStatusRunning'), tone: 'info' };
  if (s === 'DONE') return { label: t('sourcing.tasks.runStatusDone'), tone: 'success' };
  if (s === 'PARTIAL') return { label: t('sourcing.tasks.runStatusPartial'), tone: 'warning' };
  if (s === 'FAILED') return { label: t('sourcing.tasks.runStatusFailed'), tone: 'danger' };
  if (s === 'CANCELLED') return { label: t('sourcing.tasks.runStatusCancelled'), tone: 'neutral' };
  return { label: t('sourcing.tasks.statusUnknown'), tone: 'neutral' };
}

function formatRuleValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  if (value === null || value === undefined) return '—';
  return JSON.stringify(value);
}

function handleRefreshAll() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
}
</script>

<template>
  <section
    class="mx-auto max-w-[1320px] space-y-4 px-4 py-5 sm:px-7 sm:py-6"
    data-gs="sourcing-view"
  >
    <!-- ====================================================================== -->
    <!-- 1. 找客与买家画像选择器                  -->
    <!-- ====================================================================== -->
    <header
      class="flex flex-wrap items-center justify-between gap-4"
      data-gs="sourcing-header"
    >
      <div class="min-w-0 space-y-1.5">
        <div class="flex items-center gap-2.5">
          <h1
            class="font-display text-[24px] leading-tight font-semibold tracking-[-0.03em] text-ink-primary sm:text-[26px]"
          >
            {{ t('sourcing.header.title') }}
          </h1>
        </div>
        <p class="text-[13px] text-ink-muted">
          {{ t('sourcing.header.subtitle') }}
        </p>
      </div>

      <div
        v-if="!isDayZero"
        class="flex flex-wrap items-center gap-2.5"
        data-gs="sourcing-header-actions"
      >
        <!-- 买家画像选择器 -->
        <div class="flex min-w-0 items-center gap-2">
          <span class="hidden shrink-0 whitespace-nowrap text-xs font-medium text-ink-muted sm:inline">
            {{ t('sourcing.header.profileLabel') }}
          </span>
          <UiSelect
            v-if="profileSelectOptions.length > 0"
            v-model="selectedIcpId"
            :options="profileSelectOptions"
            :placeholder="t('sourcing.header.profilePlaceholder')"
            class="h-9 min-w-[200px] max-w-[260px] truncate whitespace-nowrap [&>span]:min-w-0 [&>span]:truncate"
            data-gs="sourcing-profile-select"
          />
        </div>

        <UiButton
          variant="outline"
          size="sm"
          class="size-9 px-0 text-ink-secondary hover:text-ink-primary"
          :title="t('sourcing.header.refresh')"
          data-gs="sourcing-refresh-btn"
          @click="handleRefreshAll"
        >
          <RefreshCw class="size-4" />
          <span class="sr-only">{{ t('sourcing.header.refresh') }}</span>
        </UiButton>

        <UiButton
          variant="outline"
          size="sm"
          class="h-9 px-3.5"
          :loading="creatingProfile"
          data-gs="sourcing-new-profile-btn"
          @click="createProfileDialogOpen = true"
        >
          <Sparkles class="size-3.5" />
          <span>{{ t('sourcing.header.newProfileCta') }}</span>
        </UiButton>

        <!-- 国际炽橙主 CTA：发起新寻源 -->
        <UiButton
          variant="primary"
          size="sm"
          class="h-9 px-4"
          :disabled="!selectedIcpId"
          data-gs="sourcing-start-cta"
          @click="handleStartSourcingCta"
        >
          <Play class="size-3.5" />
          <span>{{ t('sourcing.header.startSourcingCta') }}</span>
        </UiButton>
      </div>
    </header>

    <!-- ====================================================================== -->
    <!-- 2. Day 0 守卫（companyId === null 时绝不发 /api/companies/null/...）     -->
    <!-- ====================================================================== -->
    <article
      v-if="isDayZero"
      class="overflow-hidden rounded-lg bg-tray-warm"
      data-gs="sourcing-day0-guard"
    >
      <div class="grid grid-cols-1 items-center lg:grid-cols-12">
        <div class="space-y-4 p-6 sm:p-8 lg:col-span-7">
          <div class="space-y-2">
            <h2 class="font-display text-xl font-semibold tracking-[-0.02em] text-ink-primary">
              {{ t('sourcing.dayZero.title') }}
            </h2>
            <p class="max-w-xl text-sm leading-relaxed text-ink-secondary">
              {{ t('sourcing.dayZero.desc') }}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2.5 pt-1">
            <UiButton
              variant="primary"
              size="md"
              data-gs="sourcing-day0-catalog-cta"
              @click="router.push(ROUTES.CATALOG)"
            >
              <span>{{ t('sourcing.dayZero.primaryCta') }}</span>
              <ArrowRight class="size-4" />
            </UiButton>
            <UiButton
              variant="outline"
              size="md"
              @click="router.push(ROUTES.CUSTOMERS)"
            >
              {{ t('sourcing.dayZero.secondaryCta') }}
            </UiButton>
          </div>
        </div>
        <div class="flex items-center justify-center bg-tray-warm/65 px-6 py-8 lg:col-span-5">
          <img :src="atelierMedia.emptyOnboardingAtelier" alt="" class="w-full max-w-xs rounded-lg mix-blend-multiply dark:mix-blend-normal" />
        </div>
      </div>
    </article>

    <!-- ====================================================================== -->
    <!-- 3. 主工作台：三子视图 Tabs（leads / tasks / strategy）                    -->
    <!-- ====================================================================== -->
    <template v-else>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <UiTabs
          variant="underline"
          class="min-w-0 flex-1"
          :model-value="activeTab"
          :items="tabItems"
          data-gs="sourcing-tabs"
          @update:model-value="handleTabModelUpdate"
        />

        <span
          v-if="selectedProfileSummary"
          class="hidden max-w-[320px] items-center gap-2 text-xs text-ink-muted md:inline-flex"
        >
          <span
            class="gs-dot shrink-0"
            :class="selectedProfileSummary.status.toLowerCase() === 'active' ? 'gs-dot-pine' : 'gs-dot-brass'"
          />
          <span class="truncate font-medium text-ink-secondary">{{ selectedProfileSummary.name }}</span>
          <span class="gs-tabular shrink-0">
            {{ t('sourcing.header.profileVersion', { version: selectedProfileSummary.version }) }}
          </span>
        </span>
      </div>

      <!-- ==================================================================== -->
      <!-- TAB 1：线索池（leads）                                                -->
      <!-- ==================================================================== -->
      <section v-if="activeTab === 'leads'" class="space-y-4" data-gs="sourcing-tab-leads">
        <!-- 无买家画像空态 -->
        <div
          v-if="!profilesQuery.isPending.value && profiles.length === 0"
          class="flex flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          data-gs="sourcing-leads-empty-no-profile"
        >
          <img :src="atelierMedia.emptySourcing" alt="" class="w-52 rounded-lg mix-blend-multiply dark:mix-blend-normal" />
          <div class="max-w-md space-y-1.5">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.leads.emptyNoProfileTitle') }}
            </h2>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('sourcing.leads.emptyNoProfileDesc') }}
            </p>
          </div>
          <UiButton variant="primary" size="sm" @click="createProfileDialogOpen = true">
            <Sparkles class="size-3.5" />
            {{ t('sourcing.leads.emptyNoProfileCta') }}
          </UiButton>
        </div>

        <template v-else>
          <!-- 队列计数胶囊条 + 搜索框 -->
          <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div class="flex flex-wrap items-center gap-1.5" data-gs="sourcing-queue-capsules">
              <button
                v-for="cap in queueCapsules"
                :key="cap.key"
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-sm border px-2.5 py-1.5 text-xs font-medium transition-colors duration-150"
                :aria-pressed="selectedQueue === cap.key"
                :class="
                  selectedQueue === cap.key
                    ? 'border-brand-border bg-brand-tint text-brand-ink'
                    : 'border-transparent bg-surface text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
                "
                :data-gs="`sourcing-queue-${cap.key}`"
                @click="selectedQueue = cap.key"
              >
                <span>{{ cap.label }}</span>
                <span
                  v-if="cap.count !== null"
                  class="gs-tabular rounded-pill px-1.5 py-0.5 text-[11px]"
                  :class="
                    selectedQueue === cap.key
                      ? 'bg-surface/80 text-brand-ink'
                      : 'bg-surface-subtle text-ink-muted'
                  "
                >
                  {{ cap.count }}
                </span>
              </button>
            </div>

            <div class="relative w-full lg:max-w-72">
              <Search
                class="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ink-muted"
                aria-hidden="true"
              />
              <UiInput
                v-model="leadSearch"
                :aria-label="t('sourcing.leads.searchPlaceholder')"
                type="search"
                :placeholder="t('sourcing.leads.searchPlaceholder')"
                class="h-8.5 pl-8.5 text-xs"
                data-gs="sourcing-leads-search"
              />
            </div>
          </div>

          <!-- 错误态 -->
          <div
            v-if="leadsQuery.isError.value"
            class="gs-panel-brass flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
            data-gs="sourcing-leads-error"
          >
            <div class="space-y-0.5">
              <p class="text-xs font-semibold">{{ t('sourcing.leads.loadErrorTitle') }}</p>
              <p class="text-xs opacity-90">{{ t('sourcing.leads.loadErrorDesc') }}</p>
            </div>
            <UiButton variant="outline" size="xs" @click="leadsQuery.refetch()">
              <RefreshCw class="size-3.5" />
              {{ t('sourcing.leads.retryBtn') }}
            </UiButton>
          </div>

          <!-- 加载骨架 -->
          <div
            v-else-if="leadsQuery.isPending.value"
            class="divide-y divide-border-subtle"
            data-gs="sourcing-leads-loading"
          >
            <div v-for="i in 5" :key="i" class="flex items-center justify-between gap-4 px-4 py-3.5">
              <div class="h-4 w-48 animate-pulse rounded bg-surface-subtle" />
              <div class="h-4 w-20 animate-pulse rounded bg-surface-subtle" />
              <div class="h-4 w-16 animate-pulse rounded bg-surface-subtle" />
              <div class="h-4 w-24 animate-pulse rounded bg-surface-subtle" />
            </div>
          </div>

          <!-- 空态（EmptySourcingCompass + 明确下一步引导） -->
          <div
            v-else-if="filteredLeads.length === 0"
            class="flex flex-col items-center justify-center gap-4 px-6 py-12 text-center"
            data-gs="sourcing-leads-empty"
          >
            <img :src="atelierMedia.emptySourcing" alt="" class="w-52 rounded-lg mix-blend-multiply dark:mix-blend-normal" />
            <div class="max-w-md space-y-1.5">
              <h3 class="font-display text-base font-semibold text-ink-primary">
                {{ t('sourcing.leads.emptyQueueTitle') }}
              </h3>
              <p class="text-xs leading-relaxed text-ink-secondary">
                {{ t('sourcing.leads.emptyQueueDesc') }}
              </p>
            </div>
            <div class="flex flex-wrap items-center justify-center gap-2">
              <UiButton
                v-if="selectedQueue !== 'all' || leadSearch.trim()"
                variant="outline"
                size="sm"
                @click="
                  selectedQueue = 'all';
                  leadSearch = '';
                "
              >
                {{ t('sourcing.leads.emptyQueueResetCta') }}
              </UiButton>
              <UiButton variant="primary" size="sm" @click="handleStartSourcingCta">
                <Play class="size-3.5" />
                {{ t('sourcing.leads.emptyQueueStartCta') }}
              </UiButton>
            </div>
          </div>

          <!-- 极净零斑马纹细线表 -->
          <div v-else class="@container lead-list bg-surface" data-gs="sourcing-leads-table">
            <div class="overflow-x-auto">
              <table class="w-full border-collapse text-left">
                <thead class="gs-table-head bg-surface">
                  <tr>
                    <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colCompany') }}</th>
                    <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colCountry') }}</th>
                    <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colScore') }}</th>
                    <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colSignals') }}</th>
                    <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colStatus') }}</th>
                    <th class="px-4 py-2.5 text-right font-medium">{{ t('sourcing.leads.colActions') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="lead in filteredLeads"
                    :key="lead.id"
                    class="gs-table-row cursor-pointer"
                    :class="{ 'gs-row-selected': activeDrawerLead?.id === lead.id && drawerOpen }"
                    :aria-current="activeDrawerLead?.id === lead.id && drawerOpen ? 'true' : undefined"
                    :data-selected="activeDrawerLead?.id === lead.id && drawerOpen ? 'true' : undefined"
                    :data-gs="`sourcing-lead-row-${lead.id}`"
                    @click="openLeadDrawer(lead)"
                  >
                    <td class="px-4 py-3">
                      <div class="flex items-center gap-3">
                        <EntityAvatar kind="company" v-bind="companyAvatarProps(lead)" size="sm" :country="lead.company?.country" :name="lead.company?.name?.trim() || t('sourcing.leads.unknownCompany')" />
                        <div class="min-w-0">
                          <p class="max-w-72 truncate text-sm font-semibold text-ink-primary">
                            {{ lead.company?.name?.trim() || t('sourcing.leads.unknownCompany') }}
                          </p>
                          <p class="max-w-72 truncate text-xs text-ink-muted">
                            {{ lead.company?.domain?.trim() || t('sourcing.leads.noDomain') }}
                          </p>
                        </div>
                      </div>
                    </td>

                    <td class="px-4 py-3 text-xs font-medium text-ink-secondary">
                      {{ formatCountryLabel(lead.company?.country, locale) || t('sourcing.leads.unknownCountry') }}
                    </td>

                    <td class="px-4 py-3">
                      <span
                        v-if="normalizeLeadScore(lead) !== null"
                        :class="
                          (normalizeLeadScore(lead) ?? 0) >= 75
                            ? 'gs-triad-mint'
                            : (normalizeLeadScore(lead) ?? 0) >= 50
                              ? 'gs-triad-amber'
                              : 'gs-triad-slate'
                        "
                        class="gs-tabular"
                      >
                        {{ t('sourcing.leads.scoreLabel', { score: normalizeLeadScore(lead) }) }}
                      </span>
                      <span v-else class="gs-triad-slate">
                        {{ t('sourcing.leads.scorePending') }}
                      </span>
                    </td>

                    <td class="px-4 py-3">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span v-if="lead.hasCompanyWrittenChannel" class="gs-triad-slate">
                          {{ t('sourcing.leads.signalWritten') }}
                        </span>
                        <span v-if="lead.hasNamedContactEmail" class="gs-triad-mint">
                          {{ t('sourcing.leads.signalNamedContact') }}
                        </span>
                        <span
                          v-if="!lead.hasCompanyWrittenChannel && !lead.hasNamedContactEmail"
                          class="text-xs text-ink-muted"
                        >
                          {{ t('sourcing.leads.signalBasicOnly') }}
                        </span>
                      </div>
                    </td>

                    <td class="px-4 py-3">
                      <UiBadge :tone="leadStatusBadge(lead).tone" dot>
                        {{ leadStatusBadge(lead).label }}
                      </UiBadge>
                      <p v-if="revisionLabel(lead, t)" class="max-w-36 truncate text-xs text-ink-muted"
                        :title="revisionLabel(lead, t)">{{ revisionLabel(lead, t) }}</p>
                    </td>

                    <td class="px-4 py-3 text-right" @click.stop>
                      <div class="inline-flex items-center justify-end gap-1.5">
                        <UiButton
                          variant="ghost"
                          size="xs"
                          data-gs="sourcing-lead-inspect-btn"
                          @click="openLeadDrawer(lead)"
                        >
                          <Eye class="size-3.5" />
                          {{ t('sourcing.leads.actionDetail') }}
                        </UiButton>

                        <!-- 严格走 isLeadAcceptable(lead) 守卫：已采纳及 pending/excluded/rejected/suppressed/sanctions_hold 绝不显示采纳 -->
                        <UiButton
                          v-if="isLeadAcceptable(lead)"
                          variant="primary"
                          size="xs"
                          :loading="acceptingLeadId === lead.id"
                          data-gs="sourcing-lead-accept-btn"
                          @click="quickAcceptMutation.mutate(lead)"
                        >
                          <Check class="size-3.5" />
                          {{ t('sourcing.leads.actionAccept') }}
                        </UiButton>
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <!-- 游标分页条 -->
            <footer class="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle bg-shell/60 px-4 py-2.5 text-xs text-ink-muted">
              <div class="flex items-center gap-3">
                <span class="gs-tabular">
                  {{ t('sourcing.leads.countSummary', { shown: filteredLeads.length }) }}
                </span>
                <span class="gs-tabular">
                  {{ t('sourcing.leads.pageIndicator', { page: currentPageNumber }) }}
                </span>
              </div>
              <div class="flex items-center gap-2">
                <UiButton
                  variant="outline"
                  size="xs"
                  :disabled="!hasPrevLeadPage"
                  data-gs="sourcing-leads-prev-page"
                  @click="goPrevLeadPage"
                >
                  <ChevronLeft class="size-3.5" />
                  {{ t('sourcing.leads.prevPage') }}
                </UiButton>
                <UiButton
                  variant="outline"
                  size="xs"
                  :disabled="!hasNextLeadPage"
                  data-gs="sourcing-leads-next-page"
                  @click="goNextLeadPage"
                >
                  {{ t('sourcing.leads.nextPage') }}
                  <ChevronRight class="size-3.5" />
                </UiButton>
              </div>
            </footer>
          </div>
        </template>
      </section>

      <!-- ==================================================================== -->
      <!-- TAB 2：寻源任务与运行（tasks）                                         -->
      <!-- ==================================================================== -->
      <section v-else-if="activeTab === 'tasks'" class="space-y-5" data-gs="sourcing-tab-tasks">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
            <span class="gs-triad-slate gs-tabular">
              {{ t('sourcing.tasks.summaryTotal', { count: tasks.length }) }}
            </span>
            <span class="gs-triad-mint gs-tabular">
              {{ t('sourcing.tasks.summaryActive', { count: activeTasksCount }) }}
            </span>
          </div>

          <UiButton
            variant="primary"
            size="sm"
            data-gs="sourcing-create-task-btn"
            @click="createTaskDialogOpen = true"
          >
            <Plus class="size-4" />
            {{ t('sourcing.tasks.createBtn') }}
          </UiButton>
        </div>

        <!-- 加载态 -->
        <div v-if="tasksQuery.isPending.value" class="space-y-3">
          <div v-for="i in 3" :key="i" class="gs-card h-24 animate-pulse bg-surface-subtle/50" />
        </div>

        <!-- 任务空态 -->
        <div
          v-else-if="tasks.length === 0"
          class="flex flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          data-gs="sourcing-tasks-empty"
        >
          <img :src="atelierMedia.emptySourcing" alt="" class="w-52 rounded-lg mix-blend-multiply dark:mix-blend-normal" />
          <div class="max-w-md space-y-1.5">
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.tasks.emptyTitle') }}
            </h3>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('sourcing.tasks.emptyDesc') }}
            </p>
          </div>
          <UiButton variant="primary" size="sm" @click="createTaskDialogOpen = true">
            <Plus class="size-4" />
            {{ t('sourcing.tasks.emptyCta') }}
          </UiButton>
        </div>

        <!-- 任务卡片列表 -->
        <div v-else class="divide-y divide-border-subtle border-y border-border-subtle" data-gs="sourcing-tasks-list">
          <article
            v-for="task in tasks"
            :key="task.id"
            class="overflow-hidden bg-surface"
            :data-gs="`sourcing-task-card-${task.id}`"
          >
            <div class="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
              <div class="min-w-0 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <h3 class="truncate text-sm font-semibold text-ink-primary">
                    {{ task.name }}
                  </h3>
                  <UiBadge :tone="taskStatusMeta(task.status).tone" dot>
                    {{ taskStatusMeta(task.status).label }}
                  </UiBadge>
                </div>
                <p class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                  <span class="gs-tabular">
                    {{
                      t('sourcing.tasks.lastRunLabel', {
                        time: task.lastRunAt ? formatDateTime(task.lastRunAt) : t('sourcing.tasks.neverRun'),
                      })
                    }}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span class="gs-tabular">
                    {{ t('sourcing.tasks.runCountLabel', { count: task.runCount ?? task.runs.length }) }}
                  </span>
                </p>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <UiButton
                  v-if="task.status.toLowerCase() === 'active'"
                  variant="primary"
                  size="xs"
                  data-gs="sourcing-task-run-btn"
                  @click="openRunDialogForTask(task)"
                >
                  <Play class="size-3.5" />
                  {{ t('sourcing.tasks.actionRun') }}
                </UiButton>

                <UiButton
                  v-if="task.status.toLowerCase() === 'active'"
                  variant="outline"
                  size="xs"
                  :loading="toggleTaskStatusMutation.isPending.value"
                  data-gs="sourcing-task-pause-btn"
                  @click="toggleTaskStatusMutation.mutate({ taskId: task.id, status: 'paused' })"
                >
                  <Pause class="size-3.5" />
                  {{ t('sourcing.tasks.actionPause') }}
                </UiButton>

                <UiButton
                  v-else-if="task.status.toLowerCase() === 'paused'"
                  variant="outline"
                  size="xs"
                  :loading="toggleTaskStatusMutation.isPending.value"
                  data-gs="sourcing-task-resume-btn"
                  @click="toggleTaskStatusMutation.mutate({ taskId: task.id, status: 'active' })"
                >
                  <Play class="size-3.5" />
                  {{ t('sourcing.tasks.actionResume') }}
                </UiButton>

                <UiButton
                  variant="ghost"
                  size="xs"
                  data-gs="sourcing-task-expand-runs-btn"
                  @click="toggleExpandTask(task.id)"
                >
                  <span>
                    {{
                      expandedTaskIds.has(task.id)
                        ? t('sourcing.tasks.actionCollapseRuns')
                        : t('sourcing.tasks.actionExpandRuns', { count: task.runs.length })
                    }}
                  </span>
                  <ChevronUp v-if="expandedTaskIds.has(task.id)" class="size-3.5" />
                  <ChevronDown v-else class="size-3.5" />
                </UiButton>
              </div>
            </div>

            <!-- 展开的历史运行批次与实时进度 -->
            <div
              v-if="expandedTaskIds.has(task.id)"
              class="border-t border-border-subtle bg-shell/65 px-5 py-4 space-y-3"
              data-gs="sourcing-task-runs-panel"
            >
              <div
                v-if="task.runs.length === 0"
                class="rounded-sm border border-border-subtle bg-surface px-4 py-3 text-xs space-y-1"
              >
                <p class="font-medium text-ink-primary">{{ t('sourcing.tasks.runsEmptyTitle') }}</p>
                <p class="text-ink-muted">{{ t('sourcing.tasks.runsEmptyDesc') }}</p>
              </div>

              <div v-else class="space-y-2.5">
                <div
                  v-for="run in task.runs"
                  :key="run.id"
                  class="rounded-sm border border-border-subtle bg-surface px-4 py-3 space-y-3"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2.5">
                    <div class="flex flex-wrap items-center gap-2 text-xs">
                      <UiBadge :tone="runStatusMeta(run.status).tone" dot>
                        {{ runStatusMeta(run.status).label }}
                      </UiBadge>
                      <span v-if="run.attempt" class="gs-tabular font-medium text-ink-primary">
                        {{ t('sourcing.tasks.runAttemptLabel', { attempt: run.attempt }) }}
                      </span>
                      <span v-if="run.deliveryTarget" class="gs-triad-slate">
                        {{
                          t('sourcing.tasks.runTargetLabel', {
                            target: formatDeliveryTarget(run.deliveryTarget),
                          })
                        }}
                      </span>
                      <span class="gs-tabular text-ink-muted">
                        {{ formatDateTime(run.startedAt) }}
                      </span>
                    </div>

                    <div class="flex flex-wrap items-center gap-1.5">
                      <UiButton
                        v-if="run.runId"
                        variant="ghost"
                        size="xs"
                        data-gs="sourcing-run-progress-btn"
                        @click="inspectedRunId = inspectedRunId === run.runId ? null : run.runId"
                      >
                        <Activity class="size-3.5" />
                        {{ t('sourcing.tasks.runInspectProgress') }}
                      </UiButton>

                      <UiButton
                        v-if="run.runId && run.status.toUpperCase() === 'RUNNING'"
                        variant="outline"
                        size="xs"
                        class="text-cinnabar-ink hover:border-cinnabar-border"
                        data-gs="sourcing-run-cancel-btn"
                        @click="requestCancelRun(run.runId)"
                      >
                        <Square class="size-3" />
                        {{ t('sourcing.tasks.runCancelBtn') }}
                      </UiButton>

                      <UiButton
                        v-if="
                          task.status.toLowerCase() === 'active' &&
                          run.runId &&
                          (run.status.toUpperCase() === 'DONE' || run.status.toUpperCase() === 'PARTIAL') &&
                          run.deliveryTarget !== 'all'
                        "
                        variant="outline"
                        size="xs"
                        data-gs="sourcing-run-more-btn"
                        @click="openMoreDialog(task, run)"
                      >
                        <TrendingUp class="size-3.5" />
                        {{ t('sourcing.tasks.runMoreBtn') }}
                      </UiButton>
                    </div>
                  </div>

                  <!-- 实时三段进度投影 -->
                  <div
                    v-if="run.runId && inspectedRunId === run.runId"
                    class="rounded-sm border border-border-subtle bg-tray-warm/65 p-3.5 space-y-2.5"
                    data-gs="sourcing-run-progress-box"
                  >
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold text-ink-primary">
                        {{ t('sourcing.tasks.progressTitle') }}
                      </span>
                      <UiButton variant="ghost" size="xs" @click="runProgressQuery.refetch()">
                        <RefreshCw class="size-3" />
                        {{ t('sourcing.tasks.progressRefresh') }}
                      </UiButton>
                    </div>

                    <p v-if="runProgressQuery.isPending.value" class="text-xs text-ink-muted">
                      {{ t('sourcing.tasks.progressLoading') }}
                    </p>
                    <p v-else-if="runProgressQuery.isError.value" class="text-xs text-cinnabar-ink">
                      {{ t('sourcing.tasks.progressError') }}
                    </p>
                    <p
                      v-else-if="parsedRunProgress?.pipelineMode === 'legacy'"
                      class="text-xs text-ink-secondary"
                    >
                      {{ t('sourcing.tasks.progressLegacyHint') }}
                    </p>
                    <div
                      v-else-if="parsedRunProgress"
                      class="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
                    >
                      <div class="rounded-sm border border-border-subtle bg-surface px-3 py-2 text-xs space-y-1">
                        <p class="font-semibold text-ink-primary">{{ t('sourcing.tasks.progressStageL0') }}</p>
                        <p class="gs-tabular text-ink-secondary">
                          {{
                            t('sourcing.tasks.progressL0Detail', {
                              done: Number(parsedRunProgress.l0?.queriesCompleted ?? 0),
                              total: Number(parsedRunProgress.l0?.queriesTotal ?? 0),
                              recalled: Number(parsedRunProgress.l0?.candidatesRecalled ?? 0),
                            })
                          }}
                        </p>
                      </div>
                      <div class="rounded-sm border border-border-subtle bg-surface px-3 py-2 text-xs space-y-1">
                        <p class="font-semibold text-ink-primary">{{ t('sourcing.tasks.progressStageL1') }}</p>
                        <p class="gs-tabular text-ink-secondary">
                          {{
                            t('sourcing.tasks.progressL1Detail', {
                              done: Number(parsedRunProgress.l1?.processed ?? 0),
                              total: Number(parsedRunProgress.l1?.total ?? 0),
                              match: Number(parsedRunProgress.l1?.fitMatch ?? 0),
                            })
                          }}
                        </p>
                      </div>
                      <div class="rounded-sm border border-border-subtle bg-surface px-3 py-2 text-xs space-y-1">
                        <p class="font-semibold text-ink-primary">{{ t('sourcing.tasks.progressStageL2') }}</p>
                        <p class="gs-tabular text-ink-secondary">
                          {{
                            t('sourcing.tasks.progressL2Detail', {
                              done: Number(parsedRunProgress.l2?.enriched ?? 0),
                              selected: Number(parsedRunProgress.l2?.selected ?? 0),
                              contacts: Number(parsedRunProgress.l2?.contactsFound ?? 0),
                            })
                          }}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </article>
        </div>

        <!-- 历史引擎运行引用记录 -->
        <div
          v-if="(runLinksQuery.data.value?.length ?? 0) > 0"
          class="space-y-3 border-t border-border-subtle pt-5"
          data-gs="sourcing-run-links"
        >
          <h3 class="text-xs font-semibold text-ink-primary">
            {{ t('sourcing.tasks.recentLinksTitle') }}
          </h3>
          <div class="gs-clean-list">
            <div
              v-for="link in (runLinksQuery.data.value ?? []).slice(0, 6)"
              :key="link.runId"
              class="gs-clean-list-row"
            >
              <span class="text-xs text-ink-secondary" :title="link.runId">
                {{ t('sourcing.tasks.historyReference', { reference: link.runId.slice(0, 8) }) }}
              </span>
              <span class="gs-tabular text-xs text-ink-muted">{{ formatDateTime(link.startedAt) }}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- ==================================================================== -->
      <!-- TAB 3：买家画像与策略（strategy）                                      -->
      <!-- ==================================================================== -->
      <section v-else class="space-y-6" data-gs="sourcing-tab-strategy">
        <!-- 无买家画像空态 -->
        <div
          v-if="!profilesQuery.isPending.value && !activeProfileDetail"
          class="flex flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          data-gs="sourcing-strategy-empty"
        >
          <img :src="atelierMedia.emptySourcing" alt="" class="w-52 rounded-lg mix-blend-multiply dark:mix-blend-normal" />
          <div class="max-w-md space-y-1.5">
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.strategy.emptyProfileTitle') }}
            </h3>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('sourcing.strategy.emptyProfileDesc') }}
            </p>
          </div>
          <UiButton variant="primary" size="sm" @click="createProfileDialogOpen = true">
            <Sparkles class="size-3.5" />
            {{ t('sourcing.strategy.emptyProfileCta') }}
          </UiButton>
        </div>

        <div v-else-if="activeProfileDetail" class="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <!-- 左 8 栏：买家画像详情 + 画像匹配规则 -->
          <div class="space-y-6 lg:col-span-8">
            <!-- 买家画像概览卡 -->
            <article class="space-y-5" data-gs="sourcing-profile-card">
              <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle pb-4">
                <div class="space-y-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <h2 class="font-display text-lg font-semibold text-ink-primary">
                      {{ activeProfileDetail.name }}
                    </h2>
                    <UiBadge
                      :tone="activeProfileDetail.status.toLowerCase() === 'active' ? 'success' : 'warning'"
                      dot
                    >
                      {{
                        activeProfileDetail.status.toLowerCase() === 'active'
                          ? t('sourcing.strategy.statusActive')
                          : t('sourcing.strategy.statusDraft')
                      }}
                    </UiBadge>
                    <span class="gs-triad-slate gs-tabular">
                      {{ t('sourcing.strategy.versionBadge', { version: activeProfileDetail.version }) }}
                    </span>
                  </div>
                  <p class="text-xs text-ink-muted">
                    {{
                      t('sourcing.strategy.createdAtLabel', {
                        date: formatDateTime(activeProfileDetail.createdAt),
                      })
                    }}
                  </p>
                </div>

                <UiButton
                  v-if="activeProfileDetail.status.toLowerCase() !== 'active'"
                  variant="primary"
                  size="xs"
                  :loading="activateProfileMutation.isPending.value"
                  data-gs="sourcing-activate-profile-btn"
                  @click="activateProfileMutation.mutate(activeProfileDetail)"
                >
                  <Check class="size-3.5" />
                  {{
                    activateProfileMutation.isPending.value
                      ? t('sourcing.strategy.activating')
                      : t('sourcing.strategy.activateBtn')
                  }}
                </UiButton>
              </div>

              <!-- 画像属性网格 -->
              <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div class="space-y-1.5">
                  <p class="text-xs font-semibold text-ink-secondary">
                    {{ t('sourcing.strategy.targetMarketsTitle') }}
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    <span
                      v-for="mkt in activeProfileDetail.targetMarkets"
                      :key="mkt"
                      class="gs-triad-amber"
                    >
                      {{ marketLabel(mkt, locale) }}
                    </span>
                    <span
                      v-if="activeProfileDetail.targetMarkets.length === 0"
                      class="text-xs text-ink-muted"
                    >
                      {{ t('sourcing.strategy.emptyTagPlaceholder') }}
                    </span>
                  </div>
                </div>

                <div class="space-y-1.5">
                  <p class="text-xs font-semibold text-ink-secondary">
                    {{ t('sourcing.strategy.exclusionsTitle') }}
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    <span
                      v-for="ex in activeProfileDetail.exclusions"
                      :key="ex"
                      class="gs-badge gs-badge-cinnabar"
                    >
                      {{ ex }}
                    </span>
                    <span
                      v-if="activeProfileDetail.exclusions.length === 0"
                      class="text-xs text-ink-muted"
                    >
                      {{ t('sourcing.strategy.emptyTagPlaceholder') }}
                    </span>
                  </div>
                </div>

                <div class="space-y-1.5">
                  <p class="text-xs font-semibold text-ink-secondary">
                    {{ t('sourcing.strategy.painPointsTitle') }}
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    <span
                      v-for="item in activeProfileDetail.painPoints"
                      :key="item"
                      class="gs-triad-slate"
                    >
                      {{ item }}
                    </span>
                    <span
                      v-if="activeProfileDetail.painPoints.length === 0"
                      class="text-xs text-ink-muted"
                    >
                      {{ t('sourcing.strategy.emptyTagPlaceholder') }}
                    </span>
                  </div>
                </div>

                <div class="space-y-1.5">
                  <p class="text-xs font-semibold text-ink-secondary">
                    {{ t('sourcing.strategy.triggersTitle') }}
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    <span
                      v-for="item in activeProfileDetail.triggerSignals"
                      :key="item"
                      class="gs-triad-mint"
                    >
                      {{ item }}
                    </span>
                    <span
                      v-if="activeProfileDetail.triggerSignals.length === 0"
                      class="text-xs text-ink-muted"
                    >
                      {{ t('sourcing.strategy.emptyTagPlaceholder') }}
                    </span>
                  </div>
                </div>
              </div>
            </article>

            <!-- 画像匹配规则列表（删除仅 Admin 可见，Member 彻底隐藏、零 403） -->
            <article class="space-y-4 border-t border-border-subtle pt-5" data-gs="sourcing-rules-card">
              <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-4">
                <div class="space-y-0.5">
                  <div class="flex items-center gap-2">
                    <GainosOpticalIcon name="rules" :size="18" />
                    <h3 class="text-sm font-semibold text-ink-primary">
                      {{ t('sourcing.strategy.rulesTitle') }}
                    </h3>
                  </div>
                  <p class="text-xs text-ink-muted">
                    {{ t('sourcing.strategy.rulesSubtitle') }}
                  </p>
                </div>
                <UiButton
                  variant="outline"
                  size="xs"
                  data-gs="sourcing-add-rule-btn"
                  @click="openCreateRuleDialog"
                >
                  <Plus class="size-3.5" />
                  {{ t('sourcing.strategy.addRuleBtn') }}
                </UiButton>
              </div>

              <div
                v-if="activeProfileDetail.rules.length === 0"
                class="rounded-sm border border-border-subtle bg-shell/60 px-4 py-4 space-y-1"
                data-gs="sourcing-rules-empty"
              >
                <p class="text-xs font-medium text-ink-primary">
                  {{ t('sourcing.strategy.ruleEmptyTitle') }}
                </p>
                <p class="text-xs text-ink-muted">
                  {{ t('sourcing.strategy.ruleEmptyDesc') }}
                </p>
              </div>

              <div v-else class="gs-clean-list">
                <div
                  v-for="rule in activeProfileDetail.rules"
                  :key="rule.id"
                  class="gs-clean-list-row"
                  :data-gs="`sourcing-rule-row-${rule.id}`"
                >
                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-2 text-xs">
                      <UiBadge
                        :tone="rule.kind === 'exclude' ? 'danger' : rule.kind === 'boost' ? 'success' : 'info'"
                      >
                        {{ ruleKindOptions.find(option => option.value === rule.kind)?.label || t('sourcing.strategy.otherRule') }}
                      </UiBadge>
                      <span class="font-medium text-ink-primary">
                        {{ ruleFieldLabel(rule.field) }}
                        {{ ruleOperatorOptions.find(option => option.value === rule.operator)?.label || t('sourcing.strategy.otherRule') }}
                        {{ formatRuleValue(rule.value) }}
                      </span>
                      <span class="gs-triad-slate gs-tabular">
                        {{ t('sourcing.strategy.ruleWeightLabel') }} {{ rule.weight }}
                      </span>
                    </div>
                    <p v-if="rule.rationale" class="text-xs text-ink-muted">
                      {{ rule.rationale }}
                    </p>
                  </div>

                  <div class="flex shrink-0 items-center gap-1">
                    <UiButton
                      variant="ghost"
                      size="xs"
                      data-gs="sourcing-edit-rule-btn"
                      @click="openEditRuleDialog(rule)"
                    >
                      <Edit3 class="size-3.5" />
                      {{ t('sourcing.strategy.editRuleBtn') }}
                    </UiButton>

                    <!-- 权限裁剪铁律：删除规则仅 Admin 可见，Member 彻底隐藏，零 403 -->
                    <UiButton
                      v-if="isAdmin"
                      variant="ghost"
                      size="xs"
                      class="text-cinnabar-ink hover:bg-cinnabar-bg hover:text-cinnabar-ink"
                      data-gs="sourcing-delete-rule-btn"
                      @click="requestDeleteRule(rule)"
                    >
                      <Trash2 class="size-3.5" />
                      {{ t('sourcing.strategy.deleteRuleBtn') }}
                    </UiButton>
                  </div>
                </div>
              </div>
            </article>
          </div>

          <!-- 右 4 栏：推荐目标市场侧轨 -->
          <aside class="space-y-4 lg:col-span-4">
            <article class="space-y-4 lg:border-l lg:border-border-subtle lg:pl-6" data-gs="sourcing-market-recommendations">
              <div class="space-y-1 border-b border-border-subtle pb-3">
                <div class="flex items-center gap-2">
                  <Compass class="size-4 text-brand-vivid" aria-hidden="true" />
                  <h3 class="text-sm font-semibold text-ink-primary">
                    {{ t('sourcing.strategy.marketsTitle') }}
                  </h3>
                </div>
                <p class="text-xs text-ink-muted">
                  {{ t('sourcing.strategy.marketsSubtitle') }}
                </p>
              </div>

              <p v-if="marketRecsQuery.isPending.value" class="text-xs text-ink-muted">
                {{ t('sourcing.strategy.marketsLoading') }}
              </p>

              <p v-else-if="marketRecsQuery.isError.value" class="text-xs text-brass-ink">
                {{ t('sourcing.strategy.marketsError') }}
              </p>

              <div v-else-if="recommendedMarkets.length > 0" class="space-y-2.5">
                <div
                  v-for="mkt in recommendedMarkets"
                  :key="mkt.code"
                  class="rounded-sm border border-border-subtle bg-shell/65 px-3.5 py-2.5 space-y-1"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-semibold text-ink-primary">
                      {{ /^[A-Za-z]{2}$/.test(mkt.code) ? marketLabel(mkt.code, locale) : mkt.name }}
                    </span>
                    <span v-if="mkt.score !== null" class="gs-triad-amber gs-tabular">
                      {{ t('sourcing.strategy.marketsScoreLabel', { score: mkt.score }) }}
                    </span>
                  </div>
                  <p v-if="mkt.rationale" class="text-xs leading-relaxed text-ink-secondary">
                    {{ mkt.rationale }}
                  </p>
                </div>
              </div>

              <div v-else class="rounded-sm border border-border-subtle bg-shell/60 px-3.5 py-3 space-y-1">
                <p class="text-xs font-medium text-ink-primary">
                  {{ t('sourcing.strategy.marketsEmptyTitle') }}
                </p>
                <p class="text-xs leading-relaxed text-ink-muted">
                  {{ t('sourcing.strategy.marketsEmptyDesc') }}
                </p>
              </div>
            </article>
          </aside>
        </div>
      </section>
    </template>

    <!-- ====================================================================== -->
    <!-- 4. 子抽屉与受控弹窗（全部基于 UiDrawer / UiDialog，零自绘 fixed）         -->
    <!-- ====================================================================== -->

    <!-- 线索实证详情抽屉 -->
    <LeadDetailDrawer
      v-model:open="drawerOpen"
      :lead="activeDrawerLead"
      @updated="handleRefreshAll"
    />

    <!-- 受控寻源 4 字段 + seenScopeDigest 确认弹窗 -->
    <SourcingRunConfirmDialog
      v-model:open="runDialogOpen"
      :task="runDialogTask"
      :icp-id="selectedIcpId || null"
      @started="handleRefreshAll"
    />

    <!-- 新建寻源任务弹窗 -->
    <UiDialog
      v-model:open="createTaskDialogOpen"
      :title="t('sourcing.tasks.createDialogTitle')"
      :description="t('sourcing.tasks.createDialogDesc')"
      data-gs="sourcing-create-task-dialog"
    >
      <div class="space-y-4">
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary" for="sourcing-task-name">
            {{ t('sourcing.tasks.nameLabel') }}
          </label>
          <UiInput
            id="sourcing-task-name"
            v-model="newTaskName"
            :placeholder="t('sourcing.tasks.namePlaceholder')"
            :invalid="newTaskError"
            data-gs="sourcing-task-name-input"
          />
          <p v-if="newTaskError" class="text-xs text-cinnabar-ink">
            {{ t('sourcing.tasks.nameRequired') }}
          </p>
        </div>

        <div v-if="selectedProfileSummary" class="rounded-sm border border-border-subtle bg-shell px-3.5 py-2.5 text-xs">
          <span class="text-ink-muted">{{ t('sourcing.tasks.boundProfileLabel') }}：</span>
          <strong class="font-medium text-ink-primary">{{ selectedProfileSummary.name }}</strong>
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" @click="createTaskDialogOpen = false">
          {{ t('sourcing.tasks.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="createTaskMutation.isPending.value"
          data-gs="sourcing-create-task-submit"
          @click="submitCreateTask"
        >
          {{ t('sourcing.tasks.createSubmitBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 取消运行二次确认弹窗 -->
    <UiDialog
      v-model:open="cancelRunDialogOpen"
      :title="t('sourcing.tasks.runCancelConfirmTitle')"
      :description="t('sourcing.tasks.runCancelConfirmDesc')"
      data-gs="sourcing-cancel-run-dialog"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="cancelRunDialogOpen = false">
          {{ t('sourcing.tasks.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="cancelRunMutation.isPending.value"
          data-gs="sourcing-cancel-run-confirm"
          @click="pendingCancelRunId && cancelRunMutation.mutate(pendingCancelRunId)"
        >
          {{ t('sourcing.tasks.runCancelConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 增发更多估算与确认弹窗 -->
    <UiDialog
      v-model:open="moreDialogOpen"
      :title="t('sourcing.tasks.moreDialogTitle')"
      :description="t('sourcing.tasks.moreDialogDesc')"
      data-gs="sourcing-more-dialog"
    >
      <div class="space-y-4">
        <div class="space-y-2">
          <span class="block text-xs font-medium text-ink-secondary">
            {{ t('sourcing.tasks.moreTargetLabel') }}
          </span>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="tier in DISCOVERY_DELIVERY_TARGETS"
              :key="String(tier)"
              type="button"
              class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium transition-colors duration-150"
              :class="
                moreTarget === tier
                  ? 'border-brand-border bg-brand-tint text-brand-ink'
                  : 'border-border-default bg-surface text-ink-secondary hover:border-border-strong'
              "
              @click="handleSelectMoreTarget(tier)"
            >
              {{ formatDeliveryTarget(tier) }}
            </button>
          </div>
        </div>

        <p v-if="moreEstimateLoading" class="text-xs text-ink-muted">
          {{ t('sourcing.tasks.moreEstimating') }}
        </p>
        <div v-else-if="moreEstimateError" class="gs-panel-cinnabar px-3.5 py-2.5 text-xs">
          {{ moreEstimateError }}
        </div>
        <div
          v-else-if="moreEstimate"
          class="space-y-2.5 rounded-sm border border-border-subtle bg-shell p-3.5 text-xs"
        >
          <div class="flex items-center justify-between">
            <span class="text-ink-muted">{{ t('sourcing.tasks.moreEstimateCost') }}</span>
            <strong class="gs-tabular text-ink-primary">
              {{
                typeof moreEstimate.estimatedCostCents === 'number'
                  ? `$${(moreEstimate.estimatedCostCents / 100).toFixed(2)}`
                  : t('sourcing.tasks.moreEstimateUnavailable')
              }}
            </strong>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-ink-muted">{{ t('sourcing.tasks.moreEstimateDuration') }}</span>
            <strong class="gs-tabular text-ink-primary">
              {{
                moreEstimate.estimatedDurationSeconds
                  ? t('sourcing.tasks.moreEstimateDurationRange', {
                      lower: moreEstimate.estimatedDurationSeconds.lower,
                      upper: moreEstimate.estimatedDurationSeconds.upper,
                    })
                  : t('sourcing.tasks.moreEstimateUnavailable')
              }}
            </strong>
          </div>
          <div v-if="moreEstimate.assumptions.length > 0" class="space-y-1 border-t border-border-subtle pt-2">
            <p class="font-medium text-ink-secondary">{{ t('sourcing.tasks.moreEstimateAssumptions') }}</p>
            <ul class="list-disc pl-4 text-ink-muted">
              <li v-for="(note, idx) in moreEstimate.assumptions" :key="idx">{{ note }}</li>
            </ul>
          </div>
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" @click="moreDialogOpen = false">
          {{ t('sourcing.tasks.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="!moreEstimate || moreEstimateLoading"
          :loading="requestMoreMutation.isPending.value"
          data-gs="sourcing-more-submit"
          @click="requestMoreMutation.mutate()"
        >
          {{ t('sourcing.tasks.moreSubmitBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建买家画像弹窗（240s 长耗时 + 顶栏后台任务胶囊） -->
    <UiDialog
      v-model:open="createProfileDialogOpen"
      :title="t('sourcing.strategy.createProfileTitle')"
      :description="t('sourcing.strategy.createProfileDesc')"
      data-gs="sourcing-create-profile-dialog"
    >
      <div class="space-y-4">
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary" for="sourcing-profile-name">
            {{ t('sourcing.strategy.createProfileNameLabel') }}
          </label>
          <UiInput
            id="sourcing-profile-name"
            v-model="newProfileName"
            :placeholder="t('sourcing.strategy.createProfileNamePlaceholder')"
          />
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary" for="sourcing-profile-markets">
            {{ t('sourcing.strategy.createProfileMarketsLabel') }}
          </label>
          <UiInput
            id="sourcing-profile-markets"
            v-model="newProfileMarkets"
            :placeholder="t('sourcing.strategy.createProfileMarketsPlaceholder')"
          />
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary" for="sourcing-profile-products">
            {{ t('sourcing.strategy.createProfileProductsLabel') }}
          </label>
          <UiInput
            id="sourcing-profile-products"
            v-model="newProfileProducts"
            :placeholder="t('sourcing.strategy.createProfileProductsPlaceholder')"
          />
        </div>

        <div class="space-y-1.5">
          <span class="block text-xs font-medium text-ink-secondary">
            {{ t('sourcing.strategy.createProfileScenarioLabel') }}
          </span>
          <UiSelect
            v-model="newProfileScenario"
            :options="scenarioOptions"
            class="h-9 w-full"
          />
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" @click="createProfileDialogOpen = false">
          {{ t('sourcing.strategy.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="creatingProfile"
          data-gs="sourcing-create-profile-submit"
          @click="handleSubmitCreateProfile"
        >
          <Sparkles class="size-3.5" />
          {{ t('sourcing.strategy.createProfileSubmitBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新增 / 编辑画像规则弹窗 -->
    <UiDialog
      v-model:open="ruleDialogOpen"
      :title="
        editingRuleId
          ? t('sourcing.strategy.ruleDialogEditTitle')
          : t('sourcing.strategy.ruleDialogCreateTitle')
      "
      :description="t('sourcing.strategy.ruleDialogDesc')"
      data-gs="sourcing-rule-dialog"
    >
      <div class="space-y-3.5">
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <span class="block text-xs font-medium text-ink-secondary">
              {{ t('sourcing.strategy.ruleKindLabel') }}
            </span>
            <UiSelect v-model="ruleKind" :options="ruleKindOptions" class="h-9 w-full" />
          </div>
          <div class="space-y-1">
            <span class="block text-xs font-medium text-ink-secondary">
              {{ t('sourcing.strategy.ruleOperatorLabel') }}
            </span>
            <UiSelect v-model="ruleOperator" :options="ruleOperatorOptions" class="h-9 w-full" />
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary" for="rule-field-input">
              {{ t('sourcing.strategy.ruleFieldLabel') }}
            </label>
            <UiInput id="rule-field-input" v-model="ruleField" class="h-9 text-xs" />
          </div>
          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary" for="rule-weight-input">
              {{ t('sourcing.strategy.ruleWeightLabel') }}
            </label>
            <UiInput id="rule-weight-input" v-model="ruleWeight" type="number" class="h-9 text-xs" />
          </div>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-ink-secondary" for="rule-value-input">
            {{ t('sourcing.strategy.ruleValueLabel') }}
          </label>
          <UiInput id="rule-value-input" v-model="ruleValue" class="h-9 text-xs" />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-ink-secondary" for="rule-rationale-input">
            {{ t('sourcing.strategy.ruleRationaleLabel') }}
          </label>
          <UiInput id="rule-rationale-input" v-model="ruleRationale" class="h-9 text-xs" />
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" @click="ruleDialogOpen = false">
          {{ t('sourcing.strategy.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="!ruleField.trim() || !ruleValue.trim()"
          :loading="saveRuleMutation.isPending.value"
          data-gs="sourcing-rule-save-btn"
          @click="saveRuleMutation.mutate()"
        >
          {{ t('sourcing.strategy.ruleSaveBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- Admin 专属删除规则二次确认弹窗 -->
    <UiDialog
      v-if="isAdmin"
      v-model:open="deleteRuleDialogOpen"
      :title="t('sourcing.strategy.ruleDeleteTitle')"
      :description="t('sourcing.strategy.ruleDeleteDesc')"
      data-gs="sourcing-delete-rule-dialog"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="deleteRuleDialogOpen = false">
          {{ t('sourcing.strategy.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="deleteRuleMutation.isPending.value"
          data-gs="sourcing-delete-rule-confirm"
          @click="pendingDeleteRule && deleteRuleMutation.mutate(pendingDeleteRule.id)"
        >
          {{ t('sourcing.strategy.ruleDeleteConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>

<style scoped>
.lead-list th,
.lead-list td { padding-inline: 0.625rem; }

@container (width < 48rem) {
  .lead-list :is(table, tbody) { display: block; }
  .lead-list thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .lead-list tbody tr {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem 0.75rem;
    padding: 1rem 0.5rem;
  }
  .lead-list td { padding: 0; min-width: 0; }
  .lead-list td:first-child { width: 100%; }
  .lead-list td:nth-child(4) { order: 1; }
  .lead-list td:last-child { order: 2; margin-left: auto; }
}
</style>
