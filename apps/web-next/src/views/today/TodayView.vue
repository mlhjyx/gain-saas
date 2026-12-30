<script setup lang="ts">
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  ArrowLeft, ArrowRight, ArrowUpRight, CalendarClock, Check, ChevronDown, ChevronRight,
  ListFilter, RefreshCw, UsersRound,
} from '@lucide/vue';
import { useDocumentVisibility, useElementVisibility, useIntervalFn, useMediaQuery, useNow } from '@vueuse/core';
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { adminCustomersApi } from '@/api/domains/customers';
import {
  fetchContactLookupRequests,
  fetchPurchaseHandovers,
  fetchTodayAdminSummary,
  fetchTodayMemberSummary,
  updateChatReminder,
  type ContactLookupRequestItem,
  type NotificationsData,
  type WorkspaceContextData,
} from '@/api/domains/workspace';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { atelierMedia } from '@/assets/generated';
import { toast, UiButton, UiDropdown, UiInput, UiTabs } from '@/components/ui';
import { CompanyDualBadge, FloatingCommandDock, GainIcon, IridescentBadge, VisualPrismArt, type DockAction } from '@/components/visual';
import { routeBuilders, ROUTES } from '@/router/navigation';
import TodayActionRow from './TodayActionRow.vue';
import TodayDetails from './TodayDetails.vue';
import { objectId, recentDiscounts, reminderPeriod, type TodayAction } from './today-agenda';
import { isUnknownOutcomeError } from '@/utils/id';
import { useRealtimeStore } from '@/stores/realtime';
import { useSessionStore } from '@/stores/session';
import {
  buildComplianceGates,
  type ComplianceGateItem,
  type ComplianceGateState,
} from '@/views/customers/compliance-gates';

const write = useWriteIntent();
const { t, locale } = useI18n();
const router = useRouter();
const queryClient = useQueryClient();

const sessionStore = useSessionStore();
const realtimeStore = useRealtimeStore();
const route = useRoute();
const ownGeneration = sessionStore.sessionGeneration;
const CampaignStatus = defineAsyncComponent(() => import('./CampaignStatus.vue'));
const MemberCampaignList = defineAsyncComponent(() => import('./MemberCampaignList.vue'));
const campaignId = computed(() => objectId(route.query.campaignId));
const jobId = computed(() => objectId(route.query.job));
const lookupLead = computed(() => objectId(route.query.lookupLead));

const isAdmin = computed(() => sessionStore.isAdmin);
const track = ref('queue');
const tracks = computed(() => [
  { value: 'queue', label: t(isAdmin.value ? 'todayDesk.decisionTab' : 'todayDesk.salesTitle') },
  { value: 'running', label: t(isAdmin.value ? 'todayDesk.runningTab' : 'todayDesk.status') },
]);
const lookupHandled = ref(new Set<string>());
const lookupUncertain = ref(new Set<string>());
const isDayZero = computed(() => sessionStore.isAuthenticated && !!sessionStore.workspaceId &&
  sessionStore.contextLoadedWorkspaceId === sessionStore.workspaceId && sessionStore.companyId === null);
const canCheckDiscountAccess = computed(() => isAdmin.value && sessionStore.isAuthenticated &&
  sessionStore.sessionGeneration === ownGeneration && !isDayZero.value && !sessionStore.modeFence &&
  sessionStore.snapshot?.purchaseMode === 'modern');

// 仅消费顶栏已缓存上下文与通知计数，严禁在 /today 挂载时增加额外并发 HTTP 请求（严格守住并发 ≤ 4）
const workspaceContextCache = useQuery<WorkspaceContextData>({
  queryKey: queryKeys.workspace.context(),
  queryFn: () => Promise.reject(new Error('cache-only')),
  enabled: computed(() => false),
});

const notificationsCache = useQuery<NotificationsData>({
  queryKey: queryKeys.notifications.list(),
  queryFn: () => Promise.reject(new Error('cache-only')),
  enabled: computed(() => false),
});

// Admin 4 组首屏聚合（严格并发 4 个真实接口，单组容错互不拖垮）
const adminSummaryQuery = useQuery({
  queryKey: queryKeys.today.admin(),
  queryFn: ({ signal }) => fetchTodayAdminSummary(signal),
  enabled: computed(() => sessionStore.isAuthenticated && isAdmin.value),
  staleTime: 30_000,
});

// Member 3 组首屏聚合（严格并发 3 个零 403 接口，严禁调 Admin 接口）
const memberSummaryQuery = useQuery({
  queryKey: queryKeys.today.member(),
  queryFn: ({ signal }) => fetchTodayMemberSummary(signal),
  enabled: computed(() => sessionStore.isAuthenticated && !isAdmin.value && !sessionStore.isIdentityOnly),
  staleTime: 30_000,
});

// ── 顶部问候与个人态势计算 ──

const displayName = computed(() => {
  const snap = sessionStore.snapshot;
  if (!snap) return t('workbench.common.workspaceDefault');
  if (snap.displayName?.trim()) return snap.displayName.trim();
  const prefix = snap.email?.split('@')[0];
  return prefix || t('workbench.common.workspaceDefault');
});

const workspaceName = computed(
  () =>
    sessionStore.snapshot?.workspaceName?.trim() ||
    workspaceContextCache.data.value?.workspace?.name?.trim() ||
    t('workbench.common.workspaceDefault'),
);

const now = useNow({ scheduler: update => useIntervalFn(update, 30_000) });
const greetingText = computed(() => {
  const hour = now.value.getHours();
  if (hour < 12) return t('workbench.today.greetingMorning', { name: displayName.value });
  if (hour < 18) return t('workbench.today.greetingAfternoon', { name: displayName.value });
  return t('workbench.today.greetingEvening', { name: displayName.value });
});

const formattedTodayDate = computed(() =>
  new Intl.DateTimeFormat(locale.value, { weekday: 'short', month: 'long', day: 'numeric' }).format(now.value),
);
const unreadNotificationsCount = computed(() => notificationsCache.data.value?.unreadCount ?? 0);

// ── Admin 桶位派生 ──

const adminHealthBucket = computed(() => adminSummaryQuery.data.value?.health ?? null);
const adminLookupsBucket = computed(() => adminSummaryQuery.data.value?.pendingLookups ?? null);
const adminTasksBucket = computed(() => adminSummaryQuery.data.value?.tasksSummary ?? null);
const adminHandoversBucket = computed(() => adminSummaryQuery.data.value?.handovers ?? null);

const activeBreakers = computed(() => {
  const list = adminHealthBucket.value?.data?.breakers ?? [];
  return Array.isArray(list) ? list.filter((b) => b.state && b.state !== 'CLOSED') : [];
});

const openBreakerCount = computed(
  () => activeBreakers.value.filter((b) => b.state === 'OPEN').length,
);

const halfOpenBreakerCount = computed(
  () => activeBreakers.value.filter((b) => b.state !== 'OPEN').length,
);

const complianceGates = computed<ComplianceGateItem[]>(() =>
  buildComplianceGates({
    openBreakerCount: openBreakerCount.value,
    halfOpenBreakerCount: halfOpenBreakerCount.value,
  }),
);

// The dashboard only returns the latest 100. A notification may point further back.
const exactLookup = useQuery({
  queryKey: computed(() => queryKeys.today.lookupRequests({ status: 'PENDING_APPROVAL', leadId: lookupLead.value })),
  queryFn: ({ signal, queryKey }) => fetchContactLookupRequests(queryKey[2] ?? undefined, signal),
  enabled: computed(() => isAdmin.value && !!lookupLead.value && !adminSummaryQuery.isPending.value && !adminSummaryQuery.isFetching.value),
  retry: false,
  staleTime: 0,
  gcTime: 0,
});
const pendingLookupItems = computed<ContactLookupRequestItem[]>(() => {
  if (!isAdmin.value) return [];
  const lead = lookupLead.value;
  const items = lead ? exactLookup.data.value : adminLookupsBucket.value?.data;
  return (items ?? []).filter(item => (!lead || item.leadId === lead) &&
    item.status === 'PENDING_APPROVAL' && !lookupHandled.value.has(item.id));
});

const memberRemindersBucket = computed(() => memberSummaryQuery.data.value?.reminders ?? null);
const memberHandoversBucket = computed(() => memberSummaryQuery.data.value?.handovers ?? null);
const memberLookupsBucket = computed(() => memberSummaryQuery.data.value?.myLookups ?? null);
const memberReminderItems = computed(() =>
  isAdmin.value ? [] : (memberRemindersBucket.value?.data ?? []).filter(item => item.status === 'open'));
const memberLookupItems = computed(() => isAdmin.value ? [] : memberLookupsBucket.value?.data ?? []);
const handovers = computed(() => isAdmin.value ? adminHandoversBucket.value : memberHandoversBucket.value);
const handoverEnabled = computed(() => handovers.value?.ok && handovers.value.data?.enabled === true);
const primaryUpdatedAt = computed(() => isAdmin.value
  ? adminSummaryQuery.dataUpdatedAt.value : memberSummaryQuery.dataUpdatedAt.value);
const primaryFetching = computed(() => isAdmin.value
  ? adminSummaryQuery.isFetching.value : memberSummaryQuery.isFetching.value);
const primaryFailed = computed(() => isAdmin.value ? adminSummaryQuery.isError.value : memberSummaryQuery.isError.value);
const showHandovers = computed(() => !!handovers.value && (handoverEnabled.value || !handovers.value.ok));

const canProbePurchaseMode = computed(() => canCheckDiscountAccess.value && adminSummaryQuery.isSuccess.value &&
  !adminSummaryQuery.isFetching.value && adminHandoversBucket.value?.ok === true &&
  adminHandoversBucket.value.data?.enabled === false &&
  adminHandoversBucket.value.data.disabledReason === 'feature_disabled');

// Resolve discount access independently after the four primary requests settle.
const purchaseModeQuery = useQuery({
  queryKey: computed(() => [...queryKeys.today.admin(), 'discount-purchase-mode',
    ownGeneration, adminSummaryQuery.dataUpdatedAt.value] as const),
  enabled: canProbePurchaseMode,
  queryFn: async ({ signal }) => {
    const { readPurchases } = await import('@/api/domains/purchases');
    if (signal.aborted || !canProbePurchaseMode.value) throw new Error('Purchase mode check closed');
    const board = await readPurchases({}, signal);
    return board.mode === 'active' && board.canManage === true;
  },
  retry: false,
  staleTime: Infinity,
  gcTime: 0,
});

const discountAccess = computed(() => {
  if (!canCheckDiscountAccess.value || !adminSummaryQuery.isSuccess.value || !adminHandoversBucket.value?.ok) return false;
  const handover = adminHandoversBucket.value.data;
  if (handover?.enabled) return handover.admin === true;
  return canProbePurchaseMode.value && purchaseModeQuery.isSuccess.value && purchaseModeQuery.data.value === true;
});
const queueTabs = computed(() => {
  const items: Array<{ value: string; label: string; count?: number }> = [
    { value: 'all', label: t('workbench.today.all') },
    isAdmin.value
      ? { value: 'approvals', label: t('workbench.today.approvals'), count: pendingLookupItems.value.length }
      : { value: 'reminders', label: t('workbench.today.reminders'), count: memberReminderItems.value.length },
  ];
  if (showHandovers.value) items.push({
    value: 'handovers', label: t('todayDesk.handovers'), count: handovers.value?.data?.total,
  });
  if (!isAdmin.value) items.push({ value: 'lookups', label: t('todayDesk.requests'), count: memberLookupItems.value.length });
  if (isAdmin.value && (discountAccess.value || route.query.queue === 'discounts')) {
    items.push({ value: 'discounts', label: t('todayDesk.discounts') });
  }
  return items;
});
const currentQueue = computed(() => isAdmin.value && lookupLead.value ? 'approvals'
  : queueTabs.value.find(tab => tab.value === route.query.queue)?.value ?? 'all');
function selectQueue(queue: string) {
  void router.replace({ path: ROUTES.TODAY, query: { ...route.query, lookupLead: undefined, queue: queue === 'all' ? undefined : queue } });
}
const queueOptions = computed(() => queueTabs.value.map(tab => ({
  id: tab.value, label: tab.count ? tab.label + ' (' + tab.count + ')' : tab.label,
  onSelect: () => selectQueue(tab.value),
})));
function showQueue(name: string) {
  return currentQueue.value === 'all' || currentQueue.value === name;
}
const newestFirst = ref(true);
const sortOptions = computed(() => [true, false].map(newest => ({
  id: newest ? 'newest' : 'oldest', label: t(newest ? 'todayDesk.newest' : 'todayDesk.oldest'),
  onSelect: () => { newestFirst.value = newest; },
})));
function bySubmission<T extends { createdAt: string }>(items: T[]) {
  const direction = newestFirst.value ? -1 : 1;
  return [...items].sort((a, b) => direction * (Date.parse(a.createdAt) - Date.parse(b.createdAt)));
}
function queueRows<T>(rows: T[], limit = 6) {
  return currentQueue.value === 'all' ? rows.slice(0, limit) : rows;
}

// Keep pagination independent of the selected detail. The first page belongs to
// the summary. A cursor is fetched only after opening the full handover queue.
const cursors = ref<string[]>([]);
const cursor = computed(() => cursors.value.at(-1));
const moreHandovers = useQuery({
  queryKey: computed(() => queryKeys.handovers.list(cursor.value)),
  enabled: computed(() => currentQueue.value === 'handovers' && !!cursor.value && !!handoverEnabled.value),
  queryFn: ({ signal, queryKey }) => fetchPurchaseHandovers(queryKey[2], signal),
  staleTime: 0,
  gcTime: 0,
});
const handoverPage = computed(() => cursor.value ? moreHandovers.data.value : handovers.value?.data);
watch([currentQueue, primaryUpdatedAt], () => { cursors.value = []; });

const discountSection = ref<HTMLElement>();
const { isVisible: sectionVisible, isSupported: tracksVisibility } =
  useElementVisibility(discountSection, { controls: true });
const pageVisibility = useDocumentVisibility();
const discountGroup = computed(() => showQueue('discounts') && !!discountAccess.value);
const canReadDiscounts = computed(() => track.value === 'queue' && discountGroup.value && route.path === ROUTES.TODAY &&
  pageVisibility.value === 'visible' && (!tracksVisibility.value || sectionVisible.value) &&
  !primaryFetching.value && !exactLookup.isFetching.value);
const quoteKey = [...queryKeys.purchases.quotesAll(), 'today', ownGeneration] as const;
const recentQuotes = useQuery({
  queryKey: quoteKey,
  enabled: computed(() => canReadDiscounts.value && sectionVisible.value),
  queryFn: async ({ signal }) => {
    // Do not bring the purchase and inbox clients into the initial Today chunk.
    const { listPurchaseQuotes } = await import('@/api/domains/purchases');
    if (signal.aborted || !canReadDiscounts.value) throw new Error('Quote view closed');
    const result = await listPurchaseQuotes({ includeFileDrafts: true });
    if (typeof result?.canApproveSpecialDiscount !== 'boolean' || !Array.isArray(result.quotes)) {
      throw new Error('Invalid quote response');
    }
    return result;
  },
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  staleTime: 60_000,
  gcTime: 0,
});
const discountItems = computed(() => {
  if (!discountGroup.value || !recentQuotes.isSuccess.value || !recentQuotes.data.value) return [];
  return recentDiscounts(recentQuotes.data.value, now.value.getTime(),
    adminHandoversBucket.value?.data?.items ?? [], sessionStore.companyId);
});
const discountDenied = computed(() => !discountAccess.value ||
  (recentQuotes.isSuccess.value && recentQuotes.data.value?.canApproveSpecialDiscount !== true) ||
  (recentQuotes.error.value instanceof ApiError && [403, 404].includes(recentQuotes.error.value.status)));

// ── 次要状态与查找进度 ──

const totalPendingActions = computed(() => {
  if (isAdmin.value
    ? !adminHealthBucket.value?.ok || !adminLookupsBucket.value?.ok || !adminHandoversBucket.value?.ok
    : !memberRemindersBucket.value?.ok || !memberHandoversBucket.value?.ok) return '—';
  if (isAdmin.value) {
    const handoverCount = adminHandoversBucket.value?.data?.total ?? 0;
    return openBreakerCount.value + (adminLookupsBucket.value?.data?.length ?? 0) + handoverCount;
  }
  const handoverCount = memberHandoversBucket.value?.data?.total ?? 0;
  return memberReminderItems.value.length + handoverCount;
});

// Member summaries do not include mailbox health. Missing data must never imply a healthy channel.
const sendingHealth = computed(() => {
  const bucket = adminHealthBucket.value;
  if (!isAdmin.value || !bucket?.ok || !Array.isArray(bucket.data?.breakers)) {
    return { value: t(isAdmin.value ? 'workbench.today.healthUnknown' : 'workbench.today.healthRestricted'), tone: 'text-ink-muted' };
  }
  if (openBreakerCount.value > 0) return { value: t('workbench.today.statusHealthBlocked'), tone: 'text-cinnabar-ink' };
  if (halfOpenBreakerCount.value > 0) return { value: t('workbench.today.statusHealthWarn'), tone: 'text-brass-ink' };
  return { value: t('workbench.today.statusHealthOk'), tone: 'text-pine-ink' };
});

const metrics = computed<Array<{ label: string; value: string | number; tone?: string }>>(() => [
  { label: isAdmin.value ? t('todayDesk.ownerMetric') : t('todayDesk.salesMetric'), value: totalPendingActions.value },
  isAdmin.value
    ? { label: t('workbench.today.metrics.sourcingRunning'), value: adminTasksBucket.value?.data?.runningRuns ?? '—' }
    : { label: t('workbench.today.metrics.memberReminders'), value: memberRemindersBucket.value?.ok ? memberReminderItems.value.length : '—' },
  { label: t('workbench.today.metrics.outreachHealth'), ...sendingHealth.value },
]);

const isLoadingPrimary = computed(() =>
  isAdmin.value ? adminSummaryQuery.isPending.value : memberSummaryQuery.isPending.value,
);

// A linked campaign opens two reads. Even on a stale cached Today route, wait
// for the first summary refresh, then leave the open panel intact on later updates.
const firstSummaryDone = ref(false);
watch([isLoadingPrimary, primaryFetching], ([pending, fetching]) => {
  if (!pending && !fetching) firstSummaryDone.value = true;
}, { immediate: true });

// Bind a decision to the request shown when the user clicks.
const rejectReason = ref('');
const rejectReasonError = ref(false);
const deciding = ref<'approve' | 'reject' | null>(null);

function refreshLookupDecisions() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.today.all });
}

function finishLookup(requestId: string) {
  const wasSelected = selected.value?.key === 'approval:' + requestId;
  const next = wasSelected ? nextLookupRow.value : undefined;
  lookupHandled.value.add(requestId);
  if (wasSelected) {
    chosen.value = next?.key ?? '';
    if (!next && mobileDetail.value) backToList();
  }
  refreshLookupDecisions();
}

function handleLookupError(err: unknown, requestId: string) {
  if (sessionStore.sessionGeneration !== ownGeneration) return;
  if (isUnknownOutcomeError(err) || (err instanceof ApiError && err.code === 'LOOKUP_EXECUTION_UNCERTAIN')) {
    lookupUncertain.value.add(requestId);
    toast.info(t('actions.unknown'));
    refreshLookupDecisions();
  } else if (err instanceof ApiError && err.status === 409) {
    toast.info(t('workbench.today.drawer.conflictToast'));
    finishLookup(requestId);
  } else {
    toast.error(t('workbench.today.drawer.actionFailed'));
  }
}

const approveLookupMutation = useMutation({
  mutationFn: (requestId: string) =>
    adminCustomersApi.approveLookupRequest(requestId, { executeNow: true }),
  onSuccess: (_res, requestId) => {
    if (sessionStore.sessionGeneration !== ownGeneration) return;
    toast.success(t('workbench.today.drawer.approveSuccess'));
    finishLookup(requestId);
  },
  onError: handleLookupError,
  onSettled: () => { deciding.value = null; },
});

const rejectLookupMutation = useMutation({
  mutationFn: ({ requestId, note }: { requestId: string; note: string }) =>
    adminCustomersApi.rejectLookupRequest(requestId, { decisionNote: note }),
  onSuccess: (_res, vars) => {
    if (sessionStore.sessionGeneration !== ownGeneration) return;
    toast.success(t('workbench.today.drawer.rejectSuccess'));
    finishLookup(vars.requestId);
  },
  onError: (err, vars) => handleLookupError(err, vars.requestId),
  onSettled: () => { deciding.value = null; },
});

function decideLookup(action: 'approve' | 'reject') {
  const item = activeLookupItem.value;
  if (!isAdmin.value || !item || deciding.value || lookupUncertain.value.has(item.id) ||
    sessionStore.sessionGeneration !== ownGeneration) return;
  const note = rejectReason.value.trim();
  if (action === 'reject' && !note) {
    rejectReasonError.value = true;
    detailPanel.value?.querySelector<HTMLInputElement>('#today-reject-reason')?.focus();
    return;
  }
  deciding.value = action;
  if (action === 'approve') approveLookupMutation.mutate(item.id);
  else rejectLookupMutation.mutate({ requestId: item.id, note });
}

// ── Member 跟进提醒完成 & 交接确认接收 ──

const completeReminderMutation = useMutation({
  mutationFn: ({ reminderId, version }: { reminderId: string; version: number }) =>
    write(`reminder:${reminderId}:${version}`, { version, status: 'done' as const },
      (body, key) => updateChatReminder(reminderId, body, key)),
  onSuccess: () => {
    if (sessionStore.sessionGeneration !== ownGeneration) return;
    toast.success(t('workbench.today.member.remindersDoneToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.member() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.all });
  },
  onError: (err) => {
    if (sessionStore.sessionGeneration !== ownGeneration) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.member() });
    toast.error(isUnknownOutcomeError(err) ? t('actions.unknown') : err instanceof ApiError ? err.message : t('workbench.today.member.remindersDoneFailed'));
  },
});

// ── 辅助展示格式化 ──

function gateSegmentClass(state: ComplianceGateState): string {
  if (state === 'pass') return 'bg-pine-accent';
  if (state === 'block') return 'bg-cinnabar-accent';
  if (state === 'warn') return 'bg-brass-metal';
  return 'bg-border-strong';
}

function gateDotClass(state: ComplianceGateState): string {
  if (state === 'pass') return 'gs-dot-pine';
  if (state === 'block') return 'gs-dot-cinnabar';
  if (state === 'warn') return 'gs-dot-brass';
  return 'gs-dot-neutral';
}

function formatLookupAction(kind: string): string {
  if (kind === 'enrich') return t('workbench.today.admin.lookupActionEnrich');
  if (kind === 'verify') return t('workbench.today.admin.lookupActionVerify');
  return kind === 'discover' ? t('workbench.today.admin.lookupActionDiscover') : t('todayDesk.request');
}

function formatMemberLookupStatus(status: string) {
  switch (status) {
    case 'REUSED_EXISTING':
      return t('workbench.today.member.lookupStatusReused');
    case 'APPROVED':
      return t('workbench.today.member.lookupStatusApproved');
    case 'VERIFIED_CLOSED':
      return t('workbench.today.member.lookupStatusClosed');
    case 'EXECUTED':
      return t('workbench.today.member.lookupStatusExecuted');
    case 'EXECUTING':
      return t('workbench.today.member.lookupStatusExecuting');
    case 'REJECTED':
      return t('workbench.today.member.lookupStatusRejected');
    case 'EXECUTION_UNCERTAIN':
      return t('workbench.today.member.lookupStatusUncertain');
    case 'PENDING_APPROVAL':
      return t('workbench.today.member.lookupStatusPending');
    default:
      return t('todayDesk.requestUnknown');
  }
}

function rowTime(iso: string) {
  const d = dayjs(iso);
  if (!d.isValid()) return '—';
  return d.isSame(now.value, 'day') ? t('todayDesk.atTime', { time: d.format('HH:mm') })
    : d.format(d.isSame(now.value, 'year') ? 'MM-DD HH:mm' : 'YYYY-MM-DD HH:mm');
}

const remindersDueToday = computed(() => memberReminderItems.value.filter(item =>
  reminderPeriod(item.dueAt, now.value) === 'today').length);
const subtitle = computed(() => {
  if (isAdmin.value) return t('todayDesk.ownerHint');
  if (!memberRemindersBucket.value?.ok) return t('todayDesk.salesHint');
  if (memberReminderItems.value.length >= 100) return t('todayDesk.remindersCapped');
  return remindersDueToday.value ? t('todayDesk.todayCount', remindersDueToday.value) : t('todayDesk.noneToday');
});

const reminderGroups = computed(() => {
  const groups = {
    earlier: { title: t('todayDesk.earlier'), rows: [] as TodayAction[] },
    today: { title: t('todayDesk.today'), rows: [] as TodayAction[] },
    later: { title: t('todayDesk.later'), rows: [] as TodayAction[] },
    undated: { title: t('todayDesk.undated'), rows: [] as TodayAction[] },
  };
  if (!isAdmin.value && showQueue('reminders')) {
    for (const item of queueRows(memberReminderItems.value)) {
      const past = Date.parse(item.dueAt) < now.value.getTime();
      groups[reminderPeriod(item.dueAt, now.value)].rows.push({
        key: 'reminder:' + item.id, kind: 'reminder', item,
        title: item.note || item.messageExcerpt || t('todayDesk.myReminder'),
        subtitle: t('todayDesk.reminderOrigin'), attention: past,
        meta: (past ? t('todayDesk.overdue') + ' · ' : '') + rowTime(item.dueAt),
      });
    }
  }
  return Object.values(groups).filter(group => group.rows.length);
});
const lookupError = computed(() => lookupLead.value ? exactLookup.isError.value : !adminLookupsBucket.value?.ok);
const chosen = ref('');
const allApprovalRows = computed<TodayAction[]>(() => {
  if (!isAdmin.value || !showQueue('approvals') || lookupError.value) return [];
  return bySubmission(pendingLookupItems.value).map(item => ({
    key: 'approval:' + item.id, kind: 'approval', item, title: formatLookupAction(item.actionKind),
    subtitle: item.companyName || t('workbench.common.unknownCompany'),
    meta: t('todayDesk.requestedAt', { time: rowTime(item.createdAt) }),
  }));
});
const approvalRows = computed(() => {
  const all = allApprovalRows.value;
  const visible = queueRows(all);
  const current = all.find(row => row.key === chosen.value);
  return current && !visible.includes(current) ? [...visible.slice(0, -1), current] : visible;
});
const lookupRows = computed<TodayAction[]>(() => {
  if (isAdmin.value || !showQueue('lookups')) return [];
  return queueRows(bySubmission(memberLookupItems.value)).map(item => ({
    key: 'lookup:' + item.id, kind: 'lookup', item, title: formatLookupAction(item.actionKind),
    subtitle: item.companyName || t('workbench.common.unknownCompany'),
    meta: formatMemberLookupStatus(item.status),
    attention: item.status === 'REJECTED' || item.status === 'EXECUTION_UNCERTAIN',
  }));
});
const handoverRows = computed<TodayAction[]>(() => {
  const page = handoverPage.value;
  if (!showQueue('handovers') || !handoverEnabled.value || !page?.enabled || (cursor.value && moreHandovers.isError.value)) return [];
  const admin = isAdmin.value && page.admin === true;
  return queueRows(page.items, 5).map(item => ({
    key: 'handover:' + item.projectId, kind: 'handover', item,
    title: (admin && item.title) || t('todayDesk.handoverMasked', { projectId: item.projectId.slice(0, 8) }),
    subtitle: t('workbench.today.admin.handoverFollowups', { count: item.followupCount }),
    attention: item.stale || item.blocked,
    meta: item.blocked ? t('todayDesk.handoverBlocked') : item.stale ? t('todayDesk.handoverChanged')
      : item.canAccept ? t('todayDesk.handoverAccept')
        : admin && item.canOffer && !item.recipientId ? t('todayDesk.handoverAssign') : t('todayDesk.handoverWaiting'),
  }));
});
const discountRows = computed<TodayAction[]>(() => queueRows(bySubmission(discountItems.value)).map(item => ({
  key: 'discount:' + item.id, kind: 'discount', item,
  title: item.projectTitle || t('todayDesk.special'),
  subtitle: (item.buyerName || t('workbench.common.unknownCompany')) + ' · ' + t('actions.revision', { number: item.revision }),
  meta: t('todayDesk.createdAt', { time: rowTime(item.createdAt) }),
})));

const rows = computed(() => [
  ...approvalRows.value, ...reminderGroups.value.flatMap(group => group.rows),
  ...handoverRows.value, ...lookupRows.value, ...discountRows.value,
]);
const selected = computed(() => chosen.value === 'skipped' ? undefined :
  rows.value.find(row => row.key === chosen.value) ?? rows.value[0]);
const activeLookupItem = computed(() => selected.value?.kind === 'approval' ? selected.value.item : null);
const nextLookupRow = computed(() => {
  const items = allApprovalRows.value.filter(row => row.kind === 'approval' && !lookupUncertain.value.has(row.item.id));
  const index = items.findIndex(row => row.key === selected.value?.key);
  const next = items[(index + 1) % items.length];
  return next?.key !== selected.value?.key ? next : undefined;
});
const detailPanel = ref<HTMLElement>();
const taskList = ref<HTMLElement>();
const wide = useMediaQuery('(min-width: 64rem)');
const mobileDetail = ref(false);
let lastTrigger: HTMLElement | null = null;
function pick(row: TodayAction, event: MouseEvent) {
  chosen.value = row.key;
  if (wide.value) return;
  lastTrigger = event.currentTarget as HTMLElement;
  showMobileDetail();
}
function showMobileDetail() {
  mobileDetail.value = true;
  void nextTick(() => {
    detailPanel.value?.focus({ preventScroll: true });
    detailPanel.value?.scrollIntoView({ block: 'start' });
  });
}
function backToList() {
  mobileDetail.value = false;
  void nextTick(() => {
    const target = lastTrigger?.isConnected ? lastTrigger : taskList.value;
    target?.focus();
  });
}
watch([currentQueue, lookupLead, cursor], () => {
  chosen.value = '';
  mobileDetail.value = false;
});
watch(wide, value => { if (value) mobileDetail.value = false; });
watch(selected, row => {
  if (mobileDetail.value && !row) backToList();
});
watch(activeLookupItem, (item, previous) => {
  if (item?.id === previous?.id) return;
  rejectReason.value = '';
  rejectReasonError.value = false;
});
watch(track, () => { mobileDetail.value = false; });

const openedLead = ref<string>();
watch(lookupLead, () => { openedLead.value = undefined; });
watch([lookupLead, exactLookup.isSuccess, exactLookup.isFetching, pendingLookupItems], ([id, ok, fetching, matches]) => {
  if (!isAdmin.value || !id || !ok || fetching || openedLead.value === id) return;
  openedLead.value = id;
  if (matches.length !== 1 || !matches[0]) return;
  track.value = 'queue';
  chosen.value = 'approval:' + matches[0].id;
  if (!wide.value) void nextTick(() => showMobileDetail());
}, { immediate: true });

const lookupDock = computed<DockAction[]>(() => {
  const item = activeLookupItem.value;
  const busy = deciding.value !== null;
  const locked = !item || lookupUncertain.value.has(item.id);
  return [
    { id: 'skip', label: t('workbench.today.drawer.skipNext'), icon: 'chevronRight', disabled: busy,
      handler: () => {
        chosen.value = nextLookupRow.value?.key ?? rows.value.find(row => row.kind !== 'approval')?.key ?? 'skipped';
        if (chosen.value === 'skipped' && mobileDetail.value) backToList();
      } },
    { id: 'reject', label: t('workbench.today.admin.lookupReject'), icon: 'x', disabled: busy || locked,
      busy: deciding.value === 'reject', handler: () => decideLookup('reject') },
    { id: 'approve', label: t(item?.requiresPaidExecution ? 'actions.paidConfirm' : 'workbench.today.admin.lookupApprove'),
      icon: 'check', primary: true, disabled: busy || locked, busy: deciding.value === 'approve', handler: () => decideLookup('approve') },
  ];
});
const missingSummary = computed(() => primaryFailed.value || (isAdmin.value
  ? !adminHealthBucket.value?.ok || !Array.isArray(adminHealthBucket.value?.data?.breakers) || !adminTasksBucket.value?.ok
    || !adminLookupsBucket.value?.ok || !adminHandoversBucket.value?.ok
  : !memberRemindersBucket.value?.ok || !memberHandoversBucket.value?.ok || !memberLookupsBucket.value?.ok));

const statusWarning = computed(() => missingSummary.value || (isAdmin.value && activeBreakers.value.length > 0));
const missingQueue = computed(() => missingSummary.value || moreHandovers.isError.value ||
  (isAdmin.value && (lookupError.value || (canProbePurchaseMode.value && purchaseModeQuery.isError.value) ||
    (discountGroup.value && (recentQuotes.isError.value || discountDenied.value)) ||
    (currentQueue.value === 'discounts' && discountDenied.value))));
const refreshingQueue = ref(false);
const allClear = computed(() => !refreshingQueue.value && currentQueue.value === 'all' && !lookupLead.value &&
  !isLoadingPrimary.value && !missingQueue.value && rows.value.length === 0 &&
  (!isAdmin.value || ((!canProbePurchaseMode.value || (purchaseModeQuery.isSuccess.value && !purchaseModeQuery.isFetching.value)) &&
    (!discountAccess.value || (recentQuotes.isSuccess.value && recentQuotes.data.value?.canApproveSpecialDiscount === true)))));

const refreshing = computed(() => refreshingQueue.value || primaryFetching.value || recentQuotes.isFetching.value || exactLookup.isFetching.value);
async function handleRefreshToday() {
  if (refreshing.value || sessionStore.sessionGeneration !== ownGeneration) return;
  refreshingQueue.value = true;
  try {
    if (discountGroup.value) void queryClient.invalidateQueries({ queryKey: quoteKey, refetchType: 'none' });
    const result = isAdmin.value ? await adminSummaryQuery.refetch() : await memberSummaryQuery.refetch();
    if (sessionStore.sessionGeneration !== ownGeneration) return;
    if (lookupLead.value && isAdmin.value && (await exactLookup.refetch({ cancelRefetch: false })).isError) {
      toast.info(t('actions.unavailable'));
      return;
    }
    await nextTick();
    if (canReadDiscounts.value && recentQuotes.isFetching.value) {
      await recentQuotes.refetch({ cancelRefetch: false });
    }
    if (sessionStore.sessionGeneration !== ownGeneration) return;
    if (result.isError || !result.data || (canReadDiscounts.value && recentQuotes.isError.value) || Object.values(result.data).some(value =>
      value && typeof value === 'object' && 'ok' in value && !value.ok)) {
      toast.info(t('actions.unavailable'));
    } else {
      toast.success(t('actions.updated'));
    }
  } finally {
    refreshingQueue.value = false;
  }
}
</script>

<template>
  <section class="min-w-0 bg-surface" data-gs="today-view">
    <header class="flex min-h-[50px] flex-wrap items-center gap-x-6 gap-y-2 border-b border-border-subtle px-4 pt-2 sm:px-6 lg:pt-0" data-gs="today-header">
      <h1 class="flex items-center gap-2 whitespace-nowrap text-base font-semibold tracking-tight text-ink-primary">
        <GainIcon name="today" :size="17" class="text-ink-secondary" />
        {{ t('todayDesk.pageTitle') }}
      </h1>
      <UiTabs v-model="track" variant="underline" :items="tracks" class="order-last w-full lg:order-0 lg:w-auto" />
      <div v-if="isAdmin && !isLoadingPrimary" class="flex w-full flex-wrap items-center justify-start gap-2 text-xs sm:ml-auto sm:w-auto sm:justify-end">
        <button v-if="adminTasksBucket?.ok && typeof adminTasksBucket.data?.runningRuns === 'number'" type="button" class="status-pill bg-brand-tint text-brand-ink" @click="track = 'running'">
          <GainIcon name="sourcing" :size="13" />{{ t('todayDesk.runningCount', { count: adminTasksBucket.data.runningRuns }) }}
        </button>
        <button v-if="adminHealthBucket?.ok" type="button" data-gs="today-health-attention" class="status-pill bg-surface-subtle" :class="sendingHealth.tone" @click="track = 'running'">
          <GainIcon name="shield" :size="13" />{{ activeBreakers.length ? t('todayDesk.protectedCount', { count: activeBreakers.length }) : sendingHealth.value }}
        </button>
      </div>
    </header>

    <article
      v-if="isDayZero"
      class="mx-4 my-5 overflow-hidden rounded-lg border border-border-subtle bg-surface-subtle sm:mx-6"
      data-gs="today-day0-onboarding"
    >
      <div class="grid grid-cols-1 items-center lg:grid-cols-12">
        <div class="space-y-4 p-6 sm:p-8 lg:col-span-7">
          <div class="space-y-1.5">
            <h2 class="font-display text-[21px] leading-snug font-semibold tracking-[-0.025em] text-ink-primary sm:text-[23px]">
              {{ t('workbench.today.onboarding.title') }}
            </h2>
            <p class="max-w-xl text-sm leading-relaxed text-ink-secondary">
              {{ t('workbench.today.onboarding.desc') }}
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2.5 pt-1">
            <UiButton
              variant="primary"
              size="md"
              data-gs="today-day0-catalog-cta"
              @click="router.push(ROUTES.CATALOG)"
            >
              {{ t('workbench.today.onboarding.primaryCta') }}
              <ArrowRight class="size-4" />
            </UiButton>
            <UiButton
              variant="outline"
              size="md"
              data-gs="today-day0-customers-cta"
              @click="router.push(ROUTES.CUSTOMERS)"
            >
              {{ t('workbench.today.onboarding.secondaryCta') }}
            </UiButton>
          </div>
        </div>

        <div class="flex items-center justify-center bg-tray-warm/65 px-6 py-6 lg:col-span-5">
          <img :src="atelierMedia.emptyOnboardingAtelier" alt="" class="w-full max-w-xs rounded-lg mix-blend-multiply dark:mix-blend-normal" />
        </div>
      </div>
    </article>

    <div v-show="track === 'queue'">
      <div class="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-subtle px-4 py-1 sm:px-6" :class="{ 'hidden lg:flex': mobileDetail }">
        <UiDropdown :items="queueOptions">
          <UiButton size="xs" variant="outline" :aria-label="t('todayDesk.filter')" data-gs="today-filter">
            <ListFilter class="size-3.5" aria-hidden="true" />
            {{ queueTabs.find(tab => tab.value === currentQueue)?.label }}
            <ChevronDown class="size-3" aria-hidden="true" />
          </UiButton>
        </UiDropdown>
        <UiDropdown v-if="isAdmin || currentQueue === 'lookups'" :items="sortOptions">
          <UiButton size="xs" variant="outline">
            <GainIcon name="sort" :size="14" />
            {{ t(newestFirst ? 'todayDesk.newest' : 'todayDesk.oldest') }}
            <ChevronDown class="size-3" aria-hidden="true" />
          </UiButton>
        </UiDropdown>
        <UiButton size="xs" variant="ghost" :aria-label="t('workbench.common.refresh')"
          :loading="refreshing" data-gs="today-refresh-btn" @click="handleRefreshToday">
          <RefreshCw class="size-3.5" aria-hidden="true" />
        </UiButton>
        <time class="ml-auto text-xs text-ink-secondary">{{ formattedTodayDate }}</time>
      </div>
      <div class="grid min-w-0 lg:grid-cols-[minmax(320px,38%)_minmax(0,1fr)]" :data-gs="isAdmin ? 'today-admin-grid' : 'today-member-grid'">
        <div ref="taskList" tabindex="-1" class="task-list min-w-0 space-y-4 px-4 py-4 outline-none sm:px-6 lg:border-r lg:border-border-subtle"
          :class="{ 'hidden lg:block': mobileDetail, 'lg:col-span-2': allClear }">
          <h2 v-if="!allClear" class="task-heading flex items-center gap-2">
            {{ currentQueue === 'all' ? t(isAdmin ? 'todayDesk.decisions' : 'todayDesk.salesTitle') : queueTabs.find(tab => tab.value === currentQueue)?.label }}
            <span v-if="rows.length" class="rounded-md border border-border-subtle px-1.5 text-xs gs-tabular">{{ rows.length }}</span>
          </h2>
          <p v-if="!isAdmin && !allClear" class="text-xs text-ink-secondary">{{ subtitle }}</p>
          <div v-if="allClear" class="grid justify-items-center gap-3 py-12 text-center">
            <VisualPrismArt variant="all-clear" class="size-48" />
            <h2 class="text-2xl font-semibold tracking-tight text-ink-primary">{{ t('todayDesk.allClear') }}</h2>
            <p class="max-w-md text-sm text-ink-secondary">{{ t('todayDesk.allClearHint') }}</p>
            <div class="mt-2 flex flex-wrap justify-center gap-2">
              <UiButton v-if="isAdmin" variant="primary" @click="router.push(ROUTES.SOURCING)">{{ t('workbench.today.ctaStartSourcing') }}</UiButton>
              <UiButton v-else variant="primary" @click="router.push(ROUTES.CUSTOMERS)">{{ t('workbench.common.goToCustomers') }}</UiButton>
              <UiButton variant="outline" @click="router.push(ROUTES.INBOX)">{{ t('workbench.common.goToInbox') }}</UiButton>
            </div>
          </div>

        <div v-else-if="isLoadingPrimary" class="space-y-3" role="status">
          <span class="sr-only">{{ t('common.loading') }}</span>
          <div v-for="n in 3" :key="n" class="h-[72px] rounded-lg bg-surface-subtle" />
        </div>
        <div v-else-if="primaryFailed" class="task-alert" role="alert">
          {{ t('todayDesk.statusMissing') }}
          <UiButton variant="outline" size="xs" @click="handleRefreshToday">{{ t('workbench.common.retry') }}</UiButton>
        </div>
        <template v-else>
          <section v-if="isAdmin && showQueue('approvals')" data-gs="today-card-lookups">
            <div v-if="lookupLead" class="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
              <span>{{ t('actions.selectedBuyer') }}</span>
              <UiButton size="xs" variant="ghost" @click="selectQueue('approvals')">{{ t('actions.allRequests') }}</UiButton>
            </div>
            <p v-if="lookupLead && exactLookup.isPending.value" role="status" class="task-empty">{{ t('common.loading') }}</p>
            <div v-else-if="lookupError" class="task-alert" role="alert">
              <span>{{ t('workbench.common.loadFailed') }} · {{ t('workbench.common.loadFailedHint') }}</span>
              <UiButton variant="outline" size="xs" @click="handleRefreshToday">{{ t('workbench.common.retry') }}</UiButton>
            </div>
            <div v-else-if="!approvalRows.length && (currentQueue !== 'all' || !rows.length)" class="task-empty" data-gs="today-lookups-empty">
              <p>{{ lookupLead ? t('actions.queueChanged') : t('workbench.today.admin.lookupEmptyTitle') }}</p>
              <p v-if="!lookupLead" class="text-xs">{{ t('workbench.today.admin.lookupEmptyHint') }}</p>
              <UiButton variant="ghost" size="xs" @click="router.push(lookupLead ? routeBuilders.customerLead(lookupLead) : ROUTES.CUSTOMERS)">
                {{ t('workbench.common.goToCustomers') }} <ArrowUpRight class="size-3.5" aria-hidden="true" />
              </UiButton>
            </div>
            <TodayActionRow v-for="row in approvalRows" :key="row.key" :row="row" :selected="selected?.key === row.key"
              @click="pick(row, $event)" />
            <UiButton v-if="currentQueue === 'all' && pendingLookupItems.length > 6" size="xs" variant="ghost" class="mt-2" @click="selectQueue('approvals')">
              {{ t('actions.allRequests') }}
            </UiButton>
            <p v-if="currentQueue === 'approvals' && pendingLookupItems.length >= 100" class="mt-2 text-xs text-ink-muted">{{ t('actions.moreLookups') }}</p>
          </section>

          <section v-if="!isAdmin && showQueue('reminders')" data-gs="today-member-reminders">
            <div v-if="!memberRemindersBucket?.ok" class="task-alert" role="alert">
              {{ t('workbench.common.loadFailed') }}
              <UiButton variant="outline" size="xs" @click="handleRefreshToday">{{ t('workbench.common.retry') }}</UiButton>
            </div>
            <div v-else-if="!memberReminderItems.length" class="task-empty">
              <p>{{ t('todayDesk.reminderEmpty') }}</p>
              <p class="text-xs">{{ t('workbench.today.member.remindersEmptyHint') }}</p>
              <UiButton variant="ghost" size="xs" @click="router.push(ROUTES.INBOX)">
                {{ t('workbench.common.goToInbox') }} <ArrowUpRight class="size-3.5" aria-hidden="true" />
              </UiButton>
            </div>
            <div v-for="(group, index) in reminderGroups" :key="group.title" :class="{ 'mt-6': index > 0 }">
              <h3 v-if="index > 0 || currentQueue !== 'all'" class="task-heading mb-2">{{ group.title }}</h3>
              <TodayActionRow v-for="row in group.rows" :key="row.key" :row="row" :selected="selected?.key === row.key"
                @click="pick(row, $event)" />
            </div>
            <UiButton v-if="currentQueue === 'all' && memberReminderItems.length > 6" size="xs" variant="ghost" class="mt-2" @click="selectQueue('reminders')">
              {{ t('actions.allReminders') }}
            </UiButton>
            <p v-if="currentQueue === 'reminders' && memberReminderItems.length >= 100" class="mt-2 text-xs text-ink-muted">{{ t('todayDesk.reminderLimit') }}</p>
          </section>

          <section v-if="showQueue('handovers') && showHandovers && (currentQueue === 'handovers' || handoverRows.length || !handovers?.ok)"
            :data-gs="isAdmin ? 'today-card-handovers' : 'today-member-handovers'">
            <h3 v-if="currentQueue === 'all'" class="task-heading mb-2">{{ t('todayDesk.handovers') }}</h3>
            <div v-if="!handovers?.ok || (cursor && moreHandovers.isError.value)" class="task-alert" role="alert">
              <span>{{ t('workbench.common.loadFailed') }}</span>
              <UiButton variant="outline" size="xs" @click="cursor ? moreHandovers.refetch() : handleRefreshToday()">{{ t('workbench.common.retry') }}</UiButton>
            </div>
            <p v-else-if="cursor && moreHandovers.isFetching.value" class="task-empty" role="status">{{ t('actions.loading') }}</p>
            <p v-else-if="!handoverRows.length" class="task-empty">
              {{ isAdmin ? t('workbench.today.admin.handoverEmptyTitle') : t('workbench.today.member.handoverEmptyTitle') }}
            </p>
            <TodayActionRow v-for="row in handoverRows" :key="row.key" :row="row" :selected="selected?.key === row.key"
              @click="pick(row, $event)" />
            <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
              <UiButton variant="ghost" size="xs" @click="router.push(ROUTES.PURCHASES)">
                {{ t('todayDesk.openPurchases') }} <ArrowUpRight class="size-3.5" aria-hidden="true" />
              </UiButton>
              <UiButton v-if="currentQueue === 'all' && handovers?.data && handovers.data.total > handoverRows.length"
                size="xs" variant="ghost" @click="selectQueue('handovers')">
                {{ t('actions.all', { count: handovers.data.total }) }}
              </UiButton>
              <div v-if="currentQueue === 'handovers' && (cursor || handoverPage?.nextCursor)" class="flex items-center gap-2">
                <UiButton variant="ghost" size="xs" :disabled="!cursor || moreHandovers.isFetching.value" @click="cursors.pop()">{{ t('actions.prev') }}</UiButton>
                <UiButton variant="outline" size="xs" :disabled="!handoverPage?.nextCursor || moreHandovers.isFetching.value || moreHandovers.isError.value"
                  @click="handoverPage?.nextCursor && cursors.push(handoverPage.nextCursor)">{{ t('actions.next') }}</UiButton>
              </div>
            </div>
          </section>

          <section v-if="!isAdmin && showQueue('lookups')" data-gs="today-member-lookups">
            <h3 v-if="currentQueue === 'all'" class="task-heading mb-2">{{ t('todayDesk.requests') }}</h3>
            <div v-if="!memberLookupsBucket?.ok" class="task-alert" role="alert">
              {{ t('workbench.common.loadFailed') }}
              <UiButton variant="outline" size="xs" @click="handleRefreshToday">{{ t('workbench.common.retry') }}</UiButton>
            </div>
            <div v-else-if="!lookupRows.length" class="task-empty">
              <p>{{ t('workbench.today.member.myLookupsEmptyTitle') }}</p>
              <p class="text-xs">{{ t('workbench.today.member.myLookupsEmptyHint') }}</p>
            </div>
            <TodayActionRow v-for="row in lookupRows" :key="row.key" :row="row" :selected="selected?.key === row.key"
              @click="pick(row, $event)" />
            <UiButton v-if="currentQueue === 'all' && memberLookupItems.length > 6" size="xs" variant="ghost" class="mt-2" @click="selectQueue('lookups')">
              {{ t('actions.allRequests') }}
            </UiButton>
            <p v-if="currentQueue === 'lookups' && memberLookupItems.length >= 50" class="mt-2 text-xs text-ink-muted">{{ t('actions.moreLookups') }}</p>
          </section>

          <section v-if="isAdmin && (discountGroup || currentQueue === 'discounts' || (showQueue('discounts') && canProbePurchaseMode && purchaseModeQuery.isError.value))" ref="discountSection" data-gs="today-discounts">
            <h3 v-if="currentQueue === 'all'" class="task-heading mb-2">{{ t('todayDesk.recent') }}</h3>
            <p v-if="canProbePurchaseMode && purchaseModeQuery.isFetching.value" role="status" class="task-empty">{{ t('todayDesk.recentLoading') }}</p>
            <div v-else-if="canProbePurchaseMode && purchaseModeQuery.isError.value" class="task-alert" role="alert">
              {{ t('todayDesk.recentError') }}
              <UiButton variant="outline" size="xs" @click="purchaseModeQuery.refetch()">{{ t('workbench.common.retry') }}</UiButton>
            </div>
            <p v-else-if="discountDenied" role="status" class="task-empty">{{ t('todayDesk.recentUnavailable') }}</p>
            <div v-else-if="recentQuotes.isError.value" class="task-alert" role="alert">
              <span>{{ t('todayDesk.recentError') }}</span>
              <UiButton variant="outline" size="xs" :disabled="!canReadDiscounts" @click="canReadDiscounts && recentQuotes.refetch()">
                {{ t('workbench.common.retry') }}
              </UiButton>
            </div>
            <p v-else-if="recentQuotes.isFetching.value && !recentQuotes.data.value" class="task-empty" role="status">{{ t('todayDesk.recentLoading') }}</p>
            <UiButton v-else-if="recentQuotes.isPending.value" size="sm" variant="outline"
              :disabled="!canReadDiscounts" @click="canReadDiscounts && recentQuotes.refetch()">{{ t('todayDesk.recentLoad') }}</UiButton>
            <p v-else-if="!discountRows.length" class="task-empty">{{ t('todayDesk.recentEmpty') }}</p>
            <TodayActionRow v-for="row in discountRows" :key="row.key" :row="row" :selected="selected?.key === row.key"
              @click="pick(row, $event)" />
            <p class="mt-2 text-xs leading-relaxed text-ink-muted">{{ t('todayDesk.recentScope') }}</p>
            <UiButton v-if="currentQueue === 'all' && discountItems.length > 6" size="xs" variant="ghost" class="mt-2" @click="selectQueue('discounts')">
              {{ t('workbench.common.viewAll') }} <ArrowRight class="size-3.5" aria-hidden="true" />
            </UiButton>
          </section>

          <section v-if="currentQueue === 'all'">
            <h3 class="task-heading mb-2">{{ isAdmin ? t('todayDesk.team') : t('todayDesk.reminderHelp') }}</h3>
            <button type="button" class="task-link" @click="router.push(isAdmin ? ROUTES.PURCHASES : ROUTES.INBOX)">
              <span class="grid size-[35px] shrink-0 place-items-center rounded-[11px]"
                :class="isAdmin ? 'bg-maritime-bg text-maritime-ink' : 'bg-surface-subtle text-ink-muted'">
                <UsersRound v-if="isAdmin" class="size-[18px]" aria-hidden="true" />
                <CalendarClock v-else class="size-[18px]" aria-hidden="true" />
              </span>
              <span class="min-w-0 flex-1">
                <span class="block text-sm font-semibold text-ink-primary">{{ isAdmin ? t('todayDesk.teamTitle') : t('todayDesk.reminderHelpTitle') }}</span>
                <span class="mt-1 block text-xs text-ink-muted">{{ isAdmin ? t('todayDesk.teamHint') : t('todayDesk.reminderHelpHint') }}</span>
              </span>
              <ChevronRight class="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
            </button>
          </section>
          <UiButton v-else variant="ghost" size="sm" @click="selectQueue('all')">
            <ArrowLeft class="size-4" aria-hidden="true" /> {{ t('todayDesk.back') }}
          </UiButton>
        </template>
      </div>

      <aside id="today-task-detail" ref="detailPanel" tabindex="-1"
        v-if="!allClear" class="task-detail min-w-0 flex-col bg-surface p-5 outline-none sm:p-7 lg:min-h-[calc(100dvh-9rem)]"
        :class="mobileDetail ? 'flex' : 'hidden lg:flex'" :aria-labelledby="selected ? 'today-detail-title' : undefined"
        data-gs="today-task-detail">
        <UiButton v-if="mobileDetail" class="mb-4" size="sm" variant="ghost" @click="backToList">
          <ArrowLeft class="size-4" aria-hidden="true" /> {{ t('todayDesk.back') }}
        </UiButton>
        <template v-if="activeLookupItem && selected && !primaryFailed">
          <article class="min-w-0 grow space-y-6" data-gs="today-approval-detail">
            <div class="flex flex-wrap items-center gap-3">
              <CompanyDualBadge :stable-id="activeLookupItem.canonicalCompanyId" :name="selected.subtitle" pin-icon="sourcing" />
              <div class="min-w-0 grow">
                <h2 id="today-detail-title" class="wrap-anywhere text-2xl font-semibold tracking-tight text-ink-primary">{{ selected.subtitle }}</h2>
                <p class="mt-1 text-xs text-ink-secondary">{{ selected.meta }}</p>
              </div>
              <UiButton variant="ghost" size="sm" :disabled="!!deciding"
                @click="router.push({ path: routeBuilders.customerCompany(activeLookupItem.canonicalCompanyId), query: { leadId: activeLookupItem.leadId, fromToday: 'approvals' } })">
                {{ t('workbench.detail.openFullPage') }} <GainIcon name="arrowUpRight" :size="14" />
              </UiButton>
            </div>
            <h3 class="font-semibold text-ink-primary">{{ selected.title }}</h3>
            <section class="space-y-2">
              <h3 class="text-sm font-semibold text-ink-primary">{{ t('workbench.today.drawer.requesterNote') }}</h3>
              <p class="wrap-anywhere rounded-lg border border-brand-border bg-brand-tint px-4 py-3 text-sm leading-6 whitespace-pre-wrap text-ink-primary">
                {{ activeLookupItem.note || t('workbench.today.drawer.noNote') }}
              </p>
            </section>
            <section class="space-y-2">
              <h3 class="text-sm font-semibold text-ink-primary">{{ t('todayDesk.scopeTitle') }}</h3>
              <div class="flex flex-wrap gap-2 text-xs">
                <span v-if="activeLookupItem.requiresPaidExecution" class="status-pill bg-brass-bg text-brass-ink">{{ t('todayDesk.paidLookup') }}</span>
                <span v-else class="status-pill bg-surface-subtle text-ink-secondary">{{ t(activeLookupItem.actionKind === 'verify' ? 'todayDesk.verifyExisting' : 'todayDesk.reuseLookup') }}</span>
                <span class="status-pill bg-pine-bg text-pine-ink"><GainIcon name="shield" :size="14" />{{ t('todayDesk.lookupGuardrail') }}</span>
                <span v-if="activeLookupItem.reusedCount > 0" class="status-pill bg-surface-subtle text-ink-secondary">{{ t('todayDesk.reused', activeLookupItem.reusedCount) }}</span>
              </div>
              <p v-if="activeLookupItem.requiresPaidExecution" class="text-xs text-ink-secondary">{{ t('todayDesk.paidHint') }}</p>
            </section>
            <p v-if="lookupUncertain.has(activeLookupItem.id)" role="status" class="task-alert">{{ t('todayDesk.reviewResult') }}</p>
            <div v-else class="space-y-2">
              <label class="block text-sm font-semibold text-ink-primary" for="today-reject-reason">{{ t('workbench.today.drawer.rejectReasonLabel') }}</label>
              <UiInput id="today-reject-reason" v-model="rejectReason" :invalid="rejectReasonError" :disabled="!!deciding" :maxlength="500"
                :aria-describedby="rejectReasonError ? 'today-reject-error' : undefined"
                :placeholder="t('workbench.today.drawer.rejectReasonPlaceholder')" data-gs="today-reject-reason-input"
                @input="rejectReasonError = false" />
              <p v-if="rejectReasonError" id="today-reject-error" role="alert" class="text-xs text-cinnabar-ink">{{ t('workbench.today.drawer.rejectReasonRequired') }}</p>
            </div>
            <section v-if="nextLookupRow" class="space-y-2">
              <h3 class="text-sm font-semibold text-ink-primary">{{ t('todayDesk.nextRequest') }}</h3>
              <TodayActionRow :row="nextLookupRow" :selected="false" preview @click="pick(nextLookupRow, $event)" />
            </section>
          </article>
          <FloatingCommandDock class="mt-8 self-center" :actions="lookupDock" :label="t('todayDesk.decisionTab')" data-gs="today-approval-dock" />
        </template>
        <TodayDetails v-else-if="selected && !primaryFailed" :row="selected" :handovers="handoverPage"
          :completing="completeReminderMutation.isPending.value"
          @done="rem => completeReminderMutation.mutate({ reminderId: rem.id, version: rem.version })"
          @reload-handovers="cursors = []" @refresh="handleRefreshToday" />
        <div v-else-if="isLoadingPrimary || exactLookup.isFetching.value || recentQuotes.isFetching.value || moreHandovers.isFetching.value"
          class="space-y-5" role="status">
          <span class="sr-only">{{ t('common.loading') }}</span>
          <div class="h-5 w-24 rounded bg-surface-subtle" />
          <div class="h-7 w-4/5 rounded bg-surface-subtle" />
          <div class="h-24 rounded bg-surface-subtle" />
        </div>
        <div v-else class="space-y-4">
          <h2 class="font-display text-lg font-semibold text-ink-primary">
            {{ missingQueue ? t('todayDesk.statusMissing') : t('todayDesk.noSelection') }}
          </h2>
          <p v-if="!missingQueue" class="text-sm leading-relaxed text-ink-secondary">
            {{ isAdmin ? t('todayDesk.ownerNext') : t('todayDesk.salesNext') }}
          </p>
          <UiButton v-if="isAdmin" variant="primary" @click="router.push(ROUTES.SOURCING)">{{ t('workbench.today.ctaStartSourcing') }}</UiButton>
          <UiButton v-else variant="outline" @click="router.push(ROUTES.INBOX)">{{ t('workbench.common.goToInbox') }}</UiButton>
        </div>
      </aside>
      </div>
    </div>

    <section v-if="track === 'running'" class="mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-6" data-gs="today-posture-strip">
      <h2 class="text-2xl font-semibold tracking-tight text-ink-primary">{{ t(isAdmin ? 'todayDesk.runningTab' : 'todayDesk.status') }}</h2>
      <p v-if="statusWarning && !isLoadingPrimary" class="text-sm text-brass-ink">{{ t('todayDesk.statusWarning') }}</p>
      <details class="text-ink-secondary">
        <summary class="cursor-pointer text-sm font-medium">{{ t('todayDesk.workspaceDetails') }}</summary>
        <p class="mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-ink-muted">
          <span class="font-medium text-ink-secondary">{{ workspaceName }}</span>
          <span class="hidden sm:inline" aria-hidden="true">·</span>
          <span>
            {{ isAdmin ? t('workbench.common.adminRole') : t('workbench.common.memberRole') }}
          </span>
          <span class="hidden sm:inline" aria-hidden="true">·</span>
          <span>{{ greetingText }}</span>
          <span class="hidden sm:inline" aria-hidden="true">·</span>
          <span class="inline-flex items-center gap-1.5 text-ink-secondary">
            <span
              class="gs-dot"
              :class="
                realtimeStore.health === 'connected'
                  ? 'gs-dot-pine gs-dot-pulse'
                  : realtimeStore.health === 'reconnecting'
                    ? 'gs-dot-brass gs-dot-pulse'
                    : realtimeStore.health === 'degraded'
                      ? 'gs-dot-brass'
                      : realtimeStore.health === 'maintenance'
                        ? 'gs-dot-cinnabar'
                        : 'gs-dot-neutral'
              "
            />
            {{
              realtimeStore.health === 'connected'
                ? t('shell.realtime.connected')
                : realtimeStore.health === 'reconnecting'
                  ? t('shell.realtime.reconnecting')
                  : realtimeStore.health === 'degraded'
                    ? t('shell.realtime.degraded')
                    : realtimeStore.health === 'maintenance'
                      ? t('shell.realtime.maintenance')
                      : t('shell.realtime.idle')
            }}
          </span>
          <template v-if="unreadNotificationsCount > 0">
            <span class="hidden sm:inline" aria-hidden="true">·</span>
            <span class="gs-tabular font-medium text-brand-ink">
              {{ t('workbench.today.statusUnread', { count: unreadNotificationsCount }) }}
            </span>
          </template>
        </p>
      </details>

        <dl class="my-5 flex flex-wrap gap-x-8 gap-y-3 border-y border-border-subtle py-4">
          <div v-for="metric in metrics" :key="metric.label" class="flex flex-wrap items-center gap-2">
            <dt class="text-xs text-ink-muted">{{ metric.label }}</dt>
            <dd class="gs-tabular text-sm font-semibold" :class="metric.tone || 'text-ink-primary'">
              {{ isLoadingPrimary ? '—' : metric.value }}
            </dd>
          </div>
        </dl>
        <div v-if="isAdmin" class="grid min-w-0 gap-8 md:grid-cols-2">
          <!-- 小节 1：发信健康与 6 重合规门禁 -->
          <section
            class="min-w-0 space-y-4 rounded-xl border border-border-subtle p-4 sm:p-5"
            data-gs="today-card-health"
          >
            <div class="flex items-center justify-between gap-2">
              <h2 class="font-display text-[16px] font-semibold text-ink-primary">
                {{ t('workbench.today.admin.sideRailHealthHeading') }}
              </h2>
              <UiButton
                variant="ghost"
                size="xs"
                class="text-ink-muted hover:text-ink-primary"
                data-gs="today-health-settings-link"
                @click="router.push({ path: ROUTES.SETTINGS_CHANNELS, query: { tab: 'domains' } })"
              >
                {{ t('workbench.common.viewAll') }}
                <ArrowUpRight class="size-3.5" />
              </UiButton>
            </div>

            <div v-if="isLoadingPrimary" class="space-y-3">
              <div class="h-2 rounded-full bg-surface-subtle" />
              <div class="h-16 rounded-lg bg-surface-subtle" />
            </div>

            <div
              v-else-if="!adminHealthBucket?.ok || !Array.isArray(adminHealthBucket.data?.breakers)"
              class="flex items-center justify-between gap-3 text-xs text-ink-secondary"
            >
              <span>{{ t('workbench.common.loadFailed') }}</span>
              <UiButton variant="outline" size="xs" @click="handleRefreshToday">
                {{ t('workbench.common.retry') }}
              </UiButton>
            </div>

            <template v-else>
              <details class="space-y-3 text-ink-secondary">
                <summary class="cursor-pointer text-xs font-medium">{{ t('todayDesk.safetyDetails') }}</summary>
                <div class="grid grid-cols-6 gap-1.5" data-gs="today-compliance-strip">
                  <div
                    v-for="gate in complianceGates"
                    :key="gate.id"
                    class="h-1.5 rounded-full transition-colors duration-150"
                    :class="gateSegmentClass(gate.state)"
                    :title="`${t(gate.titleKey)} · ${t(gate.descKey)}`"
                  />
                </div>

                <!-- 2 列克制对勾 / 状态微圆点清单 -->
                <ul class="grid grid-cols-2 gap-x-3 gap-y-2.5 text-xs text-ink-secondary">
                  <li
                    v-for="gate in complianceGates"
                    :key="gate.id"
                    class="flex items-center gap-2"
                    :title="t(gate.descKey)"
                  >
                    <Check
                      v-if="gate.state === 'pass'"
                      class="size-3.5 shrink-0 text-pine-accent"
                      aria-hidden="true"
                    />
                    <span v-else class="gs-dot" :class="gateDotClass(gate.state)" />
                    <span>{{ t(gate.shortKey) }}</span>
                  </li>
                </ul>
              </details>

              <!-- 通道健康摘要或熔断提示 -->
              <div class="border-t border-border-subtle pt-3.5 text-xs">
                <p
                  v-if="activeBreakers.length === 0"
                  class="flex items-center gap-2 text-ink-secondary"
                >
                  <span class="gs-dot gs-dot-pine" />
                  <span>{{ t('workbench.today.admin.healthAllGreen') }}</span>
                </p>

                <ul v-else class="space-y-2">
                  <li
                    v-for="breaker in activeBreakers"
                    :key="`${breaker.scope}:${breaker.scopeRef}`"
                    class="flex items-start gap-2 rounded-lg border border-cinnabar-border bg-cinnabar-bg px-3 py-2 text-cinnabar-ink"
                  >
                    <span class="gs-dot gs-dot-cinnabar mt-1.5" />
                    <div class="min-w-0">
                      <p class="font-medium">{{ t(breaker.state === 'OPEN' ? 'todayDesk.channelPaused' : 'todayDesk.channelChecking') }}</p>
                      <p v-if="breaker.scopeRef.includes('.')" class="wrap-anywhere text-xs opacity-85">{{ breaker.scopeRef }}</p>
                      <details v-else class="mt-1 text-xs">
                        <summary class="cursor-pointer">{{ t('todayDesk.channelDetails') }}</summary>
                        <p class="mt-1 wrap-anywhere">{{ breaker.scopeRef }}</p>
                      </details>
                    </div>
                  </li>
                </ul>
              </div>
            </template>
          </section>

          <!-- 小节 2：寻源引擎态势（3 列微数字 + 后台策略预检） -->
          <section
            class="min-w-0 space-y-4 rounded-xl border border-border-subtle p-4 sm:p-5"
            data-gs="today-card-sourcing"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <IridescentBadge icon="sourcing" :size="32" />
                <h2 class="font-display text-[15px] font-semibold text-ink-primary">
                  {{ t('workbench.today.admin.sideRailSourcingHeading') }}
                </h2>
              </div>
              <UiButton
                variant="ghost"
                size="xs"
                class="text-ink-muted hover:text-ink-primary"
                data-gs="today-sourcing-link"
                @click="router.push(ROUTES.SOURCING)"
              >
                {{ t('workbench.today.admin.sourcingEnterCta') }}
                <ArrowUpRight class="size-3.5" />
              </UiButton>
            </div>

            <div v-if="isLoadingPrimary" class="h-14 rounded-lg bg-surface-subtle" />

            <div
              v-else-if="!adminTasksBucket?.ok"
              class="flex items-center justify-between gap-3 text-xs text-ink-secondary"
            >
              <span>{{ t('workbench.common.loadFailed') }}</span>
              <UiButton variant="outline" size="xs" @click="handleRefreshToday">
                {{ t('workbench.common.retry') }}
              </UiButton>
            </div>

            <dl v-else class="grid grid-cols-3 gap-3 py-2">
              <div>
                <dt class="text-[11px] text-ink-muted">{{ t('workbench.today.admin.metricActiveTasks') }}</dt>
                <dd class="gs-tabular mt-1 font-mono text-lg font-semibold text-ink-primary">
                  {{ adminTasksBucket?.data?.activeTasks ?? '—' }}
                </dd>
              </div>
              <div>
                <dt class="text-[11px] text-ink-muted">{{ t('workbench.today.admin.metricTotalTasks') }}</dt>
                <dd class="gs-tabular mt-1 font-mono text-lg font-semibold text-ink-primary">
                  {{ adminTasksBucket?.data?.totalTasks ?? '—' }}
                </dd>
              </div>
              <div>
                <dt class="text-[11px] text-ink-muted">{{ t('workbench.today.admin.metricTotalRuns') }}</dt>
                <dd class="gs-tabular mt-1 font-mono text-lg font-semibold text-ink-primary">
                  {{ adminTasksBucket?.data?.totalRuns ?? '—' }}
                </dd>
              </div>
            </dl>

            <div class="border-t border-border-subtle pt-3.5">
              <UiButton
                variant="outline"
                size="xs"
                class="w-full justify-center"
                data-gs="today-open-tasks"
                @click="router.push(ROUTES.SOURCING_TASKS)"
              >
                {{ t('actions.viewTasks') }}
                <ArrowRight class="size-3.5" />
              </UiButton>
            </div>
          </section>
        </div>
    </section>

    <CampaignStatus v-if="!isAdmin && firstSummaryDone && campaignId && (!route.query.job || jobId)" :campaign-id="campaignId" :job-id="jobId"
      @close="router.replace({ path: ROUTES.TODAY, query: route.query.panel === 'campaigns' ? { panel: 'campaigns' } : {} })" />
    <MemberCampaignList v-else-if="!isAdmin && firstSummaryDone && route.query.panel === 'campaigns'" @close="router.replace(ROUTES.TODAY)" />
  </section>
</template>

<style scoped>
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  border-radius: 0.375rem;
  padding: 0.375rem 0.625rem;
}
button.status-pill { cursor: pointer; }
button.status-pill:hover { box-shadow: inset 0 0 0 1px var(--gs-border-default); }
.task-list {
  container: agenda / inline-size;
}
.task-list > :first-child {
  margin-bottom: 0.5rem;
}
.task-heading {
  padding-inline-start: 0.25rem;
  font-family: var(--gs-font-display);
  color: var(--gs-ink-primary);
  font-size: 1rem;
  font-weight: 650;
  letter-spacing: -0.02em;
}
.task-alert, .task-empty {
  color: var(--gs-ink-secondary);
  padding: 0.875rem 1rem;
  font-size: 0.8125rem;
  line-height: 1.6;
  border-radius: 0.625rem;
}
.task-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.625rem;
  color: var(--gs-brass-ink);
  background: var(--gs-brass-bg);
}
.task-empty {
  display: grid;
  justify-items: start;
  gap: 0.375rem;
  background: var(--gs-bg-shell);
}
.task-link {
  display: flex;
  align-items: center;
  text-align: start;
  gap: 0.875rem;
  width: 100%;
  padding: 0.875rem 1rem;
  cursor: pointer;
  border-radius: 0.625rem;
}
.task-link:hover {
  background: var(--gs-bg-surface-hover);
}
.task-link:focus-visible {
  outline: 2px solid var(--gs-focus-ring);
  outline-offset: 2px;
}
.task-detail {
  scroll-margin-top: 1rem;
}
</style>
