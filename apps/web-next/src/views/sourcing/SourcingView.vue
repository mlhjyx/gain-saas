<script setup lang="ts">
import { formatDateTime as displayTime } from '@/utils/format';
import { canContinue, continuationTargets, matchesEstimate } from './continuation';
import { marketLabel, runInProgress, runPhaseKey, runReference, stoppedStateKey } from './presentation';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMediaQuery } from '@vueuse/core';
import { acceptBody } from '@/domains/customers/lead-eligibility';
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
  Pause,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  TrendingUp,
} from '@lucide/vue';
import { computed, defineAsyncComponent, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { formatCountryLabel } from '@/utils/country';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import type { LeadListItem } from '@/api/domains/customers';
import {
  canAcceptLead,
  type DispatchResult,
  sourcingApi,
  type BuyerProfile,
  type BuyerProfileRule,
  type CreateBuyerProfileInput,
  type DiscoveryDeliveryTarget,
  type StoredDiscoveryDeliveryTarget,
  type DiscoveryRunEstimate,
  type SourcingTask,
  type TaskRunItem,
} from '@/api/domains/sourcing';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { IridescentBadge, VisualPrismArt } from '@/components/visual';
import { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import SourcingHeader from './SourcingHeader.vue';
import SourcingLeadTable from './SourcingLeadTable.vue';
import SourcingLiveStrip from './SourcingLiveStrip.vue';
import { GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  type SelectOption,
} from '@/components/ui';
import { ROUTES, routeBuilders } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';
import { useSessionStore } from '@/stores/session';
import JudgmentReviews from './JudgmentReviews.vue';
import RunResults from './RunResults.vue';
import SourcingStart from './SourcingStart.vue';
import { restriction } from './lead-visibility';
import { maxProducts, recentSearches, type SearchRecord } from './scope';
import { useSourcingProducts } from './use-sourcing-products';
import LeadDetailDrawer from './LeadDetailDrawer.vue';
import { canSaveRule, isRuleKind, isRuleOperator, ruleKindLabels, ruleOperatorLabels } from './qualification-rules';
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
const BuyerProfileTools = defineAsyncComponent(() => import('./BuyerProfileTools.vue'));
const MarketCandidates = defineAsyncComponent(() => import('./MarketCandidates.vue'));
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
  () => [route.path, props.initialTab, route.query.view, route.query.runId, route.query.taskId] as const,
  ([path, init, view, run, task]) => {
    if (!path.startsWith(ROUTES.SOURCING)) return;
    activeTab.value = view === 'reviews' ? 'leads' : run || task ? 'tasks' : resolveTabFromPath(path) ?? init ?? 'leads';
  },
  { immediate: true },
);

// Keep direct links, review queues and the three existing work areas addressable.
const startPage = computed(() => route.path === ROUTES.SOURCING && !route.query.view &&
  !route.query.runId && !route.query.taskId && !route.query.queue);
function newSearch() {
  void router.push({ path: ROUTES.SOURCING, query: { icpId: selectedIcpId.value || undefined } });
}

function handleTabModelUpdate(nextVal: string) {
  if (nextVal === 'start') return newSearch();
  const nextTab: SourcingTabKey =
    nextVal === 'tasks' || nextVal === 'strategy' ? nextVal : 'leads';
  activeTab.value = nextTab;
  const targetRoute =
    nextTab === 'tasks'
      ? ROUTES.SOURCING_TASKS
      : nextTab === 'strategy'
        ? ROUTES.SOURCING_STRATEGY
        : ROUTES.SOURCING_LEADS;
  if (route.path !== targetRoute || route.query.view || route.query.taskId || route.query.runId) {
    const target = { path: targetRoute, query: { icpId: selectedIcpId.value || undefined } };
    if (startPage.value) void router.push(target);
    else void router.replace(target);
  }
}

// ── 2. 买家画像列表与当前选中画像（严禁 companyId === null 时发请求） ──

const profilesQuery = useQuery({
  queryKey: computed(() => [...queryKeys.sourcing.icps(), companyId.value ?? 'none'] as const),
  queryFn: ({ signal }) => sourcingApi.listBuyerProfiles(companyId.value!, signal),
  enabled: computed(() => sessionStore.isAuthenticated && Boolean(companyId.value)),
  staleTime: 30_000,
});

const profiles = computed<BuyerProfile[]>(() => profilesQuery.data.value ?? []);
const selectedIcpId = ref<string>('');

const requestedRun = computed(() => activeTab.value === 'tasks' && typeof route.query.runId === 'string'
  && /^[a-zA-Z0-9_-]{1,128}$/.test(route.query.runId) ? route.query.runId : '');
const lookupRun = useQuery({
  queryKey: computed(() => queryKeys.sourcing.discoveryRun(requestedRun.value)),
  queryFn: ({ signal, queryKey }) => sourcingApi.getDiscoveryRun(queryKey[2], signal),
  enabled: computed(() => Boolean(companyId.value && requestedRun.value && !route.query.icpId)),
  retry: false,
});
// A saved run can outlive the first page of tasks. Use only the task reference
// returned by that run, never an unrelated taskId from a combined link.
const requestedTask = computed(() => {
  if (activeTab.value !== 'tasks') return '';
  if (requestedRun.value) {
    const run = lookupRun.data.value;
    return !lookupRun.isError.value && run?.id === requestedRun.value && run.icpId === selectedIcpId.value
      ? run.taskRef?.taskId ?? '' : '';
  }
  return typeof route.query.taskId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(route.query.taskId)
    ? route.query.taskId : '';
});
const lookupTask = useQuery({
  queryKey: computed(() => queryKeys.sourcing.taskDetail(requestedTask.value)),
  queryFn: async ({ signal, queryKey }) => {
    const task = await sourcingApi.getTask(queryKey[2], undefined, signal);
    if (task?.id !== queryKey[2] || !Array.isArray(task.runs)) throw new Error('Unrelated task');
    return task;
  },
  enabled: computed(() => Boolean(companyId.value && requestedTask.value)),
  refetchInterval: query => !query.state.error && query.state.data?.runs.some(run => runInProgress(run.status)) ? 15_000 : false,
  retry: false,
});
const requestedProfile = computed(() => {
  if (!requestedRun.value && requestedTask.value && lookupTask.data.value?.icpId) return lookupTask.data.value.icpId;
  if (typeof route.query.icpId === 'string' && route.query.icpId) return route.query.icpId;
  const detail = lookupRun.data.value;
  return requestedRun.value && detail?.id === requestedRun.value ? detail.icpId : '';
});
function selectProfile(id: string) {
  selectedIcpId.value = id;
  void router.replace({ query: { icpId: id, queue: route.query.queue } });
}

watch(
  [profiles, requestedProfile],
  ([list, requested]) => {
    if (list.length === 0) {
      selectedIcpId.value = '';
      return;
    }
    if (requested && list.some(p => p.id === requested)) {
      selectedIcpId.value = requested;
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
const queues: LeadQueueFilter[] = ['recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold'];
const selectedQueue = computed<LeadQueueFilter>({
  get: () => queues.find(queue => queue === route.query.queue) ?? 'all',
  set: queue => { void router.replace({
    path: ROUTES.SOURCING_LEADS,
    query: { icpId: selectedIcpId.value, queue: queue === 'all' ? undefined : queue },
  }); },
});
// Return from a customer in this session only. Keep search terms and opaque cursors out of the URL.
const leadReturn = sessionStore.sessionResource('sourcing-lead-return', () =>
  new Map<string, { search: string; cursor?: string; history: Array<string | undefined> }>());
const savedLeads = activeTab.value === 'leads' ? leadReturn.get(route.fullPath) : undefined;
leadReturn.clear();
const leadSearch = ref(savedLeads?.search ?? '');
const currentCursor = ref<string | undefined>(savedLeads?.cursor);
const cursorHistory = ref<Array<string | undefined>>(savedLeads?.history ?? []);
const PAGE_LIMIT = 20;

// 切换画像或队列时重置游标分页
watch([selectedIcpId, selectedQueue], ([icp], [previous]) => {
  if (!previous && icp && savedLeads && icp === route.query.icpId) return;
  currentCursor.value = undefined;
  cursorHistory.value = [];
});

const leadQueuesQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.leadQueues(selectedIcpId.value || 'none')),
  queryFn: ({ signal }) => sourcingApi.getLeadQueues(selectedIcpId.value, signal),
  enabled: computed(() => Boolean(companyId.value && selectedIcpId.value) && !startPage.value && activeTab.value === 'leads'),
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
    () => Boolean(companyId.value && selectedIcpId.value) && !startPage.value && activeTab.value === 'leads',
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

const activity = ref('all');
const activityOptions = computed(() => ['all', 'untouched', 'sending', 'waiting', 'incoming', 'issue'].map(value =>
  ({ value, label: t('sourcing.suite.' + value) })));
const progress = useLeadWhatsAppProgress(() => activeTab.value === 'leads' && !startPage.value && companyId.value && !leadsQuery.isError.value
  ? rawLeads.value.filter(lead => !restriction(lead)).map(lead => ({ leadId: lead.id, status: lead.status?.toUpperCase() ?? '' })) : []);
const hasActivity = computed(() => rawLeads.value.some(lead => progress.isLeadAllowed(lead.id)));
watch([selectedQueue, selectedIcpId, currentCursor, activeTab, progress.isUnavailable], () => { activity.value = 'all'; });
function activityGroup(lead: LeadListItem) {
  if (!progress.isLeadAllowed(lead.id) || !CONFIRMED_STATUSES.includes(lead.status?.toUpperCase() ?? '')) return;
  const status = progress.getLatestProgress(lead.id)?.status;
  if (!status || status === 'created') return 'untouched';
  if (status === 'incoming' || status === 'replied') return 'incoming';
  if (status === 'failed' || status === 'unknown') return 'issue';
  return status === 'sending' || status === 'submitted' ? 'sending' : 'waiting';
}
const filteredLeads = computed<LeadListItem[]>(() => {
  const q = leadSearch.value.trim().toLowerCase();
  return rawLeads.value.filter((lead) => {
    if (activity.value !== 'all' && hasActivity.value && activityGroup(lead) !== activity.value) return false;
    if (!q) return true;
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
const desktop = useMediaQuery('(min-width: 64rem)');
const drawerOpen = ref(false);
const activeDrawerId = ref('');
const activeDrawerLead = computed(() => rawLeads.value.find(lead => lead.id === activeDrawerId.value));

watch([selectedQueue, currentCursor, leadSearch, activity, activeTab, startPage, selectedIcpId], () => {
  drawerOpen.value = false;
  activeDrawerId.value = '';
});

watch(activeDrawerLead, lead => {
  if (!lead) drawerOpen.value = false;
});
function openLeadDrawer(lead: LeadListItem) {
  activeDrawerId.value = lead.id;
  drawerOpen.value = true;
}

// 列表单行快捷采纳（严格走 canAcceptLead 守卫，且已采纳线索不再渲染采纳按钮）
function isLeadAcceptable(lead: LeadListItem): boolean {
  return !leadsQuery.isFetching.value && !leadsQuery.isError.value && !restriction(lead) &&
    lead.fitVerdict === 'match' && canAcceptLead(lead);
}

function openCustomer(lead: LeadListItem) {
  const id = lead.canonicalCompanyId || lead.canonical_company_id || lead.company?.canonicalCompanyId || lead.company?.canonical_company_id;
  const path = isAdmin.value && id ? routeBuilders.customerCompany(id, lead.id) : routeBuilders.customerLead(lead.id);
  const target = router.resolve(path);
  if (activeTab.value === 'leads') {
    leadReturn.set(route.fullPath, { search: leadSearch.value, cursor: currentCursor.value, history: [...cursorHistory.value] });
  }
  void router.push({ path: target.path, query: { ...target.query, returnTo: route.fullPath } });
}

function afterAcceptance(lead: LeadListItem, navigate = true) {
  void progress.invalidateLeadProgress(lead.id);
  void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  void queryClient.invalidateQueries({ queryKey: queryKeys.customers.all });
  toast.success(t('sourcing.leads.acceptSuccess', { name: lead.company?.name?.trim() || t('sourcing.leads.unknownCompany') }));
  if (navigate) openCustomer(lead);
}
const acceptingLeadId = ref<string | null>(null);
const quickAcceptMutation = useMutation({
  mutationFn: async (lead: LeadListItem) => {
    if (!isLeadAcceptable(lead) || acceptingLeadId.value || !rawLeads.value.includes(lead)) {
      throw new ApiError({ status: 409, code: 'LEAD_CHANGED', message: t('sourcing.leads.reconfirm') });
    }
    const origin = route.fullPath;
    const generation = sessionStore.sessionGeneration;
    acceptingLeadId.value = lead.id;
    const receipt = await write(`lead:accept:${lead.id}`, acceptBody(lead), (body, idempotencyKey) =>
      sourcingApi.acceptLead(lead.id, body, { idempotencyKey, leadSnapshot: lead }));
    return { origin, generation, receipt };
  },
  onSuccess: ({ origin, generation, receipt }, lead) => {
    if (generation !== sessionStore.sessionGeneration) return;
    afterAcceptance({ ...lead, canonicalCompanyId: receipt.canonicalCompanyId || lead.canonicalCompanyId },
      route.fullPath === origin && !drawerOpen.value);
  },
  onError: (err) => {
    if (err instanceof ApiError && (err.status === 409 || /REVISION|MISMATCH/.test(err.engineCode ?? err.code))) {
      toast.error(t('sourcing.leads.reconfirm'));
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
      return;
    }
    if (isUnknownOutcomeError(err)) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.customers.all });
      toast.error(t('sourcing.results.acceptUnknown'));
      return;
    }
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.leads.acceptFailed'));
  },
  onSettled: () => {
    acceptingLeadId.value = null;
  },
});

// ── 4. Tab 2：寻源任务与运行（CRUD + 暂停恢复 + 受控执行 + 实时进度 + 取消 + 增发更多） ──

const taskScope = computed(() => startPage.value ? undefined : selectedIcpId.value || undefined);
const tasksQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.tasks(taskScope.value)),
  queryFn: ({ signal }) => sourcingApi.listTasks(taskScope.value, signal),
  enabled: computed(() => Boolean(companyId.value) && (startPage.value || !profilesQuery.isPending.value)),
  refetchInterval: query => !startPage.value && ['tasks', 'leads'].includes(activeTab.value) && !query.state.error &&
    query.state.data?.some(task => task.runs.some(run => runInProgress(run.status))) ? 15_000 : false,
  staleTime: 15_000,
});

const linkedTask = computed(() => {
  const task = lookupTask.data.value;
  if (!task || task.id !== requestedTask.value || task.icpId !== selectedIcpId.value || lookupTask.isError.value) return null;
  if (requestedRun.value && !task.runs.some(row => row.runId === requestedRun.value &&
      row.id === lookupRun.data.value?.taskRef?.taskRunId)) return null;
  return task;
});
const tasks = computed<SourcingTask[]>(() => {
  const list = tasksQuery.data.value ?? [];
  const task = linkedTask.value;
  return task ? [task, ...list.filter(row => row.id !== task.id)] : list;
});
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
    () => Boolean(companyId.value && selectedIcpId.value) && (activeTab.value === 'tasks' || startPage.value),
  ),
  staleTime: 20_000,
});

const resultRunId = computed(() => activeTab.value === 'tasks' && requestedProfile.value === selectedIcpId.value && selectedIcpId.value
  ? requestedRun.value : '');
const resultTask = computed(() => resultRunId.value
  ? tasks.value.find(task => task.runs.some(run => run.runId === resultRunId.value)) : undefined);
const resultSource = computed(() => resultTask.value?.runs.find(row => row.runId === resultRunId.value));
const recent = computed(() => recentSearches(profiles.value, tasks.value,
  runLinksQuery.isError.value ? [] : runLinksQuery.data.value));
const liveRun = computed(() => !tasksQuery.isError.value && recent.value.find(record =>
  record.icpId === selectedIcpId.value && runInProgress(record.status)));
const otherRecords = computed(() => recent.value.filter(record => record.runId !== resultRunId.value));
function openRecord(record: SearchRecord) {
  if (!profiles.value.some(profile => profile.id === record.icpId)) return;
  void router.push({ path: ROUTES.SOURCING_TASKS, query: { icpId: record.icpId, runId: record.runId } });
}
const showHistory = ref(false);
// Only remember a read position in this authenticated session. Reopening never dispatches a run.
const savedProgress = sessionStore.sessionResource('sourcing-progress', () => ref<Record<string, string>>({}));
function rememberProgress(id: string) {
  if (id === resultRunId.value && selectedIcpId.value) savedProgress.value[selectedIcpId.value] = id;
}
function showResult(runId: string, tab?: 'progress') {
  if (runId === resultRunId.value) {
    void router.replace({ query: { ...route.query, tab } });
    document.getElementById('sourcing-run-results')?.scrollIntoView({ block: 'start' });
    return;
  }
  void router.push({ path: ROUTES.SOURCING_TASKS, query: { icpId: selectedIcpId.value, runId, tab } });
}
function closeResult() {
  void router.replace({ path: ROUTES.SOURCING_TASKS, query: { icpId: selectedIcpId.value } });
}
function onStarted(result: DispatchResult) {
  if (result.runId && dispatchOutcome(result) === 'started' && route.path.startsWith(ROUTES.SOURCING)) {
    showResult(result.runId, runInProgress(result.status) ? 'progress' : undefined);
    if (!startPage.value && selectedIcpId.value) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.tasks(selectedIcpId.value) });
    }
  }
  else handleRefreshAll();
}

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
    if (startPage.value && created.icpId === selectedIcpId.value && created.status === 'active') {
      void openRunDialogForTask(created);
    }
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.createFailed'));
  },
});

function submitCreateTask() {
  const trimmed = newTaskName.value.trim();
  if (createTaskMutation.isPending.value) return;
  if (!trimmed) {
    newTaskError.value = true;
    return;
  }
  newTaskError.value = false;
  createTaskMutation.mutate(trimmed);
}

const renameTask = shallowRef<SourcingTask | null>(null);
const renameDraft = ref('');
function beginRename(task: SourcingTask) {
  renameDraft.value = task.name;
  renameTask.value = task;
}
watch([selectedIcpId, activeTab], () => { renameTask.value = null; });
const renameMutation = useMutation({
  mutationFn: async () => {
    const task = renameTask.value;
    const name = renameDraft.value.trim();
    const generation = sessionStore.sessionGeneration;
    if (!task || !name || name.length > 200 || task.name === name || task.status === 'archived' ||
        !tasks.value.some(row => row.id === task.id && row.name === task.name && row.status !== 'archived')) {
      throw new Error('Task changed');
    }
    const saved = await sourcingApi.updateTask(task.id, { name });
    if (saved?.id !== task.id || saved.name !== name) throw new Error('Unconfirmed task rename');
    return { task, generation };
  },
  onSuccess: ({ task, generation }) => {
    if (generation !== sessionStore.sessionGeneration) return;
    if (renameTask.value === task) renameTask.value = null;
    toast.success(t('sourcing.tasks.renamed'));
  },
  onError: err => toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.renameError')),
  onSettled: () => { handleRefreshAll(); },
});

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
const checkingRun = ref(false);
async function openRunDialogForTask(task: SourcingTask, preferredPlan?: string) {
  if (checkingRun.value || runDialogOpen.value) return;
  const request = ++openingRun;
  checkingRun.value = true;
  const generation = sessionStore.sessionGeneration;
  try {
    const icp = task.icpId || selectedIcpId.value;
    const local = [...pendingRuns.keys()].find(key => key.startsWith(task.id + ':'))?.split(':')[1];
    const planId = preferredPlan || local || task.runs.find(run => run.ownRun &&
      UNRESOLVED_DISPATCH_STATES.has(run.dispatchState ?? ''))?.planId ||
      (icp ? (await queryClient.fetchQuery({
        queryKey: queryKeys.sourcing.queryPlans(icp), staleTime: 15_000,
        queryFn: ({ signal }) => sourcingApi.listQueryPlans(icp, signal),
      }))[0]?.id : undefined);
    const detail = await sourcingApi.getTask(task.id, planId);
    if (request !== openingRun || generation !== sessionStore.sessionGeneration || icp !== selectedIcpId.value) return;
    if (detail.id !== task.id || detail.icpId !== task.icpId ||
        (detail.status !== 'active' && !detail.pendingIntent && !local)) {
      throw new Error('Task changed');
    }
    runDialogTask.value = { ...detail, selectedPlanId: planId };
    runDialogOpen.value = true;
  } catch (err) {
    if (request === openingRun && generation === sessionStore.sessionGeneration) {
      toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.runDialog.previewError'));
    }
  } finally {
    if (request === openingRun) checkingRun.value = false;
  }
}
watch([selectedIcpId, () => route.path, companyId], () => {
  openingRun++;
  checkingRun.value = false;
  runDialogOpen.value = false;
  createTaskDialogOpen.value = false;
  drawerOpen.value = false;
});
onBeforeUnmount(() => { openingRun++; });

async function handleStartSourcingCta() {
  if (!selectedIcpId.value || tasksQuery.isFetching.value || checkingRun.value) return;
  if (tasksQuery.isError.value) {
    toast.error(t('sourcing.results.tasksError'));
    void tasksQuery.refetch();
    return;
  }
  const icp = selectedIcpId.value;
  const active = (list: SourcingTask[]) => list.filter(task => task.icpId === icp && task.status === 'active');
  let available = active(tasks.value);
  // The workspace feed returns at most 50 tasks. An older profile may have an
  // active task on its own feed, including a previously interrupted request.
  if (startPage.value && !available.length && tasks.value.length >= 50) {
    const request = ++openingRun;
    checkingRun.value = true;
    try {
      const scoped = await queryClient.fetchQuery({
        queryKey: queryKeys.sourcing.tasks(icp), staleTime: 15_000,
        queryFn: ({ signal }) => sourcingApi.listTasks(icp, signal),
      });
      if (request !== openingRun || selectedIcpId.value !== icp) return;
      available = active(scoped);
    } catch {
      if (request === openingRun) toast.error(t('sourcing.results.tasksError'));
      return;
    } finally {
      if (request === openingRun) checkingRun.value = false;
    }
  }
  const activeTask = available.find(task => [...pendingRuns.keys()].some(slot => slot.startsWith(task.id + ':')) ||
    task.runs.some(run => run.ownRun && UNRESOLVED_DISPATCH_STATES.has(run.dispatchState ?? ''))) ?? available[0];
  if (activeTask) {
    void openRunDialogForTask(activeTask);
    return;
  }
  newTaskName.value = selectedProfileSummary.value?.name?.slice(0, 200) ?? '';
  newTaskError.value = false;
  createTaskDialogOpen.value = true;
}

watch(selectedIcpId, () => {
  expandedTaskIds.value = new Set();
  showHistory.value = false;
  drawerOpen.value = false;
});
watch(() => linkedTask.value ?? resultTask.value, task => {
  if (task) expandedTaskIds.value = new Set([...expandedTaskIds.value, task.id]);
}, { immediate: true });
// 取消运行二次确认弹窗（禁止 window.confirm）
const cancelRunDialogOpen = ref(false);
type StopContext = { task: SourcingTask; run: TaskRunItem; generation: number };
const pendingStop = shallowRef<StopContext | null>(null);

function canStop(run: TaskRunItem) {
  return run.ownRun === true && !!run.runId && ['RUNNING', 'QUICK', 'DEEP', 'FINALIZING'].includes(run.status.toUpperCase());
}
function requestCancelRun(task: SourcingTask, run: TaskRunItem) {
  if (!canStop(run) || cancelRunMutation.isPending.value) return;
  pendingStop.value = { task, run, generation: sessionStore.sessionGeneration };
  cancelRunDialogOpen.value = true;
}
watch([selectedIcpId, activeTab, companyId], () => {
  cancelRunDialogOpen.value = false;
  pendingStop.value = null;
});
onBeforeUnmount(() => { pendingStop.value = null; });

const cancelRunMutation = useMutation({
  retry: false,
  mutationFn: async (context: StopContext) => {
    const { task, run, generation } = context;
    const detail = await sourcingApi.getTask(task.id);
    const latest = detail.runs.find(row => row.id === run.id);
    if (generation !== sessionStore.sessionGeneration || context !== pendingStop.value || !cancelRunDialogOpen.value ||
        detail.id !== task.id || detail.icpId !== task.icpId || !latest || !canStop(latest) ||
        !run.runId || latest.runId !== run.runId) {
      throw new ApiError({ status: 409, code: 'RUN_CHANGED', message: t('sourcing.tasks.stopChanged') });
    }
    return sourcingApi.cancelDiscoveryRun(run.runId);
  },
  onSuccess: (_, context) => {
    if (context.generation !== sessionStore.sessionGeneration) return;
    toast.success(t('sourcing.tasks.runCancelSuccess'));
    cancelRunDialogOpen.value = false;
    pendingStop.value = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
  },
  onError: (err, context) => {
    if (context.generation !== sessionStore.sessionGeneration || context !== pendingStop.value) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    if (err instanceof ApiError && err.code === 'RUN_CHANGED') {
      cancelRunDialogOpen.value = false;
      toast.info(t('sourcing.tasks.stopChanged'));
      return;
    }
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.runCancelFailed'));
  },
});

// The server selects the default from the frozen source, including older rows
// whose task projection has no deliveryTarget. Never infer it from the next tier.
type Continuation = { task: SourcingTask; run: TaskRunItem; generation: number };
const moreDialogOpen = ref(false);
const moreContext = shallowRef<Continuation | null>(null);
const moreTarget = ref<DiscoveryDeliveryTarget>();
const sourceTarget = ref<StoredDiscoveryDeliveryTarget>();
const estimateReceipt = shallowRef<{ estimate: DiscoveryRunEstimate; actionId: string } | null>(null);
const moreEstimateLoading = ref(false);
const moreEstimateError = ref('');
const moreSubmitting = ref(false);
let moreRequest: AbortController | undefined;

function resetContinuation() {
  moreRequest?.abort();
  moreRequest = undefined;
  moreContext.value = null;
  moreTarget.value = undefined;
  sourceTarget.value = undefined;
  estimateReceipt.value = null;
  moreEstimateLoading.value = false;
  moreEstimateError.value = '';
  moreDialogOpen.value = false;
}
watch(moreDialogOpen, open => { if (!open) resetContinuation(); }, { flush: 'sync' });
watch([selectedIcpId, () => route.fullPath, () => sessionStore.sessionGeneration], resetContinuation, { flush: 'sync' });
onBeforeUnmount(resetContinuation);

function currentSource(ctx: Continuation) {
  return ctx.generation === sessionStore.sessionGeneration && moreContext.value === ctx &&
    ctx.task.icpId === selectedIcpId.value && activeTab.value === 'tasks' &&
    canContinue(tasks.value.find(item => item.id === ctx.task.id), ctx.run);
}
const moreTargets = computed(() => moreContext.value && sourceTarget.value
  ? continuationTargets(moreContext.value.run.status, sourceTarget.value) : []);
const moreEstimate = computed(() => {
  const ctx = moreContext.value;
  const value = estimateReceipt.value?.estimate;
  return ctx && currentSource(ctx) && moreDialogOpen.value && value && moreTarget.value !== undefined &&
    !moreEstimateLoading.value && !moreEstimateError.value && sourceTarget.value === value.sourceTarget &&
    matchesEstimate(ctx.run, value, moreTarget.value) ? value : null;
});

async function loadMoreEstimate(target?: DiscoveryDeliveryTarget) {
  const ctx = moreContext.value;
  if (!ctx || !currentSource(ctx) || moreSubmitting.value || !moreDialogOpen.value) return;
  moreRequest?.abort();
  const request = moreRequest = new AbortController();
  const current = () => !request.signal.aborted && moreRequest === request && moreContext.value === ctx;
  moreTarget.value = target;
  estimateReceipt.value = null;
  moreEstimateLoading.value = true;
  moreEstimateError.value = '';
  try {
    const estimate = await sourcingApi.estimateMoreDiscovery(ctx.task.id, ctx.run.id, target, request.signal);
    if (!current()) return;
    if (!currentSource(ctx) || !matchesEstimate(ctx.run, estimate, target) ||
        (sourceTarget.value !== undefined && sourceTarget.value !== estimate.sourceTarget)) {
      moreEstimateError.value = t('sourcing.tasks.moreChanged');
      return;
    }
    sourceTarget.value = estimate.sourceTarget;
    moreTarget.value = estimate.target;
    estimateReceipt.value = { estimate, actionId: createUuidV4() };
  } catch (err) {
    if (current()) moreEstimateError.value = (err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.moreEstimateFailed');
  } finally {
    if (current()) moreEstimateLoading.value = false;
  }
}

async function openMoreDialog(task: SourcingTask, run: TaskRunItem) {
  if (moreSubmitting.value || !run.planId || !canContinue(task, run)) return;
  resetContinuation();
  const ctx = moreContext.value = { task, run, generation: sessionStore.sessionGeneration };
  const request = moreRequest = new AbortController();
  try {
    const detail = await sourcingApi.getTask(task.id, run.planId, request.signal);
    if (request.signal.aborted) return;
    if (!currentSource(ctx)) {
      toast.error(t('sourcing.tasks.moreChanged'));
      resetContinuation();
      return;
    }
    if (detail.id !== task.id || detail.icpId !== task.icpId) throw new Error('Unrelated task');
    if (detail.pendingIntent || pendingRuns.has(task.id + ':' + run.planId)) {
      resetContinuation();
      await openRunDialogForTask(task, run.planId);
      return;
    }
    if (!canContinue(detail, run)) {
      toast.error(t('sourcing.tasks.moreChanged'));
      resetContinuation();
      handleRefreshAll();
      return;
    }
    moreDialogOpen.value = true;
    void loadMoreEstimate();
  } catch {
    if (!request.signal.aborted) {
      resetContinuation();
      toast.error(t('sourcing.tasks.moreEstimateFailed'));
    }
  }
}

// Snapshot the exact receipt shown at the click. Only the read requests above
// can be aborted. An uncertain write must retain both the original key and body.
async function submitMore() {
  const ctx = moreContext.value;
  const estimate = moreEstimate.value;
  const receipt = estimateReceipt.value;
  if (!ctx || !estimate || !receipt || moreSubmitting.value || !currentSource(ctx) ||
      estimate !== receipt.estimate || moreTarget.value !== estimate.target ||
      !matchesEstimate(ctx.run, estimate, moreTarget.value) || !ctx.run.planId || !ctx.run.runId) return;
  const { task, run } = ctx;
  const planId = ctx.run.planId;
  const slot = task.id + ':' + planId;
  if (pendingRuns.has(slot)) {
    resetContinuation();
    await openRunDialogForTask(task, planId);
    return;
  }
  const input = {
    actionId: receipt.actionId, resultVersion: estimate.resultVersion,
    deliveryTarget: estimate.target, resumeRunId: ctx.run.runId,
  };
  moreSubmitting.value = true;
  pendingRuns.set(slot, { key: input.actionId, more: { run: run.id, input } });
  try {
    const result = await sourcingApi.requestMoreDiscovery(task.id, run.id, input);
    if (ctx.generation !== sessionStore.sessionGeneration) return;
    const outcome = dispatchOutcome(result);
    if (outcome !== 'pending') pendingRuns.delete(slot);
    if (moreContext.value !== ctx) return;
    resetContinuation();
    if (outcome === 'pending') await openRunDialogForTask(task, planId);
    else if (outcome === 'failed') {
      toast.error(t('sourcing.runDialog.stopped', { state: t(stoppedStateKey(result.dispatchState ?? result.status)) }));
    } else {
      toast.success(t('sourcing.tasks.moreSuccess'));
      onStarted(result);
    }
  } catch (err) {
    const uncertain = isUnknownOutcomeError(err);
    if (!uncertain) pendingRuns.delete(slot);
    if (moreContext.value !== ctx) return;
    resetContinuation();
    if (uncertain) {
      toast.error(t('sourcing.runDialog.unknownStillPending'));
      await openRunDialogForTask(task, planId);
    } else toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.tasks.moreFailed'));
  } finally {
    moreSubmitting.value = false;
    if (ctx.generation === sessionStore.sessionGeneration) handleRefreshAll();
  }
}

// ── 5. Tab 3：买家画像与策略（画像详情 + 激活 + 规则 CRUD [删除仅 Admin] + 推荐市场 + 240s 新建画像胶囊） ──

const profileDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.icpDetail(selectedIcpId.value || 'none')),
  queryFn: ({ signal }) => sourcingApi.getBuyerProfile(selectedIcpId.value, signal),
  enabled: computed(
    () => Boolean(companyId.value && selectedIcpId.value) && (activeTab.value === 'strategy' ||
      (startPage.value && !selectedProfileSummary.value?.companyAttributes)),
  ),
  staleTime: 20_000,
});

const activeProfileDetail = computed<BuyerProfile | null>(
  () => profileDetailQuery.data.value?.id === selectedIcpId.value ? profileDetailQuery.data.value : null,
);

const rejudgeOpen = ref(false);
const rejudgeReceipts = sessionStore.sessionResource('rejudge-receipts', () =>
  ref<Record<string, { ref: string; count: number; cost: string }>>({}));
const rejudgeReceipt = computed(() => rejudgeReceipts.value[selectedIcpId.value]);
const canRejudge = computed(() => !profileDetailQuery.isFetching.value && profileDetailQuery.isSuccess.value &&
  profileDetailQuery.data.value?.id === selectedIcpId.value && profileDetailQuery.data.value.status.toUpperCase() === 'ACTIVE');
watch(selectedIcpId, () => { rejudgeOpen.value = false; });
const rejudgeMutation = useMutation({
  mutationFn: async () => {
    const id = selectedIcpId.value;
    if (!rejudgeOpen.value || !canRejudge.value) throw new Error('Inactive profile');
    const receipt = await write('rejudge:' + id, { id }, (body, key) => sourcingApi.rejudgeProfile(body.id, key));
    return receipt;
  },
  onSuccess: receipt => {
    const cost = /^\d+$/.test(receipt.estimatedCostMicros) ? Number(receipt.estimatedCostMicros) : NaN;
    rejudgeReceipts.value[receipt.icpId] = {
      ref: receipt.rejudgeId, count: receipt.candidateCount,
      cost: Number.isSafeInteger(cost) && cost >= 0 ? 'USD ' + (cost / 1_000_000).toFixed(4) : '—',
    };
    if (receipt.icpId === selectedIcpId.value) rejudgeOpen.value = false;
  },
  onError: err => {
    if (err instanceof ApiError && (err.engineCode || err.code) === 'NO_REJUDGE_CANDIDATES') {
      toast.info(t('sourcing.reviews.noCandidates'));
      rejudgeOpen.value = false;
    } else toast.error(isUnknownOutcomeError(err) ? t('sourcing.reviews.uncertain') :
      (err instanceof ApiError && err.userCopy?.title) || t('sourcing.reviews.rejudgeError'));
  },
});

const canActivateProfile = computed(() => {
  const profile = activeProfileDetail.value;
  return !!profile && !!companyId.value && profile.companyId === companyId.value &&
    ['draft', 'hypothesis', 'validating'].includes(profile.status.toLowerCase());
});
const activateProfileMutation = useMutation({
  mutationFn: (profile: BuyerProfile) => {
    if (!canActivateProfile.value || profile.id !== selectedIcpId.value ||
        activeProfileDetail.value?.version !== profile.version) {
      throw new Error('Selected search criteria changed');
    }
    // Omitting this option supersedes other active searches for the company.
    return sourcingApi.activateBuyerProfile(profile.id, {
      expectedVersion: profile.version,
      keepExistingActive: true,
    });
  },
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
  enabled: computed(() => Boolean(companyId.value) && (startPage.value || activeTab.value === 'strategy')),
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
const ruleKind = ref('MUST_HAVE');
const ruleField = ref('industry');
const ruleOperator = ref('contains');
const ruleValue = ref('');
const ruleWeight = ref('10');
const ruleRationale = ref('');

const ruleKindOptions = computed<SelectOption[]>(() =>
  Object.entries(ruleKindLabels).map(([value, label]) => ({ value, label: t('sourcing.strategy.' + label) })),
);

const ruleOperatorOptions = computed<SelectOption[]>(() =>
  Object.entries(ruleOperatorLabels).map(([value, label]) => ({ value, label: t('sourcing.strategy.' + label) })),
);

const ruleCanSave = computed(() => canSaveRule(
  ruleKind.value, ruleOperator.value, ruleField.value, ruleValue.value, Number(ruleWeight.value),
));

function ruleFieldLabel(field: string) {
  const code = field.toLowerCase();
  return ['industry', 'country', 'market', 'product', 'keyword'].includes(code)
    ? t('sourcing.strategy.' + code)
    : field;
}

function openCreateRuleDialog() {
  editingRuleId.value = null;
  ruleKind.value = 'MUST_HAVE';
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
    const kind = ruleKind.value;
    const operator = ruleOperator.value;
    if (!ruleCanSave.value || !isRuleKind(kind) || !isRuleOperator(operator)) {
      throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'Invalid qualification rule' });
    }
    const payload = {
      kind,
      field: ruleField.value.trim(),
      operator,
      value: ruleValue.value.trim(),
      weight: Number(ruleWeight.value),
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
const selectedProducts = ref<Array<{ id: string; name: string }>>([]);
const { offerings, products, manualAllowed, checking, inScope, confirmProducts } =
  useSourcingProducts(() => companyId.value, () => createProfileDialogOpen.value);
const profileProducts = computed(() => {
  const ids = selectedProducts.value.map(item => item.id);
  const names = ids.length ? selectedProducts.value.map(item => item.name)
    : newProfileProducts.value.split(/[,，]+/).map(value => value.trim()).filter(Boolean);
  return { ids, names };
});
const validProducts = computed(() => inScope(profileProducts.value.ids, profileProducts.value.names));
function selectProduct(item: { id: string; name: string }) {
  if (checking.value) return;
  const index = selectedProducts.value.findIndex(product => product.id === item.id);
  if (index >= 0) selectedProducts.value.splice(index, 1);
  else selectedProducts.value.push({ id: item.id, name: item.name });
}
function clearProducts() {
  selectedProducts.value = [];
  newProfileProducts.value = '';
}
watch(companyId, () => {
  createProfileDialogOpen.value = false;
  clearProducts();
});
const newProfileScenario = ref<'distribution' | 'equipment_integration' | 'factory_direct'>('distribution');
const creatingProfile = ref(false);

function useCandidateMarket(code: string) {
  if (creatingProfile.value || !/^[A-Z]{2}$/.test(code)) return;
  const markets = newProfileMarkets.value.split(/[,，\s]+/).filter(Boolean).map(value => value.toUpperCase());
  newProfileMarkets.value = [...new Set([...markets, code])].join(', ');
  createProfileDialogOpen.value = true;
}

const scenarioOptions = computed<SelectOption[]>(() => [
  { value: 'distribution', label: t('sourcing.strategy.scenarioDistribution') },
  { value: 'equipment_integration', label: t('sourcing.strategy.scenarioEquipmentIntegration') },
  { value: 'factory_direct', label: t('sourcing.strategy.scenarioFactoryDirect') },
]);

async function handleSubmitCreateProfile() {
  if (!createProfileDialogOpen.value || creatingProfile.value || !validProducts.value) return;
  const picked = profileProducts.value;
  if (!await confirmProducts(picked.ids, picked.names) || !createProfileDialogOpen.value || picked !== profileProducts.value) return;
  void createProfile();
}

async function createProfile(proposed?: CreateBuyerProfileInput) {
  if (!companyId.value || creatingProfile.value) return;
  creatingProfile.value = true;

  const markets = newProfileMarkets.value
    .split(/[,，\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const productLines = profileProducts.value.ids.length ? profileProducts.value.ids : profileProducts.value.names;

  const input: CreateBuyerProfileInput = proposed ?? {
    ...(newProfileName.value.trim() ? { name: newProfileName.value.trim() } : {}),
    ...(markets.length > 0 ? { confirmedTargetMarkets: markets } : {}),
    ...(productLines.length > 0 ? { productLines } : {}),
    procurementScenario: newProfileScenario.value,
  };

  const generation = sessionStore.sessionGeneration;
  const origin = route.fullPath;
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
    if (generation !== sessionStore.sessionGeneration) return;
    if (!created.id || created.companyId !== company) throw new Error('Unrelated buyer profile');
    bgTasksStore.updateTask(bgTaskId, {
      status: 'succeeded',
      progress: 100,
      stageLabel: t('sourcing.strategy.createProfileSuccess', { name: created.name }),
    });
    toast.success(t('sourcing.strategy.createProfileSuccess', { name: created.name }));
    newProfileName.value = '';
    newProfileMarkets.value = '';
    clearProducts();
    await queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    if (generation !== sessionStore.sessionGeneration || company !== companyId.value || route.fullPath !== origin) return;
    if (proposed && created.status.toLowerCase() !== 'active') {
      void router.push({ path: ROUTES.SOURCING_STRATEGY, query: { icpId: created.id } });
    } else selectProfile(created.id);
  } catch (err) {
    if (generation !== sessionStore.sessionGeneration) return;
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

function formatDeliveryTarget(target: StoredDiscoveryDeliveryTarget | undefined): string {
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
  if (runInProgress(s)) return { label: t(runPhaseKey(s)), tone: 'info' };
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
  <section class="flex h-[calc(100dvh-var(--gs-topbar-h)-var(--gs-mobile-nav-h)-var(--gs-task-strip-h))] min-h-0 min-w-0 flex-col overflow-hidden bg-surface md:h-dvh"
    data-gs="sourcing-view">
    <SourcingHeader class="shrink-0" v-model:search="leadSearch" :active="startPage ? 'start' : activeTab"
      :show-search="activeTab === 'leads' && !!selectedIcpId" :show-new="!!companyId && !startPage && !resultRunId"
      @navigate="handleTabModelUpdate" />
    <div :key="startPage ? 'start' : resultRunId || activeTab" class="min-h-0 flex-1 overflow-y-auto [container-type:size]"
      :class="{ 'lead-workspace': !startPage && activeTab === 'leads' && desktop && !isDayZero }">
    <SourcingStart
      v-if="startPage && companyId"
      :key="companyId"
      :company-id="companyId"
      :profile="selectedProfileSummary?.companyAttributes ? selectedProfileSummary : activeProfileDetail ?? selectedProfileSummary"
      :profiles="profileSelectOptions"
      :recent="recent" :markets="marketRecsQuery.isError.value ? [] : recommendedMarkets"
      :loading="profilesQuery.isPending.value || profileDetailQuery.isFetching.value"
      :busy="creatingProfile || checkingRun"
      :error="profilesQuery.isError.value || (profileDetailQuery.isError.value && !selectedProfileSummary?.companyAttributes)"
      :history-loading="tasksQuery.isPending.value"
      :history-error="tasksQuery.isError.value || runLinksQuery.isError.value"
      @profile="selectProfile"
      @create="createProfile"
      @preview="handleStartSourcingCta"
      @retry="handleRefreshAll"
      @history="handleTabModelUpdate('tasks')"
      @leads="handleTabModelUpdate('leads')"
      @strategy="handleTabModelUpdate('strategy')"
      @result="openRecord"
    />
    <RunResults v-else-if="resultRunId && companyId" :key="selectedIcpId + ':' + resultRunId"
      :icp-id="selectedIcpId" :run-id="resultRunId" :task-name="resultTask?.name"
      :profile-name="selectedProfileSummary?.name" :records="otherRecords"
      @customer="openCustomer" @accepted="afterAcceptance" @updated="handleRefreshAll"
      @progress="rememberProgress" @close="closeResult" @select="openRecord" @new="newSearch">
      <UiButton v-if="resultTask && resultSource && canContinue(resultTask, resultSource)" variant="outline" size="xs"
        :disabled="moreSubmitting || tasksQuery.isFetching.value || lookupTask.isFetching.value"
        @click="openMoreDialog(resultTask, resultSource)">
        {{ t(resultSource.status === 'PARTIAL' ? 'sourcing.tasks.resumeSaved' : 'sourcing.tasks.runMoreBtn') }}
      </UiButton>
      <UiButton v-if="resultTask && resultSource && canStop(resultSource)" variant="outline" size="xs"
        data-gs="sourcing-run-cancel-btn" @click="requestCancelRun(resultTask, resultSource)">
        <Square class="size-3" /> {{ t('sourcing.tasks.runCancelBtn') }}
      </UiButton>
    </RunResults>
    <template v-else>
    <!-- ====================================================================== -->
    <!-- 2. Day 0 守卫（companyId === null 时绝不发 /api/companies/null/...）     -->
    <!-- ====================================================================== -->
    <article
      v-if="isDayZero"
      class="mx-auto mt-8 max-w-5xl overflow-hidden rounded-2xl border border-border-subtle bg-surface"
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
        <div class="flex items-center justify-center bg-surface px-6 py-8 lg:col-span-5">
          <VisualPrismArt variant="compass" class="size-44" />
        </div>
      </div>
    </article>

    <!-- ====================================================================== -->
    <!-- 3. 画像与线索筛选 -->
    <!-- ====================================================================== -->
    <template v-else>
      <div class="flex min-h-11 items-center gap-2 overflow-x-auto border-b border-border-subtle px-4 py-1">
        <UiSelect v-if="profileSelectOptions.length" :model-value="selectedIcpId" :options="profileSelectOptions"
          :aria-label="t('sourcing.header.profileLabel')" :placeholder="t('sourcing.header.profilePlaceholder')"
          class="h-8 w-60 min-w-56 shrink-0 text-xs [&>span]:truncate" data-gs="sourcing-profile-select" @update:model-value="selectProfile" />
        <div v-if="activeTab === 'leads' && selectedIcpId" class="flex min-w-0 shrink-0 items-center gap-1 whitespace-nowrap" data-gs="sourcing-queue-capsules">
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

        <UiSelect v-if="activeTab === 'leads' && hasActivity" v-model="activity" :options="activityOptions"
          :aria-label="t('sourcing.suite.filter')" class="h-8 w-36 shrink-0 text-xs" />
        <UiButton class="ml-auto shrink-0" variant="ghost" size="xs" :title="t('sourcing.header.refresh')" data-gs="sourcing-refresh-btn"
          @click="handleRefreshAll(); progress.refreshProgress()">
          <RefreshCw class="size-4" /><span class="sr-only">{{ t('sourcing.header.refresh') }}</span>
        </UiButton>
        <UiButton variant="outline" size="xs" class="shrink-0" :loading="creatingProfile" data-gs="sourcing-new-profile-btn"
          @click="createProfileDialogOpen = true"><Sparkles class="size-3.5" />{{ t('sourcing.header.newProfileCta') }}</UiButton>
      </div>
      <SourcingLiveStrip v-if="activeTab === 'leads' && liveRun" :key="liveRun.runId" :run-id="liveRun.runId" @open="showResult(liveRun.runId, 'progress')" />

      <!-- ==================================================================== -->
      <!-- TAB 1：线索池（leads）                                                -->
      <!-- ==================================================================== -->
      <section v-if="activeTab === 'leads'" class="min-w-0" :class="{ 'lead-split': desktop && drawerOpen }" data-gs="sourcing-tab-leads">
        <div class="min-w-0">
        <JudgmentReviews class="px-4 py-1.5" v-if="companyId" />
        <div v-if="profilesQuery.isError.value" role="alert" class="text-sm text-cinnabar-ink">
          {{ t('sourcing.leads.loadErrorTitle') }}
          <UiButton size="xs" variant="outline" @click="profilesQuery.refetch()">{{ t('sourcing.leads.retryBtn') }}</UiButton>
        </div>
        <!-- 无买家画像空态 -->
        <div
          v-else-if="!profilesQuery.isPending.value && profiles.length === 0"
          class="flex flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          data-gs="sourcing-leads-empty-no-profile"
        >
          <VisualPrismArt variant="compass" class="size-44" />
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
            <VisualPrismArt variant="compass" class="size-44" />
            <div class="max-w-md space-y-1.5">
              <h3 class="font-display text-base font-semibold text-ink-primary">
                {{ t(leadSearch.trim() ? 'sourcing.results.pageEmpty' : 'sourcing.leads.emptyQueueTitle') }}
              </h3>
              <p class="text-xs leading-relaxed text-ink-secondary">
                {{ t('sourcing.leads.emptyQueueDesc') }}
              </p>
            </div>
            <div class="flex flex-wrap items-center justify-center gap-2">
              <UiButton
                v-if="hasPrevLeadPage" variant="outline" size="sm" @click="goPrevLeadPage">
                {{ t('sourcing.leads.prevPage') }}
              </UiButton>
              <UiButton v-if="hasNextLeadPage" variant="outline" size="sm" @click="goNextLeadPage">
                {{ t('sourcing.leads.nextPage') }}
              </UiButton>
              <UiButton
                v-if="selectedQueue !== 'all' || leadSearch.trim() || activity !== 'all'"
                variant="outline"
                size="sm"
                @click="
                  selectedQueue = 'all';
                  leadSearch = '';
                  activity = 'all';
                  currentCursor = undefined;
                  cursorHistory = [];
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
            <SourcingLeadTable :leads="filteredLeads" :progress="progress" :active-id="drawerOpen ? activeDrawerId : ''"
              :can-accept="isLeadAcceptable" :accepting-id="acceptingLeadId" @inspect="openLeadDrawer"
              @customer="openCustomer" @accept="quickAcceptMutation.mutate($event)" />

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
        </div>
        <div v-if="drawerOpen && activeDrawerLead" class="lead-detail">
          <LeadDetailDrawer v-model:open="drawerOpen"
            :page-progress="CONFIRMED_STATUSES.includes(activeDrawerLead.status?.toUpperCase() ?? '') ? progress : undefined" :lead="activeDrawerLead" :docked="desktop" :checking-result="leadsQuery.isFetching.value || leadsQuery.isError.value"
            @accepted="afterAcceptance" @customer="openCustomer" @updated="handleRefreshAll" />
        </div>
      </section>

      <!-- ==================================================================== -->
      <!-- TAB 2：寻源任务与运行（tasks）                                         -->
      <!-- ==================================================================== -->
      <section v-else-if="activeTab === 'tasks'" class="space-y-5 px-4 py-5 sm:px-6" data-gs="sourcing-tab-tasks">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
            <h2 class="text-lg font-semibold text-ink-primary">{{ t('sourcing.suite.batches') }}</h2>
            <span class="gs-triad-slate gs-tabular">
              {{ t('sourcing.tasks.summaryTotal', { count: tasks.length }) }}
            </span>
            <span class="gs-triad-mint gs-tabular">
              {{ t('sourcing.tasks.summaryActive', { count: activeTasksCount }) }}
            </span>
          </div>

          <UiButton
            variant="outline"
            size="sm"
            data-gs="sourcing-create-task-btn"
            @click="createTaskDialogOpen = true"
          >
            <Plus class="size-4" />
            {{ t('sourcing.tasks.createBtn') }}
          </UiButton>
        </div>

        <UiButton v-if="!requestedRun && savedProgress[selectedIcpId]" variant="outline" size="xs"
          @click="showResult(savedProgress[selectedIcpId]!, 'progress')">
          {{ t('sourcing.tasks.savedProgress', { ref: runReference(savedProgress[selectedIcpId]) }) }}
        </UiButton>
        <div v-if="route.query.taskId && !route.query.runId && !linkedTask" role="status" class="text-sm text-ink-secondary">
          <span v-if="lookupTask.isFetching.value || profilesQuery.isFetching.value">{{ t('sourcing.results.loading') }}</span>
          <template v-else>
            {{ t('sourcing.results.taskUnavailable') }}
            <UiButton size="xs" variant="outline" @click="handleRefreshAll">{{ t('sourcing.leads.retryBtn') }}</UiButton>
            <UiButton size="xs" variant="ghost" @click="closeResult">{{ t('sourcing.drawer.closeBtn') }}</UiButton>
          </template>
        </div>
        <div v-if="route.query.runId" role="status" class="flex flex-wrap items-center gap-2 text-sm text-ink-secondary">
          <template v-if="profilesQuery.isFetching.value || lookupRun.isFetching.value">{{ t('sourcing.results.loading') }}</template>
          <template v-else>
            {{ t('sourcing.results.error') }}
            <UiButton size="xs" variant="outline" @click="handleRefreshAll">{{ t('sourcing.leads.retryBtn') }}</UiButton>
            <UiButton size="xs" variant="ghost" @click="closeResult">{{ t('sourcing.drawer.closeBtn') }}</UiButton>
          </template>
        </div>
        <div v-if="tasksQuery.isError.value && !linkedTask" role="alert" class="space-x-2 text-sm text-cinnabar-ink">
          {{ t('sourcing.results.tasksError') }}
          <UiButton size="xs" variant="outline" @click="tasksQuery.refetch()">{{ t('sourcing.leads.retryBtn') }}</UiButton>
        </div>
        <div v-else-if="tasksQuery.isPending.value && !linkedTask" class="space-y-3">
          <div v-for="i in 3" :key="i" class="gs-card h-24 animate-pulse bg-surface-subtle/50" />
        </div>

        <!-- 任务空态 -->
        <div
          v-else-if="tasks.length === 0"
          class="flex flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          data-gs="sourcing-tasks-empty"
        >
          <VisualPrismArt variant="compass" class="size-44" />
          <div class="max-w-md space-y-1.5">
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.tasks.emptyTitle') }}
            </h3>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('sourcing.tasks.emptyDesc') }}
            </p>
          </div>
          <UiButton variant="outline" size="sm" @click="createTaskDialogOpen = true">
            <Plus class="size-4" />
            {{ t('sourcing.tasks.emptyCta') }}
          </UiButton>
        </div>

        <!-- 任务卡片列表 -->
        <div v-else class="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle" data-gs="sourcing-tasks-list">
          <article
            v-for="task in tasks"
            :key="task.id"
            class="overflow-hidden bg-surface"
            :data-gs="`sourcing-task-card-${task.id}`"
            :class="{ 'border-l-2 border-brand-border': linkedTask?.id === task.id }"
          >
            <div class="flex flex-col gap-4 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
              <div class="min-w-0 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span aria-hidden="true" class="size-2 rounded-[2px]" :class="task.runs.some(run => runInProgress(run.status)) ? 'bg-pine-accent' : task.status === 'paused' ? 'bg-brass-metal' : 'bg-brand-vivid'" />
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
                  variant="outline"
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

                <UiButton v-if="task.status !== 'archived'" variant="ghost" size="xs" :disabled="renameMutation.isPending.value"
                  data-gs="sourcing-task-rename" @click="beginRename(task)">
                  <Edit3 class="size-3.5" /> {{ t('sourcing.tasks.rename') }}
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
              class="space-y-3 border-t border-border-subtle bg-surface-subtle px-5 py-4"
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
                      <UiButton v-if="run.runId" variant="outline" size="xs" data-gs="sourcing-run-results-btn"
                        @click="showResult(run.runId)">{{ t('sourcing.results.view') }}</UiButton>
                      <UiButton v-else-if="run.ownRun && run.planId && UNRESOLVED_DISPATCH_STATES.has(run.dispatchState ?? '')"
                        variant="outline" size="xs" @click="openRunDialogForTask(task, run.planId)">
                        {{ t('sourcing.runDialog.unknownCheckBtn') }}
                      </UiButton>
                      <span v-else class="text-xs text-ink-muted">{{ t('sourcing.results.notLinked') }}</span>
                      <UiButton
                        v-if="run.runId"
                        variant="ghost"
                        size="xs"
                        data-gs="sourcing-run-progress-btn"
                        @click="showResult(run.runId, 'progress')"
                      >
                        <Activity class="size-3.5" />
                        {{ t('sourcing.tasks.runInspectProgress') }}
                      </UiButton>

                      <UiButton
                        v-if="canStop(run)"
                        variant="outline"
                        size="xs"
                        class="text-cinnabar-ink hover:border-cinnabar-border"
                        data-gs="sourcing-run-cancel-btn"
                        @click="requestCancelRun(task, run)"
                      >
                        <Square class="size-3" />
                        {{ t('sourcing.tasks.runCancelBtn') }}
                      </UiButton>

                      <UiButton
                        v-if="canContinue(task, run)"
                        :disabled="moreSubmitting || tasksQuery.isFetching.value || lookupTask.isFetching.value"
                        variant="outline"
                        size="xs"
                        data-gs="sourcing-run-more-btn"
                        @click="openMoreDialog(task, run)"
                      >
                        <TrendingUp class="size-3.5" />
                        {{ t(run.status === 'PARTIAL' ? 'sourcing.tasks.resumeSaved' : 'sourcing.tasks.runMoreBtn') }}
                      </UiButton>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </article>
        </div>

        <!-- 历史引擎运行引用记录 -->
        <div
          v-if="runLinksQuery.isError.value" role="alert" class="text-sm text-cinnabar-ink">
          {{ t('sourcing.results.historyError') }}
          <UiButton size="xs" variant="outline" @click="runLinksQuery.refetch()">{{ t('sourcing.leads.retryBtn') }}</UiButton>
        </div>
        <div
          v-else-if="(runLinksQuery.data.value?.length ?? 0) > 0"
          class="space-y-3 border-t border-border-subtle pt-5"
          data-gs="sourcing-run-links"
        >
          <h3 class="text-xs font-semibold text-ink-primary">
            {{ t('sourcing.tasks.recentLinksTitle') }}
          </h3>
          <div class="gs-clean-list">
            <div
              v-for="link in (runLinksQuery.data.value ?? []).slice(0, showHistory ? undefined : 6)"
              :key="link.runId"
              class="gs-clean-list-row"
            >
              <span class="text-xs text-ink-secondary" :title="link.runId">
                {{ t('sourcing.tasks.historyReference', { reference: runReference(link.runId) }) }}
              </span>
              <span class="gs-tabular text-xs text-ink-muted">{{ formatDateTime(link.startedAt) }}</span>
              <UiButton variant="outline" size="xs" @click="showResult(link.runId)">{{ t('sourcing.results.view') }}</UiButton>
            </div>
            <UiButton v-if="!showHistory && (runLinksQuery.data.value?.length ?? 0) > 6" size="xs" variant="ghost" @click="showHistory = true">
              {{ t('sourcing.results.moreHistory') }}
            </UiButton>
          </div>
        </div>
      </section>

      <!-- ==================================================================== -->
      <!-- TAB 3：买家画像与策略（strategy）                                      -->
      <!-- ==================================================================== -->
      <section v-else class="space-y-6" data-gs="sourcing-tab-strategy">
        <MarketCandidates v-if="companyId" :company-id="companyId" :icp-id="selectedIcpId || undefined" @select="useCandidateMarket" />
        <!-- 无买家画像空态 -->
        <div
          v-if="!profilesQuery.isPending.value && !profilesQuery.isError.value && !selectedIcpId"
          class="flex flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          data-gs="sourcing-strategy-empty"
        >
          <VisualPrismArt variant="compass" class="size-44" />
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

        <div v-else-if="profilesQuery.isError.value || profileDetailQuery.isError.value" class="flex items-center gap-3 text-sm">
          {{ t('workbench.common.loadFailed') }}
          <UiButton variant="outline" @click="profilesQuery.isError.value ? profilesQuery.refetch() : profileDetailQuery.refetch()">
            {{ t('workbench.common.retry') }}
          </UiButton>
        </div>
        <p v-else-if="!activeProfileDetail" role="status" class="text-sm text-ink-muted">{{ t('common.loading') }}</p>
        <div v-else class="grid grid-cols-1 gap-6 lg:grid-cols-12">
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
                          : t(canActivateProfile ? 'sourcing.strategy.statusDraft' : 'sourcing.strategy.inactive')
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

                <UiButton v-if="activeProfileDetail.status.toLowerCase() === 'active'" size="sm"
                  :disabled="tasksQuery.isFetching.value" :loading="checkingRun" @click="handleStartSourcingCta">
                  {{ t('sourcing.start.review') }} <ArrowRight :size="15" />
                </UiButton>
                <div v-else-if="canActivateProfile" class="flex flex-wrap items-center gap-2">
                  <span class="text-xs text-ink-secondary">{{ t('sourcing.strategy.keepExisting') }}</span>
                  <UiButton
                    size="sm"
                    :disabled="profileDetailQuery.isFetching.value"
                    :loading="activateProfileMutation.isPending.value"
                    data-gs="sourcing-activate-profile-btn"
                    @click="activateProfileMutation.mutate(activeProfileDetail)"
                  >
                    <Check class="size-3.5" />
                    {{ t(activateProfileMutation.isPending.value ? 'sourcing.strategy.activating' : 'sourcing.strategy.activateBtn') }}
                  </UiButton>
                </div>
              </div>

              <div v-if="activeProfileDetail.status.toLowerCase() === 'active'" class="space-y-2">
                <UiButton size="xs" variant="outline" :disabled="!canRejudge || rejudgeMutation.isPending.value"
                  data-gs="sourcing-rejudge" @click="rejudgeOpen = true">{{ t('sourcing.reviews.rejudge') }}</UiButton>
                <p v-if="rejudgeReceipt" role="status" class="break-words text-xs text-ink-secondary">
                  {{ t('sourcing.reviews.receipt', { ...rejudgeReceipt }) }}
                </p>
              </div>
              <BuyerProfileTools :key="activeProfileDetail.id" :profile="activeProfileDetail" />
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
                      class="rounded-full bg-cinnabar-bg px-3 py-1 text-xs text-cinnabar-ink"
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
                  <IridescentBadge :size="32" :variant="rule.kind === 'EXCLUSION' ? 'peach' : 'lavender'" :icon="rule.kind === 'EXCLUSION' ? 'shield' : 'sliders'" />
                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-2 text-xs">
                      <UiBadge
                        :tone="rule.kind === 'EXCLUSION' ? 'danger' : rule.kind === 'NICE_TO_HAVE' ? 'success' : 'info'"
                      >
                        {{ ruleKindOptions.find(option => option.value === rule.kind)?.label || t('sourcing.strategy.otherRule') }}
                      </UiBadge>
                      <span class="font-medium text-ink-primary">
                        {{ ruleFieldLabel(rule.field) }}
                        {{ ruleOperatorOptions.find(option => option.value === rule.operator)?.label || t('sourcing.strategy.otherRule') }}
                        {{ formatRuleValue(rule.value) }}
                      </span>
                      <span v-if="rule.kind === 'EXCLUSION'" class="rounded-full bg-cinnabar-bg px-2 py-1 text-cinnabar-ink">{{ t('sourcing.suite.strict') }}</span>
                      <span v-else-if="Number.isFinite(rule.weight)" class="ml-auto inline-flex items-center gap-2 tabular-nums text-ink-secondary">
                        <span class="h-1.5 w-20 overflow-hidden rounded-full bg-surface-subtle" aria-hidden="true">
                          <span class="block h-full rounded-full bg-brand-vivid" :style="{ width: Math.min(100, Math.max(0, rule.weight ?? 0)) + '%' }" />
                        </span>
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

    </template>
    </div>

    <!-- ====================================================================== -->
    <!-- 4. 子抽屉与受控弹窗（全部基于 UiDrawer / UiDialog，零自绘 fixed）         -->
    <!-- ====================================================================== -->

    <!-- 受控寻源 4 字段 + seenScopeDigest 确认弹窗 -->
    <SourcingRunConfirmDialog
      v-model:open="runDialogOpen"
      :task="runDialogTask"
      :icp-id="selectedIcpId || null"
      @started="onStarted"
    />

    <UiDialog v-model:open="rejudgeOpen" :title="t('sourcing.reviews.rejudge')"
      :description="t('sourcing.reviews.rejudgeHint', { profile: activeProfileDetail?.name })">
      <p>{{ t('sourcing.reviews.cost') }}</p>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="rejudgeOpen = false">{{ t('sourcing.tasks.cancelBtn') }}</UiButton>
        <UiButton variant="primary" size="sm" :disabled="!canRejudge" :loading="rejudgeMutation.isPending.value"
          @click="rejudgeMutation.mutate()">{{ t('sourcing.reviews.confirm') }}</UiButton>
      </template>
    </UiDialog>

    <UiDialog :open="!!renameTask" :title="t('sourcing.tasks.rename')" :description="renameTask?.name"
      @update:open="value => { if (!value && !renameMutation.isPending.value) renameTask = null }">
      <label for="sourcing-rename" class="text-xs text-ink-secondary">{{ t('sourcing.tasks.nameLabel') }}</label>
      <UiInput id="sourcing-rename" v-model="renameDraft" :maxlength="200" :disabled="renameMutation.isPending.value" />
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="renameMutation.isPending.value" @click="renameTask = null">{{ t('sourcing.tasks.cancelBtn') }}</UiButton>
        <UiButton variant="primary" size="sm" :loading="renameMutation.isPending.value"
          :disabled="!renameDraft.trim() || renameDraft.trim() === renameTask?.name" @click="renameMutation.mutate()">
          {{ t('sourcing.tasks.saveName') }}
        </UiButton>
      </template>
    </UiDialog>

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
            v-model="newTaskName" :maxlength="200"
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
      <p v-if="pendingStop" class="break-words text-sm">
        {{ pendingStop.task.name }} · {{ formatDateTime(pendingStop.run.startedAt) }} · {{ runReference(pendingStop.run.runId) }}
      </p>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="cancelRunDialogOpen = false">
          {{ t('sourcing.tasks.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="cancelRunMutation.isPending.value"
          data-gs="sourcing-cancel-run-confirm"
          :disabled="!pendingStop || cancelRunMutation.isPending.value"
          @click="pendingStop && cancelRunMutation.mutate(pendingStop)"
        >
          {{ t('sourcing.tasks.runCancelConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 增发更多估算与确认弹窗 -->
    <UiDialog
      :open="moreDialogOpen"
      @update:open="value => { if (!moreSubmitting) moreDialogOpen = value }"
      :title="t(moreContext?.run.status === 'PARTIAL' ? 'sourcing.tasks.resumeSaved' : 'sourcing.tasks.moreDialogTitle')"
      :description="t(moreContext?.run.status === 'PARTIAL' ? 'sourcing.tasks.resumeDesc' : 'sourcing.tasks.moreDialogDesc')"
      data-gs="sourcing-more-dialog"
    >
      <div class="space-y-4">
        <p v-if="moreContext" class="break-words text-sm font-medium">
          {{ moreContext.task.name }} · {{ formatDateTime(moreContext.run.startedAt) }} · {{ runReference(moreContext.run.runId) }}
        </p>
        <div v-if="sourceTarget" class="space-y-2">
          <p class="text-xs text-ink-muted">{{ t('sourcing.tasks.originalTarget', { target: formatDeliveryTarget(sourceTarget) }) }}</p>
          <span class="block text-xs font-medium text-ink-secondary">
            {{ t('sourcing.tasks.moreTargetLabel') }}
          </span>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="tier in moreTargets"
              :key="String(tier)"
              type="button"
              class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium transition-colors duration-150"
              :class="
                moreTarget === tier
                  ? 'border-brand-border bg-brand-tint text-brand-ink'
                  : 'border-border-default bg-surface text-ink-secondary hover:border-border-strong'
              "
              :disabled="moreSubmitting"
              :aria-pressed="moreTarget === tier"
              @click="loadMoreEstimate(tier)"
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
          <UiButton size="xs" variant="outline" @click="loadMoreEstimate(moreTarget)">{{ t('sourcing.leads.retryBtn') }}</UiButton>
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
          <p class="text-ink-secondary">{{ t('sourcing.tasks.estimateSource') }} ·
            {{ t(moreEstimate.source === 'engine_quote' ? 'sourcing.tasks.quoted' :
              moreEstimate.source === 'historical_run' ? 'sourcing.tasks.historical' : 'sourcing.tasks.moreEstimateUnavailable') }}
          </p>
          <p class="text-ink-muted">{{ t('sourcing.tasks.feeNote') }}</p>
        </div>
        <p v-else role="alert">{{ t('sourcing.tasks.moreChanged') }}</p>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="moreSubmitting" @click="moreDialogOpen = false">
          {{ t('sourcing.tasks.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="!moreEstimate || moreEstimateLoading || moreSubmitting"
          :loading="moreSubmitting"
          data-gs="sourcing-more-submit"
          @click="submitMore"
        >
          {{ moreEstimate ? t('sourcing.tasks.confirmTarget', { target: formatDeliveryTarget(moreEstimate.target) }) : t('sourcing.tasks.moreSubmitBtn') }}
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
          <p v-if="offerings.isPending.value" role="status">{{ t('common.loading') }}</p>
          <div v-else-if="offerings.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-xs">
            {{ t('sourcing.start.productError') }}
            <UiButton variant="outline" size="xs" @click="offerings.refetch()">{{ t('sourcing.leads.retryBtn') }}</UiButton>
          </div>
          <template v-else-if="manualAllowed">
            <label class="block text-xs font-medium text-ink-secondary" for="sourcing-profile-products">
              {{ t('sourcing.strategy.createProfileProductsLabel') }}
            </label>
            <UiInput id="sourcing-profile-products" v-model="newProfileProducts" :disabled="checking"
              :placeholder="t('sourcing.strategy.createProfileProductsPlaceholder')" />
          </template>
          <fieldset v-else-if="products.length" class="space-y-2">
            <legend class="text-xs text-ink-secondary">{{ t('sourcing.start.productHint', { max: maxProducts }) }}</legend>
            <div class="flex max-h-44 flex-wrap gap-1.5 overflow-auto">
              <button v-for="item in products" :key="item.id" type="button" :disabled="checking"
                class="cursor-pointer rounded-md border border-border-default px-2.5 py-2 text-left text-xs [overflow-wrap:anywhere] aria-pressed:border-brand-border aria-pressed:bg-brand-tint aria-pressed:text-brand-ink"
                :aria-pressed="selectedProducts.some(product => product.id === item.id)" @click="selectProduct(item)">
                {{ item.name }}
              </button>
            </div>
            <p class="text-xs text-ink-muted">{{ t('sourcing.start.selected', { n: selectedProducts.length, max: maxProducts }) }}</p>
          </fieldset>
          <p v-else role="alert" class="text-xs text-brass-ink">{{ t('sourcing.start.noSelectedProducts') }}</p>
          <div v-if="!validProducts && !offerings.isFetching.value && (selectedProducts.length || newProfileProducts)" role="alert" class="space-y-1 text-xs text-brass-ink">
            <p>{{ t('sourcing.start.productsChanged') }}</p>
            <UiButton variant="outline" size="xs" @click="clearProducts">{{ t('sourcing.start.reselectProducts') }}</UiButton>
          </div>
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
          :loading="creatingProfile || checking"
          :disabled="!validProducts || offerings.isFetching.value"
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
          :disabled="!ruleCanSave"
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
.lead-workspace { display: flex; flex-direction: column; }
.lead-workspace > :not([data-gs="sourcing-tab-leads"]) { flex-shrink: 0; }
.lead-workspace > [data-gs="sourcing-tab-leads"] {
  display: grid;
  flex: 1;
  min-height: 0;
  grid-template-rows: minmax(0, 1fr);
}
.lead-workspace > [data-gs="sourcing-tab-leads"] > :first-child { overflow-y: auto; }
.lead-split { grid-template-columns: minmax(0, 1fr) clamp(22rem, 36vw, 32rem); }
.lead-detail { min-width: 0; min-height: 0; overflow: hidden; }
.lead-detail :deep(.gs-split-inspector) { height: 100%; }
[data-gs="sourcing-tab-strategy"] { padding: 1.5rem; }
</style>
