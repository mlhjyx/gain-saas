<script setup lang="ts">
import { formatDateTime } from '@/utils/format';
import { safeExternalHref } from '@/utils/url';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  AlertTriangle,
  ArrowRight,
  Ellipsis,
  PanelRightClose,
  SlidersHorizontal,
  CheckCircle2,
  Clock,
  Eye,
  FileSpreadsheet,
  FolderKanban,
  Link2,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Unlink,
  UserCheck,
  UserPlus,
} from '@lucide/vue';
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowReactive, shallowRef, watch } from 'vue';
import { humanizeSourceType } from '@/utils/humanize-labels';
import { buyerCountry } from './buyer-country';
import InquiryList from './InquiryList.vue';
import InquiryOverview from './InquiryOverview.vue';
import PurchaseContact from './PurchaseContact.vue';
import { linkedSources, siblingInquiries, verifiedMessage } from './quote-presentation';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  actPurchase,
  assignPurchaseProject,
  claimPurchaseProject,
  getLegacyQgoDetail,
  listLegacyQgos,
  readPurchases,
  readPurchaseSourceMessage,
  switchPurchaseMode,
  type LegacyQgoItem,
  type PurchaseMode,
  type PurchasesBoardResponse,
  type PurchaseProjectState,
  type PurchaseProjectView,
  type PurchaseSourceKind,
  type PurchaseSourceView,
} from '@/api/domains/purchases';
import { getInboundThreadDetail } from '@/api/domains/inbox';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { companyAvatarProps, EntityAvatar, GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiDropdown,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { ROUTES, routeBuilders } from '@/router/navigation';
import { authSync } from '@/realtime/auth-sync';
import { useSessionStore } from '@/stores/session';
import { createIdempotencyLocker, createUuidV4, isUnknownOutcomeError, uuidValidator } from '@/utils/id';
import PurchaseQuoteDrawer from './PurchaseQuoteDrawer.vue';
import LegacyOpportunityActions from './LegacyOpportunityActions.vue';
import { type SocialInquiry, sameComment, sameSocialSource, socialSourceReference, useSocialInquiryHandoff, verifyComment } from '@/domains/purchases/social-inquiry';
import { memberCustomersApi } from '@/api/domains/customers-member';
import { useCustomerPurchaseReturn } from '@/domains/customers/customer-navigation';

const { t, te, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const customerReturn = useCustomerPurchaseReturn();
const generation = sessionStore.sessionGeneration;
const locker = sessionStore.sessionResource('purchase-keys', createIdempotencyLocker);
const requests = sessionStore.sessionResource('purchase-requests', () =>
  reactive(new Map<string, Parameters<typeof actPurchase>[0]>()));
async function submitPurchase(command: Parameters<typeof actPurchase>[0], key: string) {
  if (generation !== sessionStore.sessionGeneration || purchaseMode.value !== 'active') {
    throw new Error(t('purchases.checkIntent'));
  }
  if ('version' in command && conflictBase.value?.id === command.projectId) {
    throw new ApiError({ status: 409, code: 'PURCHASE_VERSION_CONFLICT', message: t('purchases.errors.versionConflictTitle') });
  }
  const original = requests.get(key) ?? command;
  if (original !== command && JSON.stringify(original) !== JSON.stringify(command)) {
    throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('purchases.checkIntent') });
  }
  requests.set(key, original);
  try {
    const result = await actPurchase(original, key);
    if ((original.kind === 'intake' && !result.sourceId) ||
        (original.kind === 'open' && !result.projectId)) throw new Error(t('purchases.checkIntent'));
    requests.delete(key);
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'PURCHASE_VERSION_CONFLICT' &&
        'version' in original && original.projectId === selectedProject.value?.id) {
      conflictBase.value = selectedProject.value;
    }
    if (!isUnknownOutcomeError(error)) requests.delete(key);
    throw error;
  }
}

const DECIMAL_RE = /^\d+(?:\.\d{1,6})?$/;

function safeT(key: string, fallback: string): string {
  return te(key) ? t(key) : fallback;
}

function parseList(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function nowLocalInput(): string {
  return dayjs().format('YYYY-MM-DDTHH:mm');
}

function toIsoOffset(localDateTime: string): string {
  const parsed = dayjs(localDateTime);
  if (!parsed.isValid() || parsed.valueOf() > Date.now() + 60_000) {
    throw new Error(t('purchases.detail.timeInvalid'));
  }
  return parsed.toISOString();
}

const isAdmin = computed(() => sessionStore.isAdmin);
const canQueryWorkspace = computed(
  () => sessionStore.isAuthenticated && !sessionStore.isIdentityOnly,
);

// 只有服务端当前可见的项目可以打开，路由只提供查询条件。
const parseId = uuidValidator(() => new Error('Invalid purchase reference'));
function readId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    return parseId(raw, 'id').toLowerCase();
  } catch {
    return null;
  }
}

const isQuoteRoute = computed(() => route.name === 'workbench-purchase-quotes');
const rawProjectId = computed(() => isQuoteRoute.value ? route.params.projectId : route.query.projectId);
const focusId = computed(() => readId(rawProjectId.value));
const leadId = computed(() => readId(route.query.leadId));
const fromHandover = computed(() => route.query.fromToday === 'handover');
const fromDiscounts = computed(() => isQuoteRoute.value && route.query.fromToday === 'discounts');
const fromRecent = computed(() => readId(route.query.fromRecent));
const quoteVersionId = computed(() => isQuoteRoute.value ? readId(route.query.quoteVersionId) : null);
const invalidQuote = computed(() => isQuoteRoute.value &&
  ((route.query.quoteVersionId !== undefined || fromDiscounts.value) && !quoteVersionId.value ||
    route.query.projectId !== undefined && readId(route.query.projectId) !== focusId.value));

const invalidReference = computed(() =>
  invalidQuote.value || (rawProjectId.value !== undefined && !focusId.value) ||
  (route.query.leadId !== undefined && !leadId.value),
);
function customerVisit() {
  if (invalidReference.value || route.query.inquiry !== undefined || route.query.fromConversationId !== undefined ||
    route.query.fromToday !== undefined || route.query.fromRecent !== undefined || route.query.fromThreadId !== undefined) return;
  return customerReturn.read(leadId.value);
}
const boardScope = computed(() => ({
  ...(focusId.value ? { focusId: focusId.value } : {}),
  ...(leadId.value ? { leadId: leadId.value } : {}),
}));

const boardFreshMs = 15_000;
const boardKey = (scope: { leadId?: string; focusId?: string }) =>
  [...queryKeys.purchases.list(scope), 'pages'] as const;

// A focus query only adds a missing project. Reuse the exact, current list when
// it already includes that card. Its timestamp must not restart on every click.
const loadedCardBoard = computed(() => {
  const { focusId: id, leadId: lead } = boardScope.value;
  if (!id || invalidReference.value || !canQueryWorkspace.value || generation !== sessionStore.sessionGeneration) return;
  // A direct link, a previous explicit failure or a different customer still
  // requires its own server lookup. Do not resurrect an inactive list.
  if (queryClient.getQueryState(boardKey(boardScope.value))) return;
  const list = queryClient.getQueryCache().find<InfiniteData<PurchasesBoardResponse, string | undefined>>({
    queryKey: boardKey(lead ? { leadId: lead } : {}), exact: true, type: 'active',
  })?.state;
  if (list?.status !== 'success' || list.fetchStatus !== 'idle' || list.isInvalidated) return;
  // Fetching a later page updates the infinite query's timestamp without
  // refreshing the first page or its permissions. Revalidate in that case.
  if (list.data?.pages.length !== 1 || Date.now() - list.dataUpdatedAt >= boardFreshMs) return;
  if (!list.data.pages[0]?.projects.some(p => p.id === id && (!lead || p.relatedLead))) return;
  return { data: list.data, updatedAt: list.dataUpdatedAt };
});

// ============================================================================
// 1. 主看板查询：以 GET /api/purchases 返回的 mode 为唯一真值（红线 5）
// ============================================================================

const boardQuery = useInfiniteQuery({
  queryKey: computed(() => boardKey(boardScope.value)),
  initialData: () => loadedCardBoard.value?.data,
  initialDataUpdatedAt: () => loadedCardBoard.value?.updatedAt,
  initialPageParam: undefined as string | undefined,
  queryFn: async ({ pageParam, signal }) => {
    const record = sessionStore.boardRead();
    const params = pageParam ? { cursor: pageParam, leadId: leadId.value ?? undefined } : boardScope.value;
    const result = await readPurchases(params, signal);
    if (!signal.aborted && generation === sessionStore.sessionGeneration) record(result.mode);
    return result;
  },
  getNextPageParam: (page, _pages, cursor) =>
    page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined,
  enabled: canQueryWorkspace,
  staleTime: boardFreshMs,
});

const board = computed(() => boardQuery.data.value?.pages[0] ?? null);

/** 唯一模式真值：'legacy' | 'active' | 'paused' */
const purchaseMode = computed<PurchaseMode>(() => sessionStore.modeFence ?? board.value?.mode ?? 'legacy');
const canManageMode = computed(() => isAdmin.value && board.value?.canManage === true);
const myMembershipId = computed(() => board.value?.membershipId ?? null);

// 同步模式状态到会话投影（单向投影，绝不覆盖后端真值）
watch(
  () => board.value?.mode,
  (mode) => {
    if (!mode || !sessionStore.snapshot) return;
    const projected = mode === 'legacy' ? 'legacy' : 'modern';
    if (sessionStore.snapshot.purchaseMode !== projected) {
      sessionStore.setSession({ ...sessionStore.snapshot, purchaseMode: projected });
    }
  },
  { immediate: true },
);

// 服务端可能同时返回按客户置顶的项目和普通分页。优先保留首页，来源随项目一起翻页。
const allProjects = computed(() => {
  const map = new Map<string, PurchaseProjectView>();
  for (const page of boardQuery.data.value?.pages ?? []) {
    for (const project of page.projects) {
      if (!map.has(project.id)) map.set(project.id, project);
    }
  }
  return [...map.values()];
});

async function refreshWorkspace() {
  await queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
}

const membersById = computed(() => {
  const map = new Map<string, string>();
  for (const m of board.value?.members ?? []) map.set(m.id, m.name);
  return map;
});

const sourcesById = computed(() => {
  const map = new Map<string, PurchaseSourceView>();
  for (const page of boardQuery.data.value?.pages ?? []) {
    for (const source of page.sources) {
      if (!map.has(source.id)) map.set(source.id, source);
    }
  }
  return map;
});

function ownerDisplayName(project: PurchaseProjectView): string {
  if (project.needsHandover) return project.formerOwnerName || t('purchases.board.needsHandoverTag');
  if (!project.ownerMembershipId) return t('purchases.board.unassignedOwner');
  if (project.ownerMembershipId === myMembershipId.value && sessionStore.snapshot?.displayName.trim()) {
    return sessionStore.snapshot.displayName;
  }
  const owner = membersById.value.get(project.ownerMembershipId)?.trim();
  return owner || t('purchases.desk.unknownOwner');
}

function canWriteProject(project: PurchaseProjectView | null): boolean {
  if (!project || purchaseMode.value !== 'active') return false;
  if (project.needsHandover) return false;
  if (canManageMode.value) return true;
  return !!project.ownerMembershipId && project.ownerMembershipId === myMembershipId.value;
}

// ============================================================================
// 2. 统一错误处理（红线 4：409 冲突友好提示并自动刷新最新数据，绝不自动换 key 重试）
// ============================================================================

function handlePurchaseError(err: unknown) {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      if (err.code === 'PURCHASE_VERSION_CONFLICT') {
        toast.warning(t('purchases.errors.versionConflictTitle'), {
          description: t('purchases.errors.versionConflictDesc'),
        });
      } else {
        toast.warning(t('purchases.errors.conflictGeneric'));
      }
      // 严禁自动换 key 重试！仅刷新最新数据与乐观锁 version
      void refreshWorkspace();
      return;
    }
    if (isUnknownOutcomeError(err)) {
      toast.warning(t('purchases.checkIntent'));
      return;
    }
    if (err.status === 403) {
      toast.error(t('purchases.errors.permissionDenied'));
      return;
    }
    toast.error(t('purchases.errors.actionFailed', { message: err.userCopy?.title || t('purchases.errors.retryHint') }));
    return;
  }
  toast.error(
    t('purchases.errors.actionFailed', {
      message: err instanceof Error ? err.message : t('purchases.errors.retryHint'),
    }),
  );
}

// ============================================================================
// 3. 模式切换二次确认弹窗（仅 Admin 可见 + 广播 WORKSPACE_MODE_CHANGED 同步多 Tab）
// ============================================================================

const modeDialogOpen = ref(false);
const modeTarget = ref<'active' | 'paused'>('active');

function openModeSwitchDialog(target: 'active' | 'paused') {
  if (!canManageMode.value) return;
  modeTarget.value = target;
  modeDialogOpen.value = true;
}

const modeDialogTitle = computed(() => {
  if (purchaseMode.value === 'legacy') return t('purchases.mode.dialogEnableTitle');
  return modeTarget.value === 'paused'
    ? t('purchases.mode.dialogPauseTitle')
    : t('purchases.mode.dialogResumeTitle');
});

const modeDialogDesc = computed(() => {
  if (purchaseMode.value === 'legacy') return t('purchases.mode.dialogEnableDesc');
  return modeTarget.value === 'paused'
    ? t('purchases.mode.dialogPauseDesc')
    : t('purchases.mode.dialogResumeDesc');
});

const switchModeMutation = useMutation({
  mutationFn: async (target: 'active' | 'paused') => {
    // 物理守卫：Member 绝不触发 switchPurchaseMode，零 403
    if (!canManageMode.value) {
      throw new ApiError({
        status: 403,
        code: 'FORBIDDEN',
        message: t('purchases.errors.permissionDenied'),
      });
    }
    const slotKey = `mode:${target}`;
    const commandId = locker.acquire(slotKey);
    return switchPurchaseMode(target, commandId, commandId);
  },
  onSuccess: async (_res, target) => {
    locker.release(`mode:${target}`);
    const prevMode = purchaseMode.value;
    sessionStore.observeMode(target);
    modeDialogOpen.value = false;

    // 同步本 Tab 会话投影
    if (sessionStore.snapshot) {
      sessionStore.setSession({
        ...sessionStore.snapshot,
        purchaseMode: 'modern',
      });
    }

    // 广播跨 Tab WORKSPACE_MODE_CHANGED 事件（同步其他同源标签页！）
    authSync.broadcast({
      type: 'WORKSPACE_MODE_CHANGED',
      workspaceId: sessionStore.workspaceId ?? undefined,
      mode: target,
    });

    if (prevMode === 'legacy') {
      toast.success(t('purchases.mode.switchedActiveToast'));
    } else if (target === 'paused') {
      toast.success(t('purchases.mode.switchedPausedToast'));
    } else {
      toast.success(t('purchases.mode.switchedResumeToast'));
    }

    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workspace.all }),
    ]);
  },
  onError: (err, target) => {
    locker.settleError(`mode:${target}`, err);
    handlePurchaseError(err);
  },
});

// ============================================================================
// 4. 仅 legacy 模式可以更改商机，启用采购项目后保留受权限约束的历史记录。
// ============================================================================

const viewingHistory = computed(() => !isQuoteRoute.value && !focusId.value && route.query.view === 'history');
const legacyView = computed(() => purchaseMode.value === 'legacy' || viewingHistory.value);
const legacyWritable = computed(() =>
  boardQuery.isSuccess.value && board.value?.mode === 'legacy' && purchaseMode.value === 'legacy' &&
  sessionStore.snapshot?.purchaseMode === 'legacy' && !switchModeMutation.isPending.value,
);
function toggleHistory() {
  void router.push({ name: 'workbench-purchases', state: customerVisit()?.state, query: {
    ...listQuery(), view: viewingHistory.value ? undefined : 'history',
  } });
}

const legacyStateFilter = ref<'ALL' | 'OPEN' | 'CONVERTED' | 'DROPPED'>('ALL');
const legacySearch = ref('');
const legacyQgosQuery = useInfiniteQuery({
  queryKey: computed(() =>
    [...queryKeys.purchases.qgos({
      state: legacyStateFilter.value === 'ALL' ? undefined : legacyStateFilter.value,
    }), 'pages'] as const,
  ),
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam }) =>
    listLegacyQgos({
      cursor: pageParam,
      state: legacyStateFilter.value === 'ALL' ? undefined : legacyStateFilter.value,
      limit: 50,
    }),
  getNextPageParam: (page, _pages, cursor) =>
    page.page?.hasMore && page.page.nextCursor && page.page.nextCursor !== cursor
      ? page.page.nextCursor : undefined,
  enabled: computed(
    () => canQueryWorkspace.value && boardQuery.isSuccess.value && legacyView.value && !leadId.value,
  ),
  staleTime: 30_000,
});

// The legacy list API has no lead filter. The board resolves a scoped lead across all pages.
const relatedLegacyId = computed(() => leadId.value
  ? board.value?.legacy.find(row => row.leadId === leadId.value)?.qgoId : undefined);
const scopedLegacyQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.qgoDetail(relatedLegacyId.value ?? 'none')),
  queryFn: () => getLegacyQgoDetail(relatedLegacyId.value!),
  enabled: computed(() => legacyView.value && !!relatedLegacyId.value),
  staleTime: 15_000,
});
const legacyLeadQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.leadPackage(leadId.value ?? 'none')),
  queryFn: ({ signal }) => memberCustomersApi.fetchLeadPackage(leadId.value!, signal),
  enabled: computed(() => legacyWritable.value && !!leadId.value && !relatedLegacyId.value),
  staleTime: 0,
});
const promotableLead = computed(() => {
  const lead = legacyLeadQuery.data.value;
  return legacyWritable.value && !relatedLegacyId.value && !legacyLeadQuery.isFetching.value &&
    legacyLeadQuery.isSuccess.value && lead && lead.lead_id === leadId.value &&
    ['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(lead.status) &&
    (isAdmin.value || lead.memberContactAccess?.canAccessLead === true) && lead.company.name
    ? { id: lead.lead_id, name: lead.company.name } : null;
});
const legacyItems = computed<LegacyQgoItem[]>(() => {
  const related = scopedLegacyQuery.data.value;
  const list = leadId.value
    ? (related && related.leadRef === leadId.value &&
      (legacyStateFilter.value === 'ALL' || related.state === legacyStateFilter.value) ? [related] : [])
    : legacyQgosQuery.data.value?.pages.flatMap(page => page.data) ?? [];
  const kw = legacySearch.value.trim().toLowerCase();
  if (!kw) return list;
  return list.filter(
    (item) =>
      item.title.toLowerCase().includes(kw) ||
      item.leadRef.toLowerCase().includes(kw) ||
      (item.nextStep ?? '').toLowerCase().includes(kw),
  );
});

const legacyDetailDrawerOpen = ref(false);
const selectedLegacyId = ref<string | null>(null);

const legacyDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.qgoDetail(selectedLegacyId.value ?? 'none')),
  queryFn: () => getLegacyQgoDetail(selectedLegacyId.value!),
  enabled: computed(() => legacyView.value && legacyDetailDrawerOpen.value && Boolean(selectedLegacyId.value)),
  staleTime: 0,
});

const legacyEvidence = computed(() => {
  const qgo = legacyDetailQuery.data.value;
  return qgo && Array.isArray(qgo.evidence) ? qgo.evidence : [];
});

watch([legacyView, leadId, purchaseMode], () => {
  legacyDetailDrawerOpen.value = false;
  selectedLegacyId.value = null;
});

function openLegacyDetail(id: string) {
  selectedLegacyId.value = id;
  legacyDetailDrawerOpen.value = true;
}

const legacyStateOptions = computed<SelectOption[]>(() => [
  { value: 'ALL', label: t('purchases.legacy.stateAll') },
  { value: 'OPEN', label: t('purchases.legacy.stateOpen') },
  { value: 'CONVERTED', label: t('purchases.legacy.stateConverted') },
  { value: 'DROPPED', label: t('purchases.legacy.stateDropped') },
]);

function legacyStateLabel(state: string) {
  return legacyStateOptions.value.find(item => item.value === state)?.label ?? t('purchases.errors.unknownStatus');
}

function decisionLabel(state?: string) {
  switch (state) {
    case 'ACCEPTED': return t('purchases.legacy.decisionAccepted');
    case 'REJECTED':
    case 'DECLINED': return t('purchases.legacy.decisionDeclined');
    default: return state ? t('purchases.errors.unknownStatus') : t('purchases.legacy.noDataDash');
  }
}

function legacyStateTone(state: string): 'info' | 'success' | 'neutral' {
  if (state === 'CONVERTED') return 'success';
  if (state === 'OPEN') return 'info';
  return 'neutral';
}

// ============================================================================
// 5. 「一客多单」看板 / 列表筛选与统计
// ============================================================================

const searchKeyword = ref('');
watch(() => route.query.q, (q) => {
  const keyword = typeof q === 'string' ? q.trim() : '';
  searchKeyword.value = keyword;
  legacySearch.value = keyword;
}, { immediate: true });
const stageFilter = ref<'all' | PurchaseProjectState>('all');
const ownerFilter = ref<string>('all');
const viewMode = ref<'board' | 'list'>('list');
const filtersExpanded = ref(false);
const showReport = ref(false);
const moreItems = computed(() => [
  { id: 'reload', label: t('purchases.refresh'), onSelect: refreshWorkspace },
  ...(board.value && purchaseMode.value !== 'legacy' ? [
    { id: 'history', label: t(viewingHistory.value ? 'purchases.legacy.current' : 'purchases.legacy.history'), onSelect: toggleHistory },
  ] : []),
  ...(!legacyView.value && !leadId.value && !hasActiveFilters.value ? [
    { id: 'report', label: t(showReport.value ? 'purchases.desk.hideReport' : 'purchases.desk.report'),
      onSelect: () => { showReport.value = !showReport.value; } },
  ] : []),
  ...(canManageMode.value && purchaseMode.value === 'active' ? [
    { id: 'pause', label: t('purchases.mode.pauseBtn'), danger: true, onSelect: () => openModeSwitchDialog('paused') },
  ] : []),
]);

const viewModeTabs = computed<TabOption[]>(() => [
  { value: 'board', label: t('purchases.filters.viewBoard') },
  { value: 'list', label: t('purchases.filters.viewList') },
]);

const stageFilterOptions = computed<Array<{ value: 'all' | PurchaseProjectState; label: string }>>(
  () => [
    { value: 'all', label: t('purchases.filters.stageAll') },
    { value: 'pending', label: t('purchases.states.pending') },
    { value: 'accepted', label: t('purchases.states.accepted') },
    { value: 'quoted', label: t('purchases.states.quoted') },
    { value: 'won', label: t('purchases.states.won') },
    { value: 'lost', label: t('purchases.states.lost') },
    { value: 'review', label: t('purchases.states.review') },
  ],
);

const ownerFilterOptions = computed<SelectOption[]>(() => {
  const opts: SelectOption[] = [
    { value: 'all', label: t('purchases.filters.ownerAll') },
    { value: 'mine', label: t('purchases.filters.ownerMine') },
    { value: 'unassigned', label: t('purchases.filters.ownerUnassigned') },
  ];
  for (const m of board.value?.members ?? []) {
    opts.push({ value: m.id, label: m.name });
  }
  return opts;
});

const hasActiveFilters = computed(
  () =>
    searchKeyword.value.trim().length > 0 ||
    stageFilter.value !== 'all' ||
    ownerFilter.value !== 'all',
);

function resetFilters() {
  searchKeyword.value = '';
  stageFilter.value = 'all';
  ownerFilter.value = 'all';
  if (route.query.q !== undefined) void router.replace({ query: { ...route.query, q: undefined }, state: customerVisit()?.state });
}

const filteredByOwner = computed<PurchaseProjectView[]>(() => {
  const kw = searchKeyword.value.trim().toLowerCase();
  return allProjects.value.filter((p) => {
    if (leadId.value && !p.relatedLead) return false;
    if (ownerFilter.value === 'mine' && p.ownerMembershipId !== myMembershipId.value) return false;
    if (ownerFilter.value === 'unassigned' && p.ownerMembershipId !== null) return false;
    if (
      ownerFilter.value !== 'all' &&
      ownerFilter.value !== 'mine' &&
      ownerFilter.value !== 'unassigned' &&
      p.ownerMembershipId !== ownerFilter.value
    ) {
      return false;
    }
    if (kw) {
      const hay = [
        p.title,
        p.buyerName ?? '',
        p.nextStep ?? '',
        ...p.products,
        ...p.participants,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
});

const filteredProjects = computed(() => stageFilter.value === 'all' ? filteredByOwner.value :
  filteredByOwner.value.filter(project => project.state === stageFilter.value));
const stageCounts = computed(() => {
  const counts: Record<string, number> = { all: filteredByOwner.value.length };
  for (const row of filteredByOwner.value) counts[row.state] = (counts[row.state] ?? 0) + 1;
  return counts;
});
const primaryStages = computed(() => stageFilterOptions.value.filter(stage =>
  ['all', 'accepted', 'quoted', 'pending'].includes(stage.value) || stage.value === stageFilter.value,
));

// Only the current won event carries a project-level amount. Preserve its decimal string.
function wonAmount(project: PurchaseProjectView) {
  if (project.state !== 'won' || !project.currentOutcomeId) return '';
  const detail = project.events.find(event => event.id === project.currentOutcomeId && event.kind === 'won')?.detail;
  return typeof detail?.currency === 'string' && typeof detail.amount === 'string'
    ? [detail.currency, detail.amount].join(' ')
    : '';
}

type SortColumn = 'title' | 'state' | 'owner';
const sortColumn = ref<SortColumn | null>(null);
const sortDescending = ref(false);
function sortTable(key: SortColumn) {
  sortDescending.value = sortColumn.value === key && !sortDescending.value;
  sortColumn.value = key;
}

const sortedProjects = computed(() => {
  const key = sortColumn.value;
  if (!key) return filteredProjects.value;
  const collator = new Intl.Collator(locale.value, { numeric: true, sensitivity: 'base' });
  const stages = stageFilterOptions.value.map(option => option.value);
  const direction = sortDescending.value ? -1 : 1;
  const field = key === 'owner' ? ownerDisplayName : (project: PurchaseProjectView) => project.title;
  return [...filteredProjects.value].sort((a, b) => {
    if (key === 'state') return direction * (stages.indexOf(a.state) - stages.indexOf(b.state));
    return direction * collator.compare(field(a), field(b));
  });
});

const kanbanColumns = computed(() => [
  {
    key: 'pending',
    label: t('purchases.board.colPending'),
    tone: 'neutral' as const,
    items: filteredProjects.value.filter((p) => p.state === 'pending'),
  },
  {
    key: 'accepted',
    label: t('purchases.board.colAccepted'),
    tone: 'info' as const,
    items: filteredProjects.value.filter((p) => p.state === 'accepted'),
  },
  {
    key: 'quoted',
    label: t('purchases.board.colQuoted'),
    tone: 'warning' as const,
    items: filteredProjects.value.filter((p) => p.state === 'quoted'),
  },
  {
    key: 'won',
    label: t('purchases.board.colWon'),
    tone: 'success' as const,
    items: filteredProjects.value.filter((p) => p.state === 'won'),
  },
  {
    key: 'closed',
    label: t('purchases.board.colClosedReview'),
    tone: 'danger' as const,
    items: filteredProjects.value.filter((p) => p.state === 'lost' || p.state === 'review'),
  },
]);

const reportTotals = computed(() => board.value?.report?.totals ?? board.value?.report ?? null);

const formattedWonAmounts = computed(() => {
  const amounts = reportTotals.value?.amounts ?? {};
  const entries = Object.entries(amounts).filter(([, val]) => Number(val) > 0);
  if (entries.length === 0) return t('purchases.summary.noAmountYet');
  return entries.map(([ccy, val]) => `${ccy} ${val}`).join(' · ');
});

function stateTone(
  state: PurchaseProjectState,
): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  switch (state) {
    case 'won':
      return 'success';
    case 'quoted':
      return 'warning';
    case 'accepted':
      return 'info';
    case 'lost':
    case 'review':
      return 'danger';
    case 'pending':
    default:
      return 'neutral';
  }
}

// ============================================================================
// 6. 新建采购项目弹窗（支持新登记来询 intake + open，或关联已有来源/交付 open）
// ============================================================================

const createDialogOpen = ref(false);
const createModeTabs = computed<TabOption[]>(() => [
  { value: 'intake', label: t('purchases.create.modeIntake') },
  { value: 'existing', label: t('purchases.create.modeExisting') },
]);

const sourceKindOptions = computed<SelectOption[]>(() => [
  { value: 'email', label: t('purchases.sourceKinds.email') },
  { value: 'whatsapp', label: t('purchases.sourceKinds.whatsapp') },
  { value: 'site', label: t('purchases.sourceKinds.site') },
  { value: 'fair', label: t('purchases.sourceKinds.fair') },
  { value: 'phone', label: t('purchases.sourceKinds.phone') },
  { value: 'social', label: t('purchases.sourceKinds.social') },
  { value: 'manual', label: t('purchases.sourceKinds.manual') },
]);

function displaySourceSummary(source: PurchaseSourceView) {
  const label = 'purchases.sourceNotes.' + source.summary;
  if (source.origin !== 'manual' && /^[A-Za-z_]+$/.test(source.summary) && te(label)) return t(label);
  return source.summary;
}

function sourceAccount(source: PurchaseSourceView) {
  const reference = socialSourceReference(source);
  if (reference) return [reference.platform, reference.account, t('purchases.inquiry.reference', reference)].join(' · ');
  return readId(source.account) || source.account === 'engine' || source.account === 'shared'
    ? formatDateTime(source.occurredAt) : source.account;
}

// Source pagination is independent of project pagination. Drop earlier pages on each board refresh.
const olderSources = ref<PurchaseSourceView[]>([]);
const sourceCursor = ref<string | null>(null);
const fetchingSources = ref(false);
watch(board, current => {
  olderSources.value = [];
  sourceCursor.value = current?.nextSourceCursor ?? null;
}, { immediate: true });

async function loadMoreSources() {
  const sourceBefore = sourceCursor.value;
  const current = board.value;
  if (fetchingSources.value || !sourceBefore || !current || purchaseMode.value !== 'active') return;
  fetchingSources.value = true;
  try {
    const result = await readPurchases({ ...boardScope.value, sourceBefore });
    if (generation !== sessionStore.sessionGeneration || board.value !== current) return;
    if (result.mode !== 'active' || result.membershipId !== current.membershipId) {
      await refreshWorkspace();
      return;
    }
    olderSources.value.push(...result.sources);
    sourceCursor.value = result.nextSourceCursor !== sourceBefore ? result.nextSourceCursor : null;
  } catch (err) {
    if (board.value === current) handlePurchaseError(err);
  } finally {
    fetchingSources.value = false;
  }
}

const selectableSources = computed(() => {
  const map = new Map<string, PurchaseSourceView>();
  for (const source of [...(board.value?.sources ?? []), ...olderSources.value]) {
    if (source.kind !== 'delivery' && !map.has(source.id)) map.set(source.id, source);
  }
  return map;
});

function describeSource(source: PurchaseSourceView) {
  return [
    safeT('purchases.sourceKinds.' + source.kind, t('purchases.sourceKinds.other')),
    sourceAccount(source),
    displaySourceSummary(source).slice(0, 42),
    source.projectIds.length ? t('purchases.detail.associated', { count: source.projectIds.length }) : '',
    source.id.slice(0, 6),
  ].filter(Boolean).join(' · ');
}

const existingSourceOptions = computed<SelectOption[]>(() =>
  [...selectableSources.value.values()].map(source => ({ value: source.id, label: describeSource(source) })),
);

const createDeliveries = computed(() => (board.value?.deliveries ?? []).filter(row =>
  !leadId.value || row.leadId === leadId.value,
));
const existingDeliveryOptions = computed<SelectOption[]>(() =>
  createDeliveries.value.map(row => ({
    value: row.id,
    label: [row.companyName || t('purchases.board.unconfirmedBuyer'), row.id.slice(0, 8)].join(' · '),
  })),
);
const needsDelivery = computed(() => !!leadId.value && !createDeliveries.value.length);
const canStartCreation = computed(() => boardQuery.isSuccess.value && purchaseMode.value === 'active' &&
  !invalidReference.value && !viewingHistory.value && !needsDelivery.value);

function newDraft(lead: string | null, inquiry: SocialInquiry | null = null) {
  const only = lead && createDeliveries.value.length === 1 ? createDeliveries.value[0] : undefined;
  return reactive({
    lead, inquiry,
    key: '', membership: myMembershipId.value, seller: board.value?.sellerCompanyId,
    mode: (lead ? 'existing' : 'intake') as 'intake' | 'existing',
    type: (lead || !selectableSources.value.size ? 'delivery' : 'source') as 'source' | 'delivery',
    recordedSource: '',
    externalId: inquiry?.externalId ?? '',
    pendingKey: '',
    activeSlot: '',
    running: false,
    form: {
      title: inquiry ? t('purchases.inquiry.title', {
        platform: inquiry.platform, date: formatDateTime(inquiry.occurredAt),
      }) : '',
      productsText: '', participantsText: '', nextStep: '',
      sourceKind: (inquiry ? 'social' : 'email') as Exclude<PurchaseSourceKind, 'delivery'>,
      sourceAccount: inquiry?.account ?? '', sourceExternalId: inquiry?.externalId ?? '',
      sourceOccurredAt: inquiry?.occurredAt ?? nowLocalInput(), sourceSummary: inquiry?.summary ?? '',
      existingSourceId: '', existingDeliveryId: only?.id ?? '',
    },
  });
}
type CreateDraft = ReturnType<typeof newDraft>;
// Isolate in-flight and uncertain writes by the server's source identity. No draft survives a session change.
function intakeKey(kind: PurchaseSourceKind, account: string, externalId: string) {
  return JSON.stringify(['manual', kind, account, externalId, 1]);
}
function sourceKey(row: PurchaseSourceView) {
  return row.origin === 'manual' && row.revision === 1
    ? intakeKey(row.kind, row.account, row.externalId) : 'source:' + row.id;
}
const drafts = sessionStore.sessionResource('purchase-create-drafts', () =>
  shallowReactive(new Map<string, CreateDraft>()));
function forgetDraft(state: CreateDraft) {
  if (drafts.get(state.key) === state) drafts.delete(state.key);
}
function ownsDraft(state: CreateDraft) {
  return generation === sessionStore.sessionGeneration && !!state.membership &&
    state.membership === myMembershipId.value && state.seller === board.value?.sellerCompanyId &&
    state.lead === leadId.value && !invalidReference.value;
}
const unfinishedDrafts = computed(() => boardQuery.isSuccess.value && purchaseMode.value !== 'legacy' &&
  !viewingHistory.value ? [...drafts.values()].filter(state => !state.running && ownsDraft(state) &&
    (requests.has(state.pendingKey) || !!state.recordedSource)) : []);
const hasUnknownSubmission = computed(() => unfinishedDrafts.value.some(item => requests.has(item.pendingKey)));
const otherPendingActions = computed(() => [...requests.values()].some(command =>
  command.kind !== 'open' && (command.kind !== 'intake' || command.projectId)));
const inspection = ref<{
  id: string; message: string; page: number; next: string | null; projectIds: string[];
} | null>(null);
let inspectionVersion = 0;

// POST /actions would create a new event if the original write never arrived. The read model can
// confirm visible source links only. Never infer a receipt, discard the original request or replay it.
async function inspectDraft(state: CreateDraft, more = false) {
  const command = requests.get(state.pendingKey);
  if (!command || !unfinishedDrafts.value.includes(state) ||
      (command.kind !== 'intake' && command.kind !== 'open')) return;
  const id = command.commandId;
  const previous = more && inspection.value?.id === id ? inspection.value : null;
  const cursor = previous?.next ?? undefined;
  if (more && !cursor) return;
  const page = (previous?.page ?? 0) + 1;
  const version = ++inspectionVersion;
  const deliveryId = command.kind === 'open' ? command.deliveryId : undefined;
  const focusSourceId = command.kind === 'open' ? command.sourceId : undefined;
  inspection.value = { id, message: t('purchases.recovery.checking'), page, next: null, projectIds: [] };
  try {
    const recordMode = sessionStore.boardRead();
    const result = await readPurchases({
      leadId: state.lead ?? undefined, focusSourceId,
      cursor: deliveryId ? cursor : undefined, sourceBefore: command.kind === 'intake' ? cursor : undefined,
    });
    if (version !== inspectionVersion || !unfinishedDrafts.value.includes(state)) return;
    if (result.membershipId !== state.membership || result.sellerCompanyId !== state.seller) throw new Error();
    recordMode(result.mode);
    if (result.mode === 'legacy') throw new Error();
    let projectIds: string[] = [];
    let next: string | null = null;
    let message: string;
    if (deliveryId) {
      projectIds = result.projects.filter(row => row.deliveryIds.includes(deliveryId)).map(row => row.id);
      next = result.nextCursor;
      message = t('purchases.recovery.deliveryPage', { page, count: projectIds.length });
    } else {
      const row = result.sources.find(item => {
        if (command.kind === 'open') return item.id === focusSourceId;
        const input = command.source;
        return item.origin === 'manual' && item.kind === input.kind && item.sellerCompanyId === state.seller &&
          item.account === input.account && item.externalId === input.externalId &&
          item.revision === (input.revision ?? 1) && item.summary === input.summary &&
          Date.parse(item.occurredAt) === Date.parse(input.occurredAt);
      });
      if (row) {
        projectIds = row.projectIds;
        message = t('purchases.recovery.sourceFound', { source: row.id.slice(0, 8), count: projectIds.length });
      } else if (command.kind === 'intake') {
        next = result.nextSourceCursor;
        message = t('purchases.recovery.sourcePage', { page });
      } else message = t('purchases.recovery.noSource');
    }
    inspection.value = {
      id, message, page, next: next !== cursor ? next : null,
      projectIds: [...new Set(projectIds.filter(value => readId(value)))],
    };
  } catch {
    if (version === inspectionVersion && ownsDraft(state)) {
      inspection.value = { id, page, next: null, projectIds: [], message: t('purchases.recovery.checkFailed') };
    }
  }
}

const draft = shallowRef(newDraft(null));
const handoff = useSocialInquiryHandoff();
const transferIssue = ref('');
const registeredProjects = ref<string[]>([]);
const checkingInquiry = ref(false);
let handoffVersion = 0;

function registeredSource(row: PurchaseSourceView) {
  registeredProjects.value = [...new Set(row.projectIds.filter(id => readId(id)))];
  transferIssue.value = t('purchases.inquiry.registered');
}

// A query parameter is a one-use pointer to this tab's session memory. It contains no comment text.
watch([() => route.query.inquiry, () => boardQuery.isSuccess.value], async ([token, ready]) => {
  if (token === undefined || !ready || typeof token !== 'string' || checkingInquiry.value) return;
  const source = handoff.take(token);
  const version = ++handoffVersion;
  const key = source ? intakeKey('social', source.account, source.externalId) : '';
  const validEntry = route.name === 'workbench-purchases' && !leadId.value && !rawProjectId.value &&
    !invalidReference.value && !viewingHistory.value && !createDialogOpen.value;
  checkingInquiry.value = true;
  registeredProjects.value = [];
  transferIssue.value = '';
  try {
    const interrupted = await router.replace({ path: ROUTES.PURCHASES });
    if (interrupted || version !== handoffVersion || generation !== sessionStore.sessionGeneration) return;
    if (!source || !validEntry) {
      transferIssue.value = t('purchases.inquiry.expired');
      return;
    }
    const previous = drafts.get(key);
    if (previous && (previous.running || requests.has(previous.pendingKey) || !previous.inquiry ||
        !ownsDraft(previous) || !sameComment(previous.inquiry, source))) {
      transferIssue.value = t('purchases.inquiry.unfinished');
      if (requests.has(previous.pendingKey)) void inspectDraft(previous);
      return;
    }
    if (!canStartCreation.value) {
      transferIssue.value = t('purchases.inquiry.mode');
      return;
    }
    const path = route.fullPath;
    const [verified, fresh] = await Promise.all([
      verifyComment(source), readPurchases({ focusSourceId: previous?.recordedSource || undefined }),
    ]);
    if (generation !== sessionStore.sessionGeneration || version !== handoffVersion || path !== route.fullPath ||
        createDialogOpen.value || drafts.get(key) !== previous || previous?.running ||
        (previous && requests.has(previous.pendingKey))) return;
    if (!verified || fresh.mode !== 'active' || !canStartCreation.value ||
        fresh.membershipId !== board.value?.membershipId || fresh.sellerCompanyId !== board.value?.sellerCompanyId) {
      transferIssue.value = t('purchases.inquiry.changed');
      return;
    }
    const stored = fresh.sources.find(row => sameSocialSource(row, source));
    if ((previous && previous.recordedSource !== stored?.id) || (stored && stored.sellerCompanyId !== fresh.sellerCompanyId)) {
      transferIssue.value = t('purchases.inquiry.changed');
      return;
    }
    if (stored?.projectIds.length) {
      if (previous) forgetDraft(previous);
      registeredSource(stored);
      return;
    }
    if (stored && (stored.summary !== source.summary || Date.parse(stored.occurredAt) !== Date.parse(source.occurredAt))) {
      transferIssue.value = t('purchases.inquiry.changed');
      return;
    }
    const next = previous ?? newDraft(null, source);
    // A fresh selection can refresh pagination hints on a recorded draft, never an unknown request.
    if (previous) next.inquiry = source;
    if (stored) next.recordedSource = stored.id;
    draft.value = next;
    createDialogOpen.value = true;
  } catch {
    if (generation === sessionStore.sessionGeneration && version === handoffVersion) {
      transferIssue.value = t('purchases.inquiry.changed');
    }
  } finally {
    if (version === handoffVersion) checkingInquiry.value = false;
  }
}, { immediate: true });
const createForm = computed(() => draft.value.form);
const hasUncertainCreateRequest = computed(() => !!draft.value.pendingKey && requests.has(draft.value.pendingKey));
const hasRecordedIntakeSource = computed(() => !!draft.value.recordedSource);
const selectedDeliveryMatches = computed(() => createDeliveries.value.some(row =>
  row.id === createForm.value.existingDeliveryId && (!leadId.value || row.leadId === leadId.value),
));
const canSubmitCreate = computed(() => createDialogOpen.value && canStartCreation.value &&
  !draft.value.running && !hasUncertainCreateRequest.value && ownsDraft(draft.value) &&
  (!leadId.value || (draft.value.mode === 'existing' && draft.value.type === 'delivery' &&
    !draft.value.recordedSource && selectedDeliveryMatches.value)));

watch(() => route.fullPath, () => {
  createDialogOpen.value = false;
  inspectionVersion++;
  inspection.value = null;
});
onBeforeUnmount(() => { handoffVersion++; inspectionVersion++; createDialogOpen.value = false; });

function openCreateDialog() {
  if (!canStartCreation.value || checkingInquiry.value || createDialogOpen.value) return;
  transferIssue.value = '';
  draft.value = newDraft(leadId.value);
  createDialogOpen.value = true;
}
function resumeDraft(state: CreateDraft) {
  if (!canStartCreation.value || checkingInquiry.value || createDialogOpen.value ||
      !unfinishedDrafts.value.includes(state) || requests.has(state.pendingKey) || !state.recordedSource) return;
  transferIssue.value = '';
  draft.value = state;
  createDialogOpen.value = true;
}
function restartCreate() {
  if (hasUncertainCreateRequest.value || draft.value.running || draft.value.lead || !canStartCreation.value) return;
  forgetDraft(draft.value);
  createDialogOpen.value = false;
  openCreateDialog();
}

const createProjectMutation = useMutation({
  mutationFn: async (state: CreateDraft) => {
    if (state !== draft.value || !canSubmitCreate.value) throw new Error(t('purchases.checkIntent'));
    const form = { ...state.form };
    const title = form.title.trim();
    if (!title) throw new Error(t('purchases.create.validationTitleRequired'));
    const products = parseList(form.productsText);
    const participants = parseList(form.participantsText);
    const nextStep = form.nextStep.trim() || undefined;
    const keyFor = (slot: string) => {
      state.activeSlot = slot;
      state.pendingKey = locker.acquire(slot);
      return state.pendingKey;
    };
    if (state.mode === 'intake' && !state.recordedSource) {
      if (!form.sourceAccount.trim() || !form.sourceSummary.trim()) {
        throw new Error(t('purchases.create.validationSourceRequired'));
      }
      state.externalId ||= form.sourceExternalId.trim() || createUuidV4();
    }
    const existing = state.mode === 'existing' && state.type === 'source'
      ? selectableSources.value.get(form.existingSourceId) : undefined;
    const scope = state.mode === 'intake'
      ? intakeKey(form.sourceKind, form.sourceAccount.trim(), state.externalId)
      : existing ? sourceKey(existing) : 'delivery:' + form.existingDeliveryId;
    const previous = drafts.get(scope);
    if ((previous && previous !== state) || (state.key && state.key !== scope)) {
      throw new Error(t('purchases.recovery.held'));
    }
    state.key = scope;
    state.running = true;
    drafts.set(scope, state);
    let origin: { sourceId: string } | { deliveryId: string };
    const social = state.inquiry;
    const sameDraft = () => generation === sessionStore.sessionGeneration && createDialogOpen.value &&
      canStartCreation.value && state === draft.value && ownsDraft(state);
    if (social) {
      if (state.lead || state.mode !== 'intake' || form.sourceKind !== 'social' ||
          social.account !== form.sourceAccount || social.externalId !== state.externalId ||
          social.summary !== form.sourceSummary || social.occurredAt !== form.sourceOccurredAt ||
          (!state.recordedSource && !await verifyComment(social).catch(() => false)) || !sameDraft()) {
        throw new Error(t('purchases.inquiry.changed'));
      }
    }
    if (state.lead || (state.mode === 'existing' && state.type === 'delivery')) {
      if (!selectedDeliveryMatches.value) throw new Error(t('purchases.create.validationExistingRequired'));
      origin = { deliveryId: form.existingDeliveryId };
    } else if (state.mode === 'existing') {
      if (!existing) {
        throw new Error(t('purchases.create.validationExistingRequired'));
      }
      origin = { sourceId: form.existingSourceId };
    } else {
      if (!state.recordedSource) {
        const account = form.sourceAccount.trim();
        const summary = form.sourceSummary.trim();
        const occurredAt = toIsoOffset(form.sourceOccurredAt);
        const commandId = keyFor('create-intake:' + scope);
        const intake = await submitPurchase({
          commandId, kind: 'intake',
          source: { kind: form.sourceKind, account, externalId: state.externalId, summary, occurredAt },
        }, commandId);
        locker.release(state.activeSlot);
        state.pendingKey = '';
        state.activeSlot = '';
        state.recordedSource = intake.sourceId!;
      }
      origin = { sourceId: state.recordedSource };
    }
    if (!sameDraft()) {
      throw new Error(t('purchases.checkIntent'));
    }
    let commandId: string;
    if (social) {
      // Intake deduplicates by origin. Re-read by exact ID, including older sources beyond the first page.
      const [current, verified] = await Promise.all([
        readPurchases({ focusSourceId: state.recordedSource }), verifyComment(social),
      ]).catch(() => { throw new Error(t('purchases.inquiry.changed')); });
      const stored = current.sources.find(row => row.id === state.recordedSource && sameSocialSource(row, social));
      if (!sameDraft() || !verified || current.mode !== 'active' || current.membershipId !== state.membership ||
          current.sellerCompanyId !== state.seller || !stored || stored.sellerCompanyId !== state.seller ||
          stored.summary !== social.summary || Date.parse(stored.occurredAt) !== Date.parse(social.occurredAt)) {
        throw new Error(t('purchases.inquiry.changed'));
      }
      if (stored.projectIds.length) return { existing: stored, projectId: null };
      // The server allows multiple projects per source. This shortcut gets exactly one open intent per source,
      // even in a new tab. A different actor/body conflicts with the same command, never creates a second project.
      commandId = state.pendingKey = stored.id;
    } else commandId = keyFor('create-open:' + scope);
    const receipt = await submitPurchase({ commandId, kind: 'open', ...origin, title, products, participants,
      ...(nextStep ? { nextStep } : {}) }, commandId);
    return { existing: null, projectId: receipt.projectId };
  },
  onSuccess: async (res, state) => {
    if (state.activeSlot) locker.release(state.activeSlot);
    if (state.pendingKey) requests.delete(state.pendingKey);
    forgetDraft(state);
    if (generation !== sessionStore.sessionGeneration) return;
    const inPlace = state === draft.value && createDialogOpen.value && state.lead === leadId.value;
    if (inPlace) {
      if (res.existing) registeredSource(res.existing);
      else if (state.inquiry) toast.success(t('purchases.create.createdToast'), {
        description: canManageMode.value ? t('purchases.inquiry.assign') : t('purchases.inquiry.claim'),
      });
      else toast.success(t('purchases.create.createdToast'));
      createDialogOpen.value = false;
    }
    const path = route.fullPath;
    await refreshWorkspace();
    if (inPlace && path === route.fullPath && res.projectId && generation === sessionStore.sessionGeneration &&
        route.name === 'workbench-purchases' && state === draft.value && !createDialogOpen.value) {
      await router.push({ name: 'workbench-purchases', state: customerVisit()?.state, query: {
        ...route.query, projectId: res.projectId, leadId: state.lead ?? undefined,
      } });
    }
  },
  onError: (err, state) => {
    // An unresolved write owns the original command and slot. Only read-only inspection is offered.
    if (requests.has(state.pendingKey)) {
      if (state === draft.value && ownsDraft(state)) {
        createDialogOpen.value = false;
        toast.warning(t('purchases.recovery.unknown'));
      }
      return;
    }
    if (state.activeSlot) locker.release(state.activeSlot);
    state.activeSlot = '';
    state.pendingKey = '';
    if (state.inquiry && err instanceof ApiError &&
        (err.code === 'PURCHASE_SOURCE_CONFLICT' || err.code === 'PURCHASE_COMMAND_CONFLICT')) {
      forgetDraft(state);
      if (state === draft.value && generation === sessionStore.sessionGeneration) {
        createDialogOpen.value = false;
        transferIssue.value = t('purchases.inquiry.duplicate');
        void refreshWorkspace();
      }
      return;
    }
    if (!state.recordedSource) {
      forgetDraft(state);
      state.key = '';
      state.externalId = state.inquiry?.externalId ?? '';
    }
    if (generation === sessionStore.sessionGeneration && state === draft.value && state.lead === leadId.value) {
      handlePurchaseError(err);
    }
  },
  onSettled: (_data, _error, state) => { state.running = false; },
});

function submitCreate() {
  if (canSubmitCreate.value && !createProjectMutation.isPending.value) createProjectMutation.mutate(draft.value);
}

// ============================================================================
// 7. 项目详情与推进抽屉（所有写动作必带 UUID commandId + 乐观锁 version）
// ============================================================================

const detailTab = ref<'progress' | 'outcome' | 'edit' | 'timeline'>('progress');
const selectedProject = computed<PurchaseProjectView | null>(() => {
  if (invalidReference.value || !focusId.value || purchaseMode.value === 'legacy' ||
      (boardQuery.isError.value && !boardQuery.isFetchNextPageError.value)) return null;
  return allProjects.value.find(project =>
    project.id === focusId.value && (!leadId.value || project.relatedLead),
  ) ?? null;
});
const missingProject = computed(() => invalidReference.value ||
  (!!focusId.value && boardQuery.isSuccess.value && !boardQuery.isFetching.value && !selectedProject.value));
const inspecting = computed(() => !!selectedProject.value && !isQuoteRoute.value);
const editingId = ref<string | null>(null);
const detailDrawerOpen = computed(() => inspecting.value && editingId.value === selectedProject.value?.id);
const listArea = ref<HTMLElement | null>(null);
watch([focusId, isQuoteRoute], () => { editingId.value = null; });
function editProject(tab: 'progress' | 'timeline' | 'edit') {
  if (!selectedProject.value || !inspecting.value) return;
  detailTab.value = tab;
  editingId.value = selectedProject.value.id;
}
const quoteDrawerOpen = computed(() => !!selectedProject.value && isQuoteRoute.value);

function listQuery() {
  const { projectId, fromConversationId, sourceId, fromThreadId, fromToday, fromRecent, quoteVersionId, ...query } = route.query;
  return query;
}
async function closeProject() {
  const previous = selectedProject.value?.id;
  await router.replace({ name: 'workbench-purchases', query: listQuery(), state: customerVisit()?.state });
  await nextTick();
  if (!previous || focusId.value) return;
  const row = listArea.value?.querySelector<HTMLElement>(`[data-inquiry-id="${previous}"]`);
  if (row) {
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  } else listArea.value?.focus();
}
function returnToDiscounts() {
  void router.push({ path: ROUTES.TODAY, query: { queue: 'discounts' } });
}
function returnToRecent() {
  if (fromRecent.value) void router.push({ path: ROUTES.CUSTOMERS, query: { view: 'recent', conversation: fromRecent.value } });
}
function closeQuotes() {
  if (!isQuoteRoute.value) return;
  const { quoteVersionId, ...query } = route.query;
  if (fromDiscounts.value) delete query.fromToday;
  if (focusId.value) {
    void router.replace({ name: 'workbench-purchases', query: { ...query, projectId: focusId.value }, state: customerVisit()?.state });
  } else void closeProject();
}
function showQuoteList() {
  const { quoteVersionId, ...query } = route.query;
  if (fromDiscounts.value) delete query.fromToday;
  void router.replace({ query, state: customerVisit()?.state });
}
function openProjectDetail(project: PurchaseProjectView) {
  if (selectedProject.value?.id === project.id && !isQuoteRoute.value) return;
  // An origin message belongs to one particular inquiry. Do not keep it on another row.
  void router.push({ name: 'workbench-purchases', query: {
    ...listQuery(), projectId: project.id, fromRecent: fromRecent.value ?? undefined,
  }, state: customerVisit()?.state });
}
function openQuotesForProject(project: PurchaseProjectView, version?: string) {
  if (version !== undefined && !readId(version)) return;
  const query = project.id === selectedProject.value?.id ? route.query : listQuery();
  void router.push({
    name: 'workbench-purchase-quotes',
    params: { projectId: project.id },
    query: { ...query, projectId: project.id, quoteVersionId: version },
    state: customerVisit()?.state,
  });
}

function returnToCustomer(id: string) {
  const destination = readId(id);
  if (!destination) return;
  // Project links keep their own origin, including a different lead for the
  // same buyer. Only the scoped list can resume the profile it came from.
  const project = selectedProject.value;
  const visit = !project && destination === leadId.value ? customerVisit() : undefined;
  void router.push({
    path: routeBuilders.customerLead(destination),
    query: project ? { fromProjectId: project.id } : visit?.query ?? {},
    state: visit?.state,
  });
}

function returnToHandover() {
  void router.push({ path: ROUTES.TODAY, query: { queue: 'handovers' } });
}

const detailActionTabs = computed<TabOption[]>(() => [
  { value: 'progress', label: t('purchases.detail.actionsTabs.progress') },
  { value: 'outcome', label: t('purchases.detail.actionsTabs.outcome') },
  { value: 'edit', label: t('purchases.detail.actionsTabs.edit') },
  { value: 'timeline', label: t('purchases.detail.actionsTabs.timeline') },
]);

const assignOwnerId = ref('');

const memberSelectOptions = computed<SelectOption[]>(() =>
  (board.value?.members ?? []).map((m) => ({ value: m.id, label: m.name })),
);

const buyers = computed(() => {
  const options = new Map<string, { name: string; title: string }>();
  for (const row of allProjects.value) {
    if (row.buyerId && row.buyerName && row.state !== 'review' &&
        row.sellerCompanyId === selectedProject.value?.sellerCompanyId && !options.has(row.buyerId)) {
      options.set(row.buyerId, { name: row.buyerName, title: row.title });
    }
  }
  return options;
});
const buyerChoices = computed(() => [
  { value: '__new__', label: t('purchases.detail.enterBuyer') },
  ...Array.from(buyers.value, ([value, info]) => ({ value, label: info.name + ' · ' + info.title })),
]);
const confirmForm = reactive({
  buyerId: '__new__',
  buyerName: '',
  evidence: '',
});

const revokeBuyerReason = ref('');

const acceptForm = reactive({
  nextStep: '',
  evidence: '',
});

const outcomeForm = reactive({
  outcome: 'quote' as 'quote' | 'won' | 'lost',
  occurredAt: nowLocalInput(),
  sourceId: '__auto__',
  currency: 'USD',
  amount: '',
  transactionRef: '',
  evidence: '',
});

const editForm = reactive({
  title: '',
  productsText: '',
  participantsText: '',
  nextStep: '',
});

const showAddSourceForm = ref(false);
const addSourceForm = reactive({
  kind: 'email' as Exclude<PurchaseSourceKind, 'delivery'>,
  account: '',
  externalId: '',
  occurredAt: nowLocalInput(),
  summary: '',
});

const unlinkingSourceId = ref<string | null>(null);
const unlinkReason = ref('');
const correctionReason = ref('');
const correctionOpen = ref(false);
const conflictBase = shallowRef<PurchaseProjectView | null>(null);

type LinkIntent = { form: typeof addSourceForm; externalId: string; sourceId?: string };
const sourceToLink = ref('');
const pendingLinks = sessionStore.sessionResource('purchase-links', () => reactive(new Map<string, LinkIntent>()));
let addSourceActiveSlot: string | null = null;

function closeAddSourceForm() {
  showAddSourceForm.value = false;
  if (selectedProject.value && pendingLinks.has(selectedProject.value.id)) return;
  addSourceForm.account = '';
  addSourceForm.externalId = '';
  addSourceForm.summary = '';
}

function cancelUnlinkSource() {
  unlinkingSourceId.value = null;
  unlinkReason.value = '';
}

function syncFormsFromProject(project: PurchaseProjectView | null) {
  if (!project) return;
  sourceToLink.value = '';
  correctionReason.value = '';
  correctionOpen.value = false;
  assignOwnerId.value = project.ownerMembershipId ?? '';
  confirmForm.buyerId = '__new__';
  confirmForm.buyerName = project.buyerName ?? '';
  confirmForm.evidence = '';
  revokeBuyerReason.value = '';
  acceptForm.nextStep = project.nextStep ?? '';
  acceptForm.evidence = '';
  outcomeForm.outcome = 'quote';
  outcomeForm.occurredAt = nowLocalInput();
  outcomeForm.sourceId = '__auto__';
  outcomeForm.currency = 'USD';
  outcomeForm.amount = '';
  outcomeForm.transactionRef = '';
  outcomeForm.evidence = '';
  editForm.title = project.title;
  editForm.productsText = project.products.join(', ');
  editForm.participantsText = project.participants.join(', ');
  editForm.nextStep = project.nextStep ?? '';
  const pending = pendingLinks.get(project.id);
  showAddSourceForm.value = !!pending;
  Object.assign(addSourceForm, pending?.form ?? {
    kind: 'email', account: '', externalId: '', occurredAt: nowLocalInput(), summary: '',
  });
  unlinkingSourceId.value = null;
  unlinkReason.value = '';
}

watch(
  [() => selectedProject.value?.id, () => selectedProject.value?.version],
  ([id], [previousId]) => {
    if (id !== previousId) {
      detailTab.value = 'progress';
      conflictBase.value = null;
    }
    if (conflictBase.value?.id === id && id) return;
    syncFormsFromProject(selectedProject.value);
  },
  { immediate: true },
);

const projectSources = computed<PurchaseSourceView[]>(() => {
  const p = selectedProject.value;
  if (!p) return [];
  return linkedSources(p, sourcesById.value);
});
const siblingProjects = computed(() => selectedProject.value
  ? siblingInquiries(selectedProject.value, allProjects.value.filter(p => !leadId.value || p.relatedLead)) : []);
const inquirySources = computed(() => projectSources.value.filter(source => source.origin !== 'delivery'));

// On version conflict, let the user compare their input with the current server record.
function reviewVersion(keepDraft: boolean) {
  const before = conflictBase.value;
  const latest = selectedProject.value;
  if (!latest || !before || latest.id !== before.id || boardQuery.isFetching.value) return;
  conflictBase.value = null;
  if (!keepDraft) {
    syncFormsFromProject(latest);
    return;
  }
  if (editForm.title === before.title) editForm.title = latest.title;
  if (editForm.nextStep === before.nextStep) editForm.nextStep = latest.nextStep;
  if (editForm.participantsText === before.participants.join(', ')) editForm.participantsText = latest.participants.join(', ');
  if (editForm.productsText === before.products.join(', ')) editForm.productsText = latest.products.join(', ');
  if (acceptForm.nextStep === before.nextStep) acceptForm.nextStep = latest.nextStep;
  if (confirmForm.buyerName === (before.buyerName ?? '')) confirmForm.buyerName = latest.buyerName ?? '';
  if (before.currentOutcomeId !== latest.currentOutcomeId) {
    correctionReason.value = '';
    correctionOpen.value = false;
  }
  if (unlinkingSourceId.value && !latest.sourceIds.includes(unlinkingSourceId.value)) cancelUnlinkSource();
  if (before.buyerId !== latest.buyerId) confirmForm.buyerId = '__new__';
  if (outcomeForm.sourceId !== '__auto__' && !eligibleOutcomeSources.value.some(row => row.id === outcomeForm.sourceId)) {
    outcomeForm.sourceId = '__auto__';
  }
}

const eligibleOutcomeSources = computed(() => {
  const last = selectedProject.value?.events.findLast(event => event.kind === 'accepted');
  const ids = last?.detail.inquiryIds ?? last?.detail.sourceIds;
  return projectSources.value.filter(source =>
    source.kind !== 'delivery' && Array.isArray(ids) && ids.includes(source.id),
  );
});
const mayAcceptProject = computed(() => {
  const project = selectedProject.value;
  return !!project && project.state === 'pending' && !!project.buyerId && !!project.ownerMembershipId &&
    projectSources.value.some(source => source.kind !== 'delivery');
});
const mayRecordOutcome = computed(() => {
  const project = selectedProject.value;
  return !!project && !!project.buyerId && !!project.ownerMembershipId &&
    (project.state === 'accepted' || project.state === 'quoted');
});

const outcomeSourceOptions = computed<SelectOption[]>(() => [
  { value: '__auto__', label: t('purchases.detail.outcomeSourceAuto') },
  ...eligibleOutcomeSources.value.map((s) => ({
    value: s.id,
    label: `[${safeT(`purchases.sourceKinds.${s.kind}`, t('purchases.sourceKinds.other'))}] ${sourceAccount(s)}`,
  })),
]);

const outcomeTypeOptions = computed<SelectOption[]>(() => [
  { value: 'quote', label: t('purchases.detail.outcomeQuote') },
  { value: 'won', label: t('purchases.detail.outcomeWon') },
  { value: 'lost', label: t('purchases.detail.outcomeLost') },
]);

// 认领项目（必带正整数乐观锁 version）
const claimMutation = useMutation({
  mutationFn: (project: PurchaseProjectView) => {
    if (generation !== sessionStore.sessionGeneration || purchaseMode.value !== 'active') throw new Error(t('purchases.checkIntent'));
    const commandId = locker.acquire(`claim:${project.id}`);
    return claimPurchaseProject(project.id, project.version, commandId, commandId);
  },
  onSuccess: async (_res, project) => {
    locker.release(`claim:${project.id}`);
    toast.success(t('purchases.detail.claimedToast'));
    await refreshWorkspace();
  },
  onError: (err, project) => {
    locker.settleError(`claim:${project.id}`, err);
    handlePurchaseError(err);
  },
});

// 指派负责人（仅 Admin 可见，Member 严禁调用，必带乐观锁 version）
let assignActiveSlot: string | null = null;
const assignMutation = useMutation({
  mutationFn: () => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));
    if (!canManageMode.value) {
      throw new ApiError({
        status: 403,
        code: 'FORBIDDEN',
        message: t('purchases.errors.permissionDenied'),
      });
    }
    if (generation !== sessionStore.sessionGeneration || purchaseMode.value !== 'active') throw new Error(t('purchases.checkIntent'));
    const slotKey = `assign:${project.id}`;
    assignActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return assignPurchaseProject(
      project.id,
      project.version,
      assignOwnerId.value,
      commandId,
      commandId,
    );
  },
  onSuccess: async () => {
    if (assignActiveSlot) {
      locker.release(assignActiveSlot);
      assignActiveSlot = null;
    }
    toast.success(t('purchases.detail.assignedToast'));
    await refreshWorkspace();
  },
  onError: (err) => {
    if (assignActiveSlot) {
      locker.settleError(assignActiveSlot, err);
      assignActiveSlot = null;
    }
    handlePurchaseError(err);
  },
});

// 确认采购买家（带 version）
let confirmBuyerActiveSlot: string | null = null;
const confirmBuyerMutation = useMutation({
  mutationFn: () => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));
    const buyerId = !project.buyerId && confirmForm.buyerId !== '__new__' ? confirmForm.buyerId : undefined;
    const buyerName = buyerId ? buyers.value.get(buyerId)?.name : confirmForm.buyerName.trim();
    const evidence = confirmForm.evidence.trim();
    if (!buyerName || !evidence) {
      throw new Error(t('purchases.detail.outcomeEvidenceValidation'));
    }
    const slotKey = `confirm-buyer:${project.id}`;
    confirmBuyerActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return submitPurchase(
      {
        commandId,
        kind: 'confirm',
        ...(buyerId ? { buyerId } : {}),
        projectId: project.id,
        version: project.version,
        buyerName,
        evidence,
      },
      commandId,
    );
  },
  onSuccess: async () => {
    if (confirmBuyerActiveSlot) {
      locker.release(confirmBuyerActiveSlot);
      confirmBuyerActiveSlot = null;
    }
    toast.success(t('purchases.detail.confirmBuyerToast'));
    await refreshWorkspace();
  },
  onError: (err) => {
    if (confirmBuyerActiveSlot) {
      locker.settleError(confirmBuyerActiveSlot, err);
      confirmBuyerActiveSlot = null;
    }
    handlePurchaseError(err);
  },
});

// 撤销买方确认（带 version）
let revokeBuyerActiveSlot: string | null = null;
const revokeBuyerMutation = useMutation({
  mutationFn: () => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));
    const reason = revokeBuyerReason.value.trim();
    if (!reason) throw new Error(t('purchases.detail.outcomeEvidenceValidation'));
    const slotKey = `revoke-buyer:${project.id}`;
    revokeBuyerActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return submitPurchase(
      {
        commandId,
        kind: 'revoke',
        projectId: project.id,
        version: project.version,
        reason,
      },
      commandId,
    );
  },
  onSuccess: async () => {
    if (revokeBuyerActiveSlot) {
      locker.release(revokeBuyerActiveSlot);
      revokeBuyerActiveSlot = null;
    }
    toast.success(t('purchases.detail.revokeBuyerToast'));
    await refreshWorkspace();
  },
  onError: (err) => {
    if (revokeBuyerActiveSlot) {
      locker.settleError(revokeBuyerActiveSlot, err);
      revokeBuyerActiveSlot = null;
    }
    handlePurchaseError(err);
  },
});

// 正式接手立项（带 version）
let acceptActiveSlot: string | null = null;
const acceptProjectMutation = useMutation({
  mutationFn: () => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));
    if (!mayAcceptProject.value || !canWriteProject(project)) throw new Error(t('purchases.detail.acceptDesc'));
    const nextStep = acceptForm.nextStep.trim();
    const evidence = acceptForm.evidence.trim();
    if (!nextStep || !evidence) {
      throw new Error(t('purchases.detail.outcomeEvidenceValidation'));
    }
    const slotKey = `accept:${project.id}`;
    acceptActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return submitPurchase(
      {
        commandId,
        kind: 'accept',
        projectId: project.id,
        version: project.version,
        nextStep,
        evidence,
      },
      commandId,
    );
  },
  onSuccess: async () => {
    if (acceptActiveSlot) {
      locker.release(acceptActiveSlot);
      acceptActiveSlot = null;
    }
    toast.success(t('purchases.detail.acceptToast'));
    await refreshWorkspace();
  },
  onError: (err) => {
    if (acceptActiveSlot) {
      locker.settleError(acceptActiveSlot, err);
      acceptActiveSlot = null;
    }
    handlePurchaseError(err);
  },
});

// 记录报价 / 赢单 / 输单（严格贴合后端 commandSchema：won 必带 currency+amount+transactionRef，非 won 严禁传）
let outcomeActiveSlot: string | null = null;
const outcomeMutation = useMutation({
  mutationFn: () => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));
    const evidence = outcomeForm.evidence.trim();
    if (!evidence) throw new Error(t('purchases.detail.outcomeEvidenceValidation'));

    if (!mayRecordOutcome.value || !canWriteProject(project)) throw new Error(t('purchases.detail.outcomePrerequisite'));
    const isWon = outcomeForm.outcome === 'won';
    const currency = outcomeForm.currency.trim().toUpperCase();
    const amount = outcomeForm.amount.trim();
    const transactionRef = outcomeForm.transactionRef.trim();

    if (
      isWon &&
      (!/^[A-Z]{3}$/.test(currency) || !DECIMAL_RE.test(amount) || Number(amount) <= 0 || !transactionRef)
    ) {
      throw new Error(t('purchases.detail.outcomeWonValidation'));
    }

    const occurredAt = toIsoOffset(outcomeForm.occurredAt);
    const slotKey = `outcome:${project.id}:${outcomeForm.outcome}`;
    outcomeActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return submitPurchase(
      {
        commandId,
        kind: 'outcome',
        projectId: project.id,
        version: project.version,
        outcome: outcomeForm.outcome,
        occurredAt,
        evidence,
        ...(outcomeForm.sourceId !== '__auto__' ? { sourceId: outcomeForm.sourceId } : {}),
        ...(isWon ? { currency, amount, transactionRef } : {}),
      },
      commandId,
    );
  },
  onSuccess: async () => {
    if (outcomeActiveSlot) {
      locker.release(outcomeActiveSlot);
      outcomeActiveSlot = null;
    }
    toast.success(t('purchases.detail.outcomeToast'));
    await refreshWorkspace();
  },
  onError: (err) => {
    if (outcomeActiveSlot) {
      locker.settleError(outcomeActiveSlot, err);
      outcomeActiveSlot = null;
    }
    handlePurchaseError(err);
  },
});

const correctOutcomeMutation = useMutation({
  mutationFn: (input: { projectId: string; version: number; eventId: string; reason: string }) => {
    const project = selectedProject.value;
    if (!project || !canWriteProject(project) || !input.reason || project.id !== input.projectId ||
        project.currentOutcomeId !== input.eventId || project.version !== input.version) {
      throw new Error(t('purchases.errors.versionConflictDesc'));
    }
    const commandId = locker.acquire('correct:' + input.eventId);
    return submitPurchase({ kind: 'correct', commandId, ...input }, commandId);
  },
  onSuccess: async (_result, input) => {
    locker.release('correct:' + input.eventId);
    if (generation !== sessionStore.sessionGeneration) return;
    if (selectedProject.value?.id === input.projectId) {
      correctionReason.value = '';
      correctionOpen.value = false;
    }
    toast.success(t('purchases.detail.corrected'));
    await refreshWorkspace();
  },
  onError: (error, input) => {
    locker.settleError('correct:' + input.eventId, error);
    handlePurchaseError(error);
  },
});

function correctCurrentOutcome() {
  const project = selectedProject.value;
  if (!project?.currentOutcomeId || !correctionOpen.value || !correctionReason.value.trim() || conflictBase.value) return;
  correctOutcomeMutation.mutate({
    projectId: project.id,
    version: project.version,
    eventId: project.currentOutcomeId,
    reason: correctionReason.value.trim(),
  });
}

// 编辑项目（带 version）
let editActiveSlot: string | null = null;
const editProjectMutation = useMutation({
  mutationFn: () => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));
    const title = editForm.title.trim();
    const nextStep = editForm.nextStep.trim();
    if (!title || !nextStep) {
      throw new Error(t('purchases.create.validationTitleRequired'));
    }
    const slotKey = `edit:${project.id}`;
    editActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return submitPurchase(
      {
        commandId,
        kind: 'edit',
        projectId: project.id,
        version: project.version,
        title,
        products: parseList(editForm.productsText),
        participants: parseList(editForm.participantsText),
        nextStep,
      },
      commandId,
    );
  },
  onSuccess: async () => {
    if (editActiveSlot) {
      locker.release(editActiveSlot);
      editActiveSlot = null;
    }
    toast.success(t('purchases.detail.editSavedToast'));
    await refreshWorkspace();
  },
  onError: (err) => {
    if (editActiveSlot) {
      locker.settleError(editActiveSlot, err);
      editActiveSlot = null;
    }
    handlePurchaseError(err);
  },
});

const linkChoices = computed<SelectOption[]>(() => {
  const project = selectedProject.value;
  if (!project) return [];
  const sources = [...selectableSources.value.values()].filter(source => source.sellerCompanyId === project.sellerCompanyId &&
    !project.sourceIds.includes(source.id)).map(source => ({ value: 'source:' + source.id, label: describeSource(source) }));
  const deliveries = (board.value?.deliveries ?? []).filter(row =>
    (!row.sellerCompanyId || row.sellerCompanyId === project.sellerCompanyId) && !project.deliveryIds.includes(row.id));
  return [...sources, ...deliveries.map(row => ({
    value: 'delivery:' + row.id,
    label: [t('purchases.sourceNotes.LeadQualified'), row.companyName, row.leadId.slice(0, 6)].filter(Boolean).join(' · '),
  }))];
});

const linkExisting = useMutation({
  mutationFn: (input: { projectId: string; version: number; choice: string }) => {
    const project = selectedProject.value;
    const [kind, id] = input.choice.split(':');
    if (!project || project.id !== input.projectId || project.version !== input.version || !canWriteProject(project) ||
        !id || !linkChoices.value.some(item => item.value === input.choice)) throw new Error(t('purchases.links.unavailable'));
    const commandId = locker.acquire('link-existing:' + input.projectId + ':' + input.choice);
    return submitPurchase({
      kind: 'link', commandId, projectId: project.id, version: project.version,
      ...(kind === 'delivery' ? { deliveryId: id } : { sourceId: id }),
    }, commandId);
  },
  onSuccess: async (_result, input) => {
    locker.release('link-existing:' + input.projectId + ':' + input.choice);
    if (generation !== sessionStore.sessionGeneration) return;
    if (selectedProject.value?.id === input.projectId) sourceToLink.value = '';
    toast.success(t('purchases.detail.addSourceToast'));
    await refreshWorkspace();
  },
  onError: (err, input) => {
    locker.settleError('link-existing:' + input.projectId + ':' + input.choice, err);
    handlePurchaseError(err);
  },
});

// 补充新来询并关联至当前项目（intake -> link，带 version + 两步幂等暂存）
const addAndLinkSourceMutation = useMutation({
  mutationFn: async () => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));

    if (!canWriteProject(project)) throw new Error(t('purchases.checkIntent'));
    const intent: LinkIntent = pendingLinks.get(project.id) ?? {
      form: { ...addSourceForm }, externalId: addSourceForm.externalId.trim() || createUuidV4(),
    };
    let sourceId = intent.sourceId;
    if (!sourceId) {
      const account = addSourceForm.account.trim();
      const summary = addSourceForm.summary.trim();
      if (!account || !summary) {
        throw new Error(t('purchases.create.validationSourceRequired'));
      }
      const occurredAt = toIsoOffset(addSourceForm.occurredAt);
      pendingLinks.set(project.id, intent);
      const intakeSlot = `add-source-intake:${project.id}`;
      addSourceActiveSlot = intakeSlot;
      const intakeCmd = locker.acquire(intakeSlot);
      const intakeRes = await submitPurchase(
        {
          commandId: intakeCmd,
          kind: 'intake',
          projectId: project.id,
          source: {
            kind: addSourceForm.kind,
            account,
            externalId: intent.externalId,
            summary,
            occurredAt,
          },
        },
        intakeCmd,
      );
      locker.release(intakeSlot);
      addSourceActiveSlot = null;
      sourceId = intakeRes.sourceId!;
      pendingLinks.set(project.id, { ...intent, sourceId });
    }

    if (purchaseMode.value !== 'active') throw new Error(t('purchases.checkIntent'));
    const linkSlot = `add-source-link:${project.id}`;
    addSourceActiveSlot = linkSlot;
    const linkCmd = locker.acquire(linkSlot);
    return submitPurchase(
      {
        commandId: linkCmd,
        kind: 'link',
        projectId: project.id,
        version: project.version,
        sourceId,
      },
      linkCmd,
    );
  },
  onSuccess: async () => {
    if (addSourceActiveSlot) {
      pendingLinks.delete(addSourceActiveSlot.split(':')[1]!);
      locker.release(addSourceActiveSlot);
    }
    closeAddSourceForm();
    toast.success(t('purchases.detail.addSourceToast'));
    await refreshWorkspace();
  },
  onError: (err) => {
    if (addSourceActiveSlot) {
      const failedSlot = addSourceActiveSlot;
      addSourceActiveSlot = null;
      const stillLocked = locker.settleError(failedSlot, err);
      if (!stillLocked && failedSlot.startsWith('add-source-intake:')) {
        pendingLinks.delete(failedSlot.split(':')[1]!);
      }
    }
    handlePurchaseError(err);
  },
});

// 解除来源关联（带 version）
let unlinkActiveSlot: string | null = null;
const unlinkSourceMutation = useMutation({
  mutationFn: (sourceId: string) => {
    const project = selectedProject.value;
    if (!project) throw new Error(t('purchases.errors.noProject'));
    const reason = unlinkReason.value.trim();
    if (!reason) throw new Error(t('purchases.detail.outcomeEvidenceValidation'));
    const slotKey = `unlink:${project.id}:${sourceId}`;
    unlinkActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return submitPurchase(
      {
        commandId,
        kind: 'unlink',
        projectId: project.id,
        version: project.version,
        sourceId,
        reason,
      },
      commandId,
    );
  },
  onSuccess: async () => {
    if (unlinkActiveSlot) {
      locker.release(unlinkActiveSlot);
      unlinkActiveSlot = null;
    }
    toast.success(t('purchases.detail.unlinkToast'));
    unlinkingSourceId.value = null;
    unlinkReason.value = '';
    await refreshWorkspace();
  },
  onError: (err) => {
    if (unlinkActiveSlot) {
      locker.settleError(unlinkActiveSlot, err);
      unlinkActiveSlot = null;
    }
    handlePurchaseError(err);
  },
});

watch(detailDrawerOpen, (isOpen) => {
  if (!isOpen && !addAndLinkSourceMutation.isPending.value) {
    closeAddSourceForm();
  }
  if (!isOpen && !unlinkSourceMutation.isPending.value) {
    cancelUnlinkSource();
  }
});

function eventKindLabel(kind: string): string {
  return safeT(`purchases.detail.eventKinds.${kind}`, t('purchases.detail.otherEvent'));
}

// Only link to objects identified by the service. A purchaseBuyerId is not a leadId.
const relatedLeads = computed(() => {
  const project = selectedProject.value;
  if (!project) return [];
  const links = new Map<string, string>();
  for (const row of board.value?.deliveries ?? []) {
    if (project.deliveryIds.includes(row.id) && readId(row.leadId)) {
      links.set(row.leadId, row.companyName || t('purchases.links.customer'));
    }
  }
  if (leadId.value && project.relatedLead && !links.has(leadId.value)) {
    links.set(leadId.value, t('purchases.links.customer'));
  }
  return Array.from(links, ([id, name]) => ({ id, name }));
});
const chatSources = computed(() => projectSources.value.filter(source =>
  source.origin === 'chat' && source.kind === 'whatsapp' && readId(source.threadId),
));
const originChat = computed(() => {
  const id = readId(route.query.fromConversationId);
  if (!id) return;
  const matches = chatSources.value.filter(source => source.threadId === id);
  if (route.query.sourceId !== undefined) return matches.find(source => source.id === readId(route.query.sourceId));
  return matches.length === 1 ? matches[0] : undefined;
});
const originMail = computed(() => {
  const id = readId(route.query.fromThreadId);
  if (!id) return;
  const matches = inquirySources.value.filter(row =>
    row.origin === 'mail' && row.kind === 'email' && row.threadId === id);
  return matches.length === 1 ? matches[0] : undefined;
});
const sourceUnavailable = computed(() =>
  (route.query.sourceId !== undefined && !originChat.value) ||
  (route.query.fromThreadId !== undefined && !originMail.value) ||
  (route.query.fromConversationId !== undefined && !originChat.value));
const openingSourceId = ref<string | null>(null);

async function openSource(source: PurchaseSourceView) {
  const projectId = selectedProject.value?.id;
  const threadId = readId(source.threadId);
  if (!projectId || !threadId || openingSourceId.value || !source.projectIds.includes(projectId) ||
      !projectSources.value.some(row => row.id === source.id && row.threadId === source.threadId &&
        row.externalId === source.externalId)) return;
  const path = route.fullPath;
  const isCurrent = () => generation === sessionStore.sessionGeneration && route.fullPath === path &&
    projectId === selectedProject.value?.id && projectSources.value.some(row => row.id === source.id &&
      row.externalId === source.externalId && row.threadId === source.threadId && row.account === source.account);
  openingSourceId.value = source.id;
  try {
    if (source.origin === 'chat' && source.kind === 'whatsapp') {
      const original = await readPurchaseSourceMessage(source.id);
      if (!isCurrent()) return;
      if (!verifiedMessage(source, original)) {
        toast.warning(t('purchases.links.unavailable'));
        return;
      }
      await router.push({ path: ROUTES.INBOX, query: {
        tab: 'whatsapp', conversationId: threadId, projectId, sourceId: source.id,
      } });
    } else if (source.origin === 'mail' && source.kind === 'email') {
      const mail = await getInboundThreadDetail(threadId);
      if (!isCurrent()) return;
      if (mail.id !== threadId || !mail.relatedPurchaseProjects.some(project => project.id === projectId)) {
        toast.warning(t('purchases.links.unavailable'));
        return;
      }
      await router.push({ path: ROUTES.INBOX, query: { tab: 'email', threadId } });
    }
  } catch {
    if (isCurrent()) toast.warning(t('purchases.links.unavailable'));
  } finally {
    openingSourceId.value = null;
  }
}
</script>

<template>
  <div class="inquiry-space mx-auto w-full min-w-0 bg-surface">
    <div v-if="!quoteDrawerOpen" class="inquiry-layout" :class="{ 'with-inspector': inspecting }">
    <div ref="listArea" tabindex="-1" class="inquiry-collection min-w-0 space-y-4 px-4 pb-5 outline-none sm:px-6 sm:pb-6">
    <p v-if="otherPendingActions || pendingLinks.size" class="gs-panel-brass p-3 text-sm">
      {{ t('purchases.checkIntent') }}
    </p>
    <header class="-mx-4 flex min-h-[50px] flex-wrap items-center justify-between gap-3 border-b border-border-subtle bg-surface px-4 py-2 sm:-mx-6 sm:px-6">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="font-display text-[24px] font-semibold tracking-tight text-ink-primary">
          {{ t('purchases.pageTitle') }}
        </h1>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <UiButton v-if="canManageMode && purchaseMode !== 'active'" variant="outline" size="sm" @click="openModeSwitchDialog('active')">
          <PlayCircle :size="14" aria-hidden="true" />
          {{ purchaseMode === 'paused' ? t('purchases.mode.resumeBtn') : t('purchases.mode.switchToActiveBtn') }}
        </UiButton>
        <UiButton v-if="viewingHistory" variant="outline" size="sm" @click="toggleHistory">
          {{ t('purchases.legacy.current') }}
        </UiButton>
        <UiDropdown :items="moreItems">
          <button type="button" class="inline-flex size-8 cursor-pointer items-center justify-center rounded-sm text-ink-secondary hover:bg-surface-hover"
            :aria-label="t('purchases.desk.more')" :title="t('purchases.desk.more')">
            <RefreshCw v-if="boardQuery.isFetching.value" :size="15" class="animate-spin" aria-hidden="true" />
            <Ellipsis v-else :size="18" aria-hidden="true" />
          </button>
        </UiDropdown>
        <!-- active 态主行动：新建采购项目 -->
        <UiButton
          v-if="canStartCreation && !isQuoteRoute"
          :disabled="checkingInquiry"
          variant="primary"
          size="sm"
          @click="openCreateDialog"
        >
          <Plus :size="15" aria-hidden="true" />
          {{ t('purchases.filters.createProjectBtn') }}
        </UiButton>
      </div>
    </header>

    <div v-if="checkingInquiry || transferIssue" class="gs-panel-brass flex flex-wrap items-center gap-2 p-3 text-xs" role="status">
      <span>{{ checkingInquiry ? t('purchases.inquiry.verifying') : transferIssue }}</span>
      <template v-if="!checkingInquiry">
        <UiButton v-for="id in registeredProjects" :key="id" variant="outline" size="xs"
          @click="transferIssue = ''; router.push({ path: ROUTES.PURCHASES, query: { projectId: id } })">
          {{ t('purchases.board.openDetailBtn') }} · {{ id.slice(0, 8) }}
        </UiButton>
        <UiButton variant="outline" size="xs" @click="router.push({ path: ROUTES.SOCIAL, query: { tab: 'history' } })">
          {{ t('purchases.inquiry.back') }}
        </UiButton>
        <UiButton variant="ghost" size="xs" @click="transferIssue = ''">{{ t('common.close') }}</UiButton>
      </template>
    </div>
    <section v-if="unfinishedDrafts.length" class="gs-panel-brass space-y-3 p-3 text-xs">
      <h2 class="font-semibold">{{ t('purchases.recovery.title') }}</h2>
      <p v-if="hasUnknownSubmission">{{ t('purchases.recovery.scope') }}</p>
      <div v-for="item in unfinishedDrafts" :key="item.key" class="space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <strong class="break-words">{{ item.form.title }}</strong>
          <span v-if="item.inquiry">{{ item.inquiry.platform }} · {{ t('purchases.inquiry.reference', {
            task: item.inquiry.taskId.slice(0, 8), comment: item.inquiry.id.slice(0, 8),
          }) }}</span>
          <template v-if="requests.has(item.pendingKey)">
            <span>{{ t(requests.get(item.pendingKey)?.kind === 'intake'
              ? 'purchases.recovery.intake' : 'purchases.recovery.open') }}</span>
            <UiButton variant="outline" size="xs" @click="inspectDraft(item)">{{ t('purchases.recovery.inspect') }}</UiButton>
            <span class="select-all break-all text-ink-secondary">{{ t('purchases.recovery.reference', { id: item.pendingKey }) }}</span>
          </template>
          <template v-else>
            <span>{{ t('purchases.recovery.recorded') }}</span>
            <UiButton v-if="canStartCreation" variant="outline" size="xs"
              :disabled="checkingInquiry" @click="resumeDraft(item)">{{ t('purchases.recovery.resume') }}</UiButton>
          </template>
        </div>
        <div v-if="inspection && inspection.id === item.pendingKey" role="status" class="flex flex-wrap items-center gap-2">
          <span>{{ inspection.message }}</span>
          <UiButton v-for="id in inspection.projectIds" :key="id" variant="outline" size="xs"
            @click="router.push({ path: ROUTES.PURCHASES, query: { projectId: id, leadId: item.lead ?? undefined } })">
            {{ t('purchases.board.openDetailBtn') }} · {{ id.slice(0, 8) }}
          </UiButton>
          <UiButton v-if="inspection.next" variant="outline" size="xs" @click="inspectDraft(item, true)">
            {{ t('purchases.recovery.next') }}
          </UiButton>
        </div>
      </div>
    </section>
    <div v-if="missingProject" role="alert" class="gs-panel-brass flex flex-wrap items-center gap-3 p-3 text-sm">
      <span>{{ invalidQuote ? t('purchases.desk.missingVersion') : t('purchases.links.missing') }}</span>
      <UiButton v-if="fromDiscounts" variant="outline" size="xs" @click="returnToDiscounts">{{ t('purchases.desk.today') }}</UiButton>
      <UiButton v-if="fromRecent" variant="outline" size="xs" @click="returnToRecent">{{ t('purchases.desk.recent') }}</UiButton>
      <UiButton v-if="fromHandover" variant="outline" size="xs" @click="returnToHandover">
        {{ t('purchases.links.handover') }}
      </UiButton>
      <UiButton variant="outline" size="xs" @click="router.replace(ROUTES.PURCHASES)">
        {{ t('purchases.links.allProjects') }}
      </UiButton>
    </div>
    <div v-if="leadId && !isQuoteRoute" class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
      <UiBadge tone="info">{{ t('purchases.links.related') }}</UiBadge>
      <UiButton variant="ghost" size="xs" @click="returnToCustomer(leadId)">
        {{ t('purchases.links.customer') }}
      </UiButton>
      <UiButton variant="ghost" size="xs" @click="router.replace(ROUTES.PURCHASES)">
        {{ t('purchases.links.allProjects') }}
      </UiButton>
    </div>

    <!-- ==================== 首屏加载 / 错误态 ==================== -->
    <div
      v-if="boardQuery.isPending.value"
      class="gs-card flex items-center justify-center gap-3 py-20 text-sm text-ink-muted"
    >
      <RefreshCw :size="16" class="animate-spin" aria-hidden="true" />
      <span>{{ t('purchases.loading') }}</span>
    </div>

    <div
      v-else-if="boardQuery.isError.value && !boardQuery.isFetchNextPageError.value"
      class="gs-panel-cinnabar flex flex-wrap items-center justify-between gap-4 px-5 py-4"
    >
      <div class="space-y-0.5">
        <p class="text-sm font-semibold">{{ t('purchases.loadFailedTitle') }}</p>
        <p class="text-xs opacity-90">{{ t('purchases.loadFailedDesc') }}</p>
      </div>
      <UiButton variant="outline" size="sm" @click="boardQuery.refetch()">
        {{ t('purchases.retry') }}
      </UiButton>
    </div>

    <div v-else-if="isQuoteRoute" class="flex flex-wrap gap-2 text-sm text-ink-secondary" role="status">
      <template v-if="!missingProject">{{ t('purchases.quotes.loading') }}</template>
    </div>
    <template v-else-if="legacyView">
      <section v-if="legacyWritable" class="flex flex-wrap items-center justify-between gap-4 rounded-md border border-brass-border bg-brass-bg/60 px-4 py-3 text-ink-secondary" role="status">
        <div class="flex items-start gap-3">
          <ShieldAlert :size="18" class="mt-0.5 shrink-0" aria-hidden="true" />
          <div class="space-y-1">
            <h2 class="text-sm font-semibold">
              {{ t('purchases.mode.legacyBannerTitle') }}
            </h2>
            <p class="text-xs leading-relaxed">
              {{ t('purchases.mode.legacyBannerDesc') }}
              {{
                canManageMode
                  ? t('purchases.mode.legacyBannerAdminHint')
                  : t('purchases.mode.legacyBannerMemberHint')
              }}
            </p>
          </div>
        </div>
        <LegacyOpportunityActions v-if="promotableLead" :key="promotableLead.id" :lead="promotableLead" @saved="openLegacyDetail" />
        <p v-else-if="leadId && !relatedLegacyId && !legacyLeadQuery.isFetching.value" class="text-xs">
          {{ t('purchases.legacy.notQualified') }}
        </p>
      </section>
      <p v-else role="status" class="gs-panel-brass p-3 text-xs">{{ t('purchases.legacy.detailDrawerDesc') }}</p>

      <!-- 旧商机筛选条 -->
      <section class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <h3 class="text-sm font-semibold text-ink-primary">
            {{ legacyWritable ? t('purchases.legacy.currentList') : t('purchases.legacy.sectionTitle') }}
          </h3>
          <span v-if="!legacyWritable" class="gs-triad-slate">{{ t('purchases.legacy.readOnlyTag') }}</span>
        </div>

        <div class="flex flex-wrap items-center gap-2.5">
          <div class="relative w-64">
            <Search
              :size="14"
              class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted"
              aria-hidden="true"
            />
            <UiInput
              v-model="legacySearch"
              class="h-8.5 pl-8.5 text-xs"
              :placeholder="t('purchases.legacy.searchPlaceholder')"
            />
          </div>
          <UiSelect v-model="legacyStateFilter" :options="legacyStateOptions" />
        </div>
      </section>

      <!-- 旧商机只读表格 -->
      <section class="gs-table-shell">
        <div
          v-if="leadId ? relatedLegacyId && scopedLegacyQuery.isPending.value : legacyQgosQuery.isPending.value"
          class="flex items-center justify-center gap-2 py-14 text-xs text-ink-muted"
        >
          <RefreshCw :size="15" class="animate-spin" aria-hidden="true" />
          <span>{{ t('purchases.loading') }}</span>
        </div>

        <div
          v-else-if="leadId ? scopedLegacyQuery.isError.value : legacyQgosQuery.isError.value && !legacyQgosQuery.isFetchNextPageError.value"
          role="alert" class="gs-panel-brass flex items-center justify-between gap-2 p-3 text-sm"
        >
          {{ t('purchases.loadFailedTitle') }}
          <UiButton variant="outline" size="xs" @click="leadId ? scopedLegacyQuery.refetch() : legacyQgosQuery.refetch()">{{ t('purchases.retry') }}</UiButton>
        </div>
        <div
          v-else-if="legacyItems.length === 0"
          class="flex flex-col items-center justify-center px-6 py-16 text-center"
        >
          <GainosOpticalIcon name="proof" :size="36" />
          <h4 class="mt-3 text-sm font-semibold text-ink-primary">
            {{ t('purchases.legacy.emptyTitle') }}
          </h4>
          <p class="mt-1 text-xs text-ink-secondary">
            {{ t('purchases.legacy.emptyDesc') }}
          </p>
        </div>

        <div v-else class="overflow-x-auto">
          <table class="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead class="gs-table-head">
              <tr>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.legacy.colTitle') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.legacy.colState') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.legacy.colScore') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.legacy.colDecision') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.legacy.colNextStep') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.legacy.colUpdated') }}</th>
                <th class="px-4 py-2.5 text-right font-medium">{{ t('purchases.legacy.colAction') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="item in legacyItems"
                :key="item.id"
                class="gs-table-row cursor-pointer"
                @click="openLegacyDetail(item.id)"
              >
                <td class="px-4 py-3 font-medium text-ink-primary">
                  <div class="max-w-xs truncate">{{ item.title }}</div>
                  <div class="mt-0.5 font-mono text-[11px] text-ink-muted">
                    {{ item.leadRef }}
                  </div>
                </td>
                <td class="px-4 py-3">
                  <UiBadge :tone="legacyStateTone(item.state)">
                    {{ legacyStateLabel(item.state) }}
                  </UiBadge>
                </td>
                <td class="px-4 py-3 text-ink-secondary gs-tabular">
                  {{ item.score !== null ? item.score : t('purchases.legacy.noDataDash') }}
                </td>
                <td class="px-4 py-3 text-ink-secondary">
                  {{ decisionLabel(item.sao?.state) }}
                </td>
                <td class="max-w-xs truncate px-4 py-3 text-ink-secondary">
                  {{ item.nextStep || t('purchases.legacy.noDataDash') }}
                </td>
                <td class="px-4 py-3 text-ink-muted gs-tabular">
                  {{ formatDateTime(item.updatedAt) }}
                </td>
                <td class="px-4 py-3 text-right">
                  <UiButton
                    variant="outline"
                    size="xs"
                    @click.stop="openLegacyDetail(item.id)"
                  >
                    <Eye :size="13" aria-hidden="true" />
                    {{ t('purchases.legacy.viewDetailBtn') }}
                  </UiButton>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="!leadId && legacyQgosQuery.hasNextPage.value"
          class="flex justify-center border-t border-border-subtle bg-shell px-4 py-3"
        >
          <UiButton
            variant="outline"
            size="xs"
            :loading="legacyQgosQuery.isFetching.value"
            @click="legacyQgosQuery.fetchNextPage()"
          >
            {{ t('purchases.legacy.loadMore') }}
          </UiButton>
        </div>
      </section>
    </template>

    <!-- ==================== 分支 B：mode === 'active' | 'paused' 一客多单工作台 ==================== -->
    <template v-else>
      <!-- paused 态醒目暂停提示条 -->
      <section
        v-if="purchaseMode === 'paused'"
        class="flex items-center gap-4 rounded-md border border-brass-border bg-brass-bg/60 px-4 py-3 text-ink-secondary" role="status"
      >
        <div class="flex items-start gap-3">
          <AlertTriangle :size="18" class="mt-0.5 shrink-0" aria-hidden="true" />
          <div class="space-y-0.5">
            <h2 class="text-sm font-semibold">{{ t('purchases.mode.pausedBannerTitle') }}</h2>
            <p class="text-xs leading-relaxed">
              {{ t('purchases.mode.pausedBannerDesc') }}
              <template v-if="canManageMode">
                {{ t('purchases.mode.pausedBannerAdminHint') }}
              </template>
            </p>
          </div>
        </div>
      </section>

      <section v-if="showReport && !leadId && !hasActiveFilters" class="flex flex-wrap items-baseline gap-x-6 gap-y-2 text-xs">
        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.totalProjects') }}</p>
          <p class="text-sm font-semibold text-ink-primary gs-tabular">
            {{ reportTotals?.projects ?? allProjects.length }}
          </p>
        </div>

        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.acceptedProjects') }}</p>
          <p class="text-sm font-semibold text-ink-primary gs-tabular">
            {{ reportTotals?.accepted ?? '—' }}
          </p>
        </div>

        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.quotedProjects') }}</p>
          <p class="text-sm font-semibold text-brand-primary gs-tabular">
            {{ reportTotals?.quoted ?? '—' }}
          </p>
        </div>

        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.wonProjects') }}</p>
          <p class="text-sm font-semibold text-pine-ink gs-tabular">
            {{ reportTotals?.won ?? '—' }}
          </p>
        </div>

        <div class="flex min-w-0 flex-wrap items-baseline gap-2">
          <div class="flex items-center justify-between gap-2">
            <p class="text-xs text-ink-muted">{{ t('purchases.summary.wonAmounts') }}</p>
            <span
              v-if="(reportTotals?.unattributed ?? 0) > 0"
              class="text-[11px] text-brass-ink gs-tabular"
            >
              {{ t('purchases.summary.unattributedHint', { count: reportTotals?.unattributed ?? 0 }) }}
            </span>
          </div>
          <p class="break-words text-sm font-semibold text-ink-primary gs-tabular">
            {{ formattedWonAmounts }}
          </p>
        </div>
      </section>

      <section class="space-y-3" :aria-label="t('purchases.desk.filters')">
        <div class="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <button v-for="item in primaryStages" :key="item.value" type="button" :aria-pressed="stageFilter === item.value"
              class="gs-motion-press inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-sm px-2.5 text-[13px]"
              :class="stageFilter === item.value ? 'bg-surface-subtle font-semibold text-ink-primary' : 'text-ink-secondary hover:bg-surface-hover'"
              @click="stageFilter = item.value">
              {{ item.label }} <span class="gs-tabular text-[11px] font-medium text-ink-muted">{{ stageCounts[item.value] ?? 0 }}</span>
            </button>
          </div>
          <div class="flex min-w-[12rem] flex-1 items-center justify-end gap-2">
            <div class="relative min-w-0 flex-1 sm:max-w-55">
              <Search :size="15" class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted" aria-hidden="true" />
              <UiInput v-model="searchKeyword" :aria-label="t('purchases.filters.searchPlaceholder')" class="h-8.5 pl-9 text-[13px]"
                :placeholder="t('purchases.filters.searchPlaceholder')" />
            </div>
            <UiButton size="sm" :variant="filtersExpanded || ownerFilter !== 'all' ? 'secondary' : 'outline'"
              :title="t('purchases.desk.filters')" :aria-label="t('purchases.desk.filters')" :aria-expanded="filtersExpanded"
              :class="filtersExpanded || ownerFilter !== 'all' ? 'size-8.5 px-0 text-brand-primary' : 'size-8.5 px-0'"
              @click="filtersExpanded = !filtersExpanded">
              <SlidersHorizontal :size="15" aria-hidden="true" />
            </UiButton>
          </div>
        </div>
        <div v-if="filtersExpanded || viewMode === 'board' || ownerFilter !== 'all'" class="flex flex-wrap items-center gap-2.5">
          <UiTabs v-model="viewMode" :items="viewModeTabs" variant="segmented" />
          <UiSelect v-model="stageFilter" :options="stageFilterOptions" :aria-label="t('purchases.board.tableColStage')" class="max-w-full"/>
          <UiSelect v-model="ownerFilter" :options="ownerFilterOptions" :aria-label="t('purchases.board.tableColOwner')" class="max-w-full" />
          <UiButton v-if="hasActiveFilters" variant="ghost" size="xs" @click="resetFilters">{{ t('purchases.filters.clearFilters') }}</UiButton>
        </div>
      </section>

      <!-- 空态 -->
      <section
        v-if="filteredProjects.length === 0"
        class="flex flex-col items-center justify-center px-6 py-16 text-center"
      >
        <GainosOpticalIcon name="quotes" :size="40" />
        <h3 class="mt-3.5 text-base font-semibold text-ink-primary">
          {{
            hasActiveFilters
              ? t('purchases.board.emptyFilteredTitle')
              : leadId ? t('purchases.board.customerEmptyTitle') : t('purchases.board.emptyTitle')
          }}
        </h3>
        <p class="mt-1 max-w-md text-xs text-ink-secondary">
          {{
            hasActiveFilters
              ? t('purchases.board.emptyFilteredDesc')
              : leadId ? t('purchases.board.customerEmptyDesc') : t('purchases.board.emptyDesc')
          }}
        </p>
        <div v-if="hasActiveFilters" class="mt-5 flex items-center gap-2">
          <UiButton variant="outline" size="sm" @click="resetFilters">
            {{ t('purchases.filters.clearFilters') }}
          </UiButton>
        </div>
      </section>

      <!-- 视图 1：看板视图（Kanban） -->
      <section
        v-else-if="viewMode === 'board'"
        class="grid grid-cols-1 items-stretch gap-2.5 pb-3 md:grid-cols-[repeat(5,minmax(220px,1fr))] md:overflow-x-auto"
      >
        <div
          v-for="col in kanbanColumns"
          :key="col.key"
          class="flex min-w-0 flex-col gap-2 rounded-md bg-shell/75 p-2"
        >
          <header class="flex items-center gap-2 px-1 py-1.5">
            <span class="gs-dot" :class="'gs-dot-' + col.tone" />
            <h2 class="text-[13px] font-semibold text-ink-primary">{{ col.label }}</h2>
            <span class="gs-tabular text-xs font-medium text-ink-muted">
              {{ col.items.length }}
            </span>
          </header>

          <div
            v-if="col.items.length === 0"
            class="flex items-center justify-center px-3 py-8 text-center text-xs text-ink-muted"
          >
            {{ t('purchases.board.emptyColumn') }}
          </div>

          <div v-else class="space-y-2.5">
            <article
              v-for="project in col.items"
              :key="project.id"
              class="flex min-w-0 flex-col gap-2.5 rounded-md border p-3 transition-colors hover:border-border-strong"
              :class="project.state === 'quoted' || selectedProject?.id === project.id
                ? 'border-brand-border bg-brand-tint/30' : 'border-border-subtle bg-surface'"
            >
              <div class="flex items-center gap-2">
                <EntityAvatar kind="company" v-bind="companyAvatarProps(project)" :country="buyerCountry(project)" :name="project.buyerName || '?'" />
                <div class="min-w-0 flex-1">
                  <p class="truncate text-[13px] font-semibold text-ink-primary">
                    {{ project.buyerName || t('purchases.board.unconfirmedBuyer') }}
                  </p>
                  <p class="truncate text-xs text-ink-muted">
                    {{ t('purchases.board.tableColOwner') }} · {{ ownerDisplayName(project) }}
                  </p>
                  <PurchaseContact class="mt-1" :person="project.contactAvatar" />
                </div>
              </div>
              <UiBadge v-if="project.needsHandover" tone="warning" class="self-start">
                {{ t('purchases.board.needsHandoverTag') }}
              </UiBadge>
              <button type="button" class="cursor-pointer space-y-1 text-left text-[13px] leading-snug [overflow-wrap:anywhere] hover:text-brand-primary"
                @click="openProjectDetail(project)">
                <span class="block font-semibold">{{ project.title }}</span>
                <span v-if="project.products.length" class="line-clamp-2 text-xs text-ink-secondary">
                  {{ project.products.join(' · ') }}
                </span>
                <strong v-if="wonAmount(project)" class="gs-tabular block text-sm">{{ wonAmount(project) }}</strong>
              </button>
              <div class="flex items-start gap-1.5 text-xs leading-relaxed text-ink-muted">
                <Clock :size="13" class="mt-0.5 shrink-0" aria-hidden="true" />
                <span class="line-clamp-2 [overflow-wrap:anywhere]">{{ project.nextStep || t('purchases.board.noNextStep') }}</span>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-1 text-[11px] text-ink-muted">
                <div class="flex flex-wrap items-center gap-1">
                  <UiButton
                    v-if="purchaseMode === 'active' && !project.ownerMembershipId && !project.needsHandover"
                    variant="secondary"
                    size="xs"
                    :loading="claimMutation.isPending.value"
                    @click="claimMutation.mutate(project)"
                  >
                    {{ t('purchases.board.claimQuickBtn') }}
                  </UiButton>
                  <UiButton
                    variant="ghost"
                    size="xs"
                    :class="project.state === 'quoted' ? 'bg-brand-tint px-1.5 text-brand-ink' : 'px-1.5'"
                    @click="openQuotesForProject(project)"
                  >
                    <FileSpreadsheet :size="12" aria-hidden="true" />
                    {{ t('purchases.board.openQuotesBtn') }}
                  </UiButton>
                  <UiButton
                    variant="ghost"
                    class="px-1.5"
                    size="xs"
                    @click="openProjectDetail(project)"
                  >
                    {{ t('purchases.board.openDetailBtn') }}
                  </UiButton>
                </div>
              </div>
            </article>
          </div>
        </div>
      </section>

      <InquiryList
        v-else :projects="sortedProjects" :selected-id="selectedProject?.id ?? null"
        :owner="ownerDisplayName" :amount="wonAmount" :admin="isAdmin"
        :sort-by="sortColumn" :descending="sortDescending"
        @sort="sortTable" @choose="openProjectDetail"
      />
      <div v-if="filteredProjects.length" class="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
        <span>{{ boardQuery.hasNextPage.value
          ? t('purchases.links.loadedResults', { count: filteredProjects.length })
          : t('purchases.filters.resultCount', { count: filteredProjects.length }) }}</span>
        <UiButton v-if="inspecting" variant="ghost" size="xs" @click="closeProject">
          {{ t('purchases.desk.expandList') }} <PanelRightClose :size="14" aria-hidden="true" />
        </UiButton>
      </div>

      <!-- 加载更多分页按钮 -->
      <div v-if="boardQuery.hasNextPage.value" class="flex flex-wrap items-center justify-center gap-2">
        <span v-if="boardQuery.isFetchNextPageError.value" role="alert" class="text-xs text-cinnabar-ink">
          {{ t('purchases.loadFailedTitle') }}
        </span>
        <UiButton
          variant="outline"
          size="sm"
          :loading="boardQuery.isFetching.value"
          @click="boardQuery.fetchNextPage()"
        >
          {{ t('purchases.board.loadMoreProjects') }}
        </UiButton>
      </div>
    </template>

    </div>
    <InquiryOverview v-if="selectedProject && inspecting" :key="selectedProject.id"
      class="inquiry-panel gs-route-panel" :project="selectedProject" :owner="ownerDisplayName(selectedProject)"
      :won-amount="wonAmount(selectedProject)" :leads="relatedLeads" :siblings="siblingProjects"
      :sources="inquirySources" :preferred-source="originChat ?? originMail ?? null" :source-summary="displaySourceSummary"
      :source-unavailable="sourceUnavailable"
      :source-busy="!!openingSourceId" :editing="detailDrawerOpen"
      :can-write="canWriteProject(selectedProject)" :admin="isAdmin"
      @choose="openProjectDetail" @source="openSource" @customer="returnToCustomer"
      @quotes="selectedProject && openQuotesForProject(selectedProject, $event)"
      @actions="editProject" @close="closeProject">
      <template #origin>
        <UiButton v-if="fromHandover" variant="ghost" size="xs" @click="returnToHandover">{{ t('purchases.links.handover') }}</UiButton>
        <UiButton v-if="fromRecent" variant="ghost" size="xs" @click="returnToRecent">{{ t('purchases.desk.recent') }}</UiButton>
        <UiButton v-if="originChat" variant="ghost" size="xs" :loading="openingSourceId === originChat.id" @click="openSource(originChat)">
          {{ t('purchases.links.backChat') }}
        </UiButton>
      </template>
    </InquiryOverview>
    </div>

    <!-- Team-wide mode changes require an explicit confirmation. -->
    <UiDialog
      v-model:open="modeDialogOpen"
      :title="modeDialogTitle"
      :description="modeDialogDesc"
    >
      <div class="gs-warm-tray flex items-start gap-2.5 p-3.5 text-xs text-ink-secondary">
        <GainosOpticalIcon name="handover" :size="18" class="mt-0.5 shrink-0" />
        <p>{{ t('purchases.mode.dialogEnableNote') }}</p>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="modeDialogOpen = false">
          {{ t('purchases.create.cancelBtn') }}
        </UiButton>
        <UiButton
          :variant="modeTarget === 'paused' ? 'danger' : 'primary'"
          size="sm"
          :loading="switchModeMutation.isPending.value"
          @click="switchModeMutation.mutate(modeTarget)"
        >
          {{
            switchModeMutation.isPending.value
              ? t('purchases.mode.switching')
              : t('purchases.mode.confirmSwitchBtn')
          }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- ==================== 新建采购项目弹窗（UiDialog） ==================== -->
    <UiDialog
      v-model:open="createDialogOpen"
      :title="t('purchases.create.dialogTitle')"
      :description="t('purchases.create.dialogDesc')"
    >
      <p v-if="hasUncertainCreateRequest" class="gs-panel-brass p-3 text-sm">{{ t('purchases.recovery.unknown') }}</p>
      <p v-else-if="hasRecordedIntakeSource" role="status" class="gs-panel-brass p-3 text-sm">
        {{ t('purchases.create.sourceRecorded') }}
      </p>
      <p v-if="purchaseMode !== 'active'" role="status" class="gs-panel-brass p-3">{{ t('common.lockedMode') }}</p>
      <p v-if="leadId" class="mb-3 text-xs text-ink-secondary">
        {{ needsDelivery ? t('purchases.create.noDelivery') : t('purchases.create.boundLead') }}
      </p>
      <form class="space-y-4" :inert="hasUncertainCreateRequest || draft.running || !canStartCreation" @submit.prevent="!draft.inquiry && submitCreate()">
        <UiTabs variant="underline" v-if="!draft.inquiry && !leadId && !hasRecordedIntakeSource" v-model="draft.mode" :items="createModeTabs" />

        <!-- 模式 A：登记新来询并建单 -->
        <section v-if="draft.inquiry" class="space-y-2 rounded-sm border border-border-subtle bg-shell p-3 text-xs">
          <h3 class="font-semibold text-ink-primary">
            {{ draft.inquiry.platform }} · {{ draft.inquiry.accountLabel }}
          </h3>
          <p class="text-ink-secondary">
            {{ t(draft.inquiry.parentId ? 'purchases.inquiry.reply' : 'purchases.inquiry.comment') }}
            · {{ formatDateTime(draft.inquiry.occurredAt) }}
            <span v-if="draft.inquiry.author"> · {{ draft.inquiry.author }} {{ t('purchases.inquiry.unverified') }}</span>
          </p>
          <p class="break-words whitespace-pre-wrap">{{ draft.inquiry.summary }}</p>
          <p v-if="draft.inquiry.body.replace(/\s+/gu, ' ').length > 500" class="text-brass-ink">{{ t('purchases.inquiry.excerpt') }}</p>
          <p class="text-ink-muted">{{ t('purchases.inquiry.reference', {
            task: draft.inquiry.taskId.slice(0, 8), comment: draft.inquiry.id.slice(0, 8),
          }) }}</p>
          <p class="text-ink-secondary">{{ t('purchases.inquiry.manual') }}</p>
          <p>{{ canManageMode ? t('purchases.inquiry.assign') : t('purchases.inquiry.claim') }}</p>
        </section>
        <div v-else-if="!leadId && draft.mode === 'intake'" :inert="hasRecordedIntakeSource" class="space-y-3 rounded-sm border border-border-subtle bg-shell p-3.5">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.create.sourceKindLabel') }}
              </label>
              <UiSelect v-model="createForm.sourceKind" :options="sourceKindOptions" class="h-10 w-full" />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.create.sourceOccurredAtLabel') }}
              </label>
              <UiInput v-model="createForm.sourceOccurredAt" type="datetime-local" />
            </div>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.create.sourceAccountLabel') }}
              </label>
              <UiInput
                v-model="createForm.sourceAccount"
                :placeholder="t('purchases.create.sourceAccountPlaceholder')"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.create.sourceExternalIdLabel') }}
              </label>
              <UiInput
                v-model="createForm.sourceExternalId"
                :placeholder="t('purchases.create.sourceExternalIdPlaceholder')"
              />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.create.sourceSummaryLabel') }}
            </label>
            <textarea
              v-model="createForm.sourceSummary"
              rows="2"
              :placeholder="t('purchases.create.sourceSummaryPlaceholder')"
              class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </div>
        </div>

        <!-- 模式 B：从已有来源 / 交付建单 -->
        <div v-else class="space-y-3 rounded-sm border border-border-subtle bg-shell p-3.5">
          <div v-if="!leadId" class="flex flex-wrap gap-2">
            <button
              type="button"
              class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium"
              :class="
                draft.type === 'source'
                  ? 'border-brand-border bg-brand-tint text-brand-ink'
                  : 'border-border-subtle bg-surface text-ink-secondary'
              "
              @click="draft.type = 'source'"
            >
              {{ t('purchases.create.existingTypeSource', { count: existingSourceOptions.length }) }}
            </button>
            <button
              type="button"
              class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium"
              :class="
                draft.type === 'delivery'
                  ? 'border-brand-border bg-brand-tint text-brand-ink'
                  : 'border-border-subtle bg-surface text-ink-secondary'
              "
              @click="draft.type = 'delivery'"
            >
              {{ t('purchases.create.existingTypeDelivery', { count: existingDeliveryOptions.length }) }}
            </button>
          </div>

          <template v-if="!leadId && draft.type === 'source'">
            <div v-if="existingSourceOptions.length > 0" class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.create.existingSourceSelectLabel') }}
              </label>
              <UiSelect
                v-model="createForm.existingSourceId"
                :options="existingSourceOptions"
                :placeholder="t('purchases.create.existingSourcePlaceholder')"
                class="h-10 w-full"
              />
            </div>
            <p v-else class="text-xs text-ink-muted">
              {{ t('purchases.create.noExistingOriginHint') }}
            </p>
            <UiButton v-if="sourceCursor" variant="ghost" size="xs" :loading="fetchingSources" @click="loadMoreSources">
              {{ t('purchases.detail.moreSources') }}
            </UiButton>
          </template>

          <template v-else>
            <div v-if="existingDeliveryOptions.length > 0" class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.create.existingDeliverySelectLabel') }}
              </label>
              <UiSelect
                v-model="createForm.existingDeliveryId"
                :options="existingDeliveryOptions"
                :placeholder="t('purchases.create.existingDeliveryPlaceholder')"
                class="h-10 w-full"
              />
            </div>
            <p v-else class="text-xs text-ink-muted">
              {{ t('purchases.create.noExistingOriginHint') }}
            </p>
          </template>
        </div>

        <!-- 项目核心字段 -->
        <div class="space-y-3">
          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.create.projectTitleLabel') }}
            </label>
            <UiInput
              v-model="createForm.title"
              :placeholder="t('purchases.create.projectTitlePlaceholder')"
            />
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.create.productsLabel') }}
            </label>
            <UiInput
              v-model="createForm.productsText"
              :placeholder="t('purchases.create.productsPlaceholder')"
            />
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.create.participantsLabel') }}
            </label>
            <UiInput
              v-model="createForm.participantsText"
              :placeholder="t('purchases.create.participantsPlaceholder')"
            />
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.create.nextStepLabel') }}
            </label>
            <UiInput
              v-model="createForm.nextStep"
              :placeholder="t('purchases.create.nextStepPlaceholder')"
            />
          </div>
        </div>
      </form>

      <template #footer>
        <UiButton v-if="!leadId && hasRecordedIntakeSource && !hasUncertainCreateRequest"
          variant="secondary" size="sm" :disabled="purchaseMode !== 'active' || draft.running" @click="restartCreate">
          {{ t('purchases.create.startOver') }}
        </UiButton>
        <UiButton variant="outline" size="sm" @click="createDialogOpen = false">
          {{ t('purchases.create.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="!canSubmitCreate"
          :loading="draft.running || createProjectMutation.isPending.value"
          @click="submitCreate"
        >
          {{
            createProjectMutation.isPending.value
              ? t('purchases.create.submitting')
              : hasRecordedIntakeSource ? t('purchases.recovery.resume')
              : draft.inquiry ? t('purchases.inquiry.confirm') : t('purchases.create.submitBtn')
          }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 旧商机详情与结论。工作空间已启用采购模式时仅查阅。 -->
    <UiDrawer
      v-model:open="legacyDetailDrawerOpen"
      :title="legacyDetailQuery.data.value?.title || t('purchases.legacy.detailDrawerTitle')"
      :description="legacyWritable ? t('purchases.mode.legacyBannerDesc') : t('purchases.legacy.detailDrawerDesc')"
      size="md"
    >
      <div
        v-if="legacyDetailQuery.isPending.value"
        class="flex items-center justify-center gap-2 py-12 text-xs text-ink-muted"
      >
        <RefreshCw :size="15" class="animate-spin" aria-hidden="true" />
        <span>{{ t('purchases.legacy.detailLoading') }}</span>
      </div>

      <div
        v-else-if="legacyDetailQuery.isError.value || !legacyDetailQuery.data.value"
        class="gs-panel-cinnabar px-4 py-3 text-xs"
      >
        {{ t('purchases.legacy.detailLoadFailed') }}
      </div>

      <div v-else class="space-y-5">
        <div class="gs-warm-tray grid grid-cols-2 gap-3 p-4 text-xs">
          <div>
            <p class="text-ink-muted">{{ t('purchases.legacy.detailState') }}</p>
            <div class="mt-1">
              <UiBadge :tone="legacyStateTone(legacyDetailQuery.data.value.state)">
                {{ legacyStateLabel(legacyDetailQuery.data.value.state) }}
              </UiBadge>
            </div>
          </div>
          <div>
            <p class="text-ink-muted">{{ t('purchases.legacy.detailScore') }}</p>
            <p class="mt-1 font-semibold text-ink-primary gs-tabular">
              {{ legacyDetailQuery.data.value.score ?? t('purchases.legacy.noDataDash') }}
            </p>
          </div>
          <div>
            <p class="text-ink-muted">{{ t('purchases.legacy.detailLeadRef') }}</p>
            <p class="mt-1 font-mono text-ink-primary">{{ legacyDetailQuery.data.value.leadRef }}</p>
          </div>
          <div>
            <p class="text-ink-muted">{{ t('purchases.legacy.detailCreatedAt') }}</p>
            <p class="mt-1 text-ink-primary gs-tabular">
              {{ formatDateTime(legacyDetailQuery.data.value.createdAt) }}
            </p>
          </div>
          <div class="col-span-2">
            <p class="text-ink-muted">{{ t('purchases.legacy.detailNextStep') }}</p>
            <p class="mt-1 text-ink-primary">
              {{ legacyDetailQuery.data.value.nextStep || t('purchases.legacy.noDataDash') }}
            </p>
          </div>
        </div>

        <div class="flex flex-wrap gap-2">
          <UiButton v-if="readId(legacyDetailQuery.data.value.leadRef)" variant="outline" size="sm"
            @click="returnToCustomer(legacyDetailQuery.data.value.leadRef)">
            {{ t('purchases.links.customer') }}
          </UiButton>
          <LegacyOpportunityActions
            v-if="legacyWritable && legacyDetailDrawerOpen && legacyDetailQuery.data.value.id === selectedLegacyId"
            :key="legacyDetailQuery.data.value.id" :item="legacyDetailQuery.data.value"
          />
        </div>
        <!-- SAO 审核决策 -->
        <section class="gs-card space-y-2 p-4 text-xs">
          <h4 class="font-semibold text-ink-primary">{{ t('purchases.legacy.detailSaoTitle') }}</h4>
          <template v-if="legacyDetailQuery.data.value.sao">
            <div class="flex items-center justify-between gap-2">
              <UiBadge tone="info">{{ decisionLabel(legacyDetailQuery.data.value.sao.state) }}</UiBadge>
              <span class="text-ink-muted gs-tabular">
                {{ formatDateTime(legacyDetailQuery.data.value.sao.decidedAt) }}
              </span>
            </div>
            <p v-if="legacyDetailQuery.data.value.sao.reason" class="text-ink-secondary">
              {{ t('purchases.legacy.detailSaoReason') }}：{{ legacyDetailQuery.data.value.sao.reason }}
            </p>
          </template>
          <p v-else class="text-ink-muted">{{ t('purchases.legacy.detailSaoEmpty') }}</p>
        </section>

        <!-- 依据记录 -->
        <section class="gs-card space-y-2.5 p-4 text-xs">
          <h4 class="font-semibold text-ink-primary">
            {{
              t('purchases.legacy.detailEvidenceTitle', {
                count: legacyEvidence.length,
              })
            }}
          </h4>
          <p v-if="legacyEvidence.length === 0" class="text-ink-muted">
            {{ t('purchases.legacy.detailEvidenceEmpty') }}
          </p>
          <ul v-else class="space-y-2">
            <li
              v-for="(ev, idx) in legacyEvidence"
              :key="idx"
              class="rounded-sm border border-border-subtle bg-shell px-3 py-2"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-ink-primary">{{ humanizeSourceType(ev.type, locale) }}</span>
                <span v-if="ev.retrievedAt" class="text-[11px] text-ink-muted gs-tabular">
                  {{ formatDateTime(ev.retrievedAt) }}
                </span>
              </div>
              <p v-if="ev.support" class="mt-1 text-ink-secondary">{{ ev.support }}</p>
              <a
                v-if="ev.url"
                :href="safeExternalHref(ev.url)"
                target="_blank"
                rel="noopener noreferrer"
                class="mt-1 inline-block break-all text-brand-primary hover:underline"
              >
                {{ ev.url }}
              </a>
            </li>
          </ul>
        </section>

        <!-- 历史结果 -->
        <section class="gs-card space-y-2.5 p-4 text-xs">
          <h4 class="font-semibold text-ink-primary">
            {{
              t('purchases.legacy.detailOutcomesTitle', {
                count: legacyDetailQuery.data.value.outcomes?.length ?? 0,
              })
            }}
          </h4>
          <p
            v-if="!legacyDetailQuery.data.value.outcomes || legacyDetailQuery.data.value.outcomes.length === 0"
            class="text-ink-muted"
          >
            {{ t('purchases.legacy.detailOutcomesEmpty') }}
          </p>
          <ul v-else class="space-y-2">
            <li
              v-for="o in legacyDetailQuery.data.value.outcomes"
              :key="o.id"
              class="rounded-sm border border-border-subtle bg-shell px-3 py-2"
            >
              <div class="flex items-center justify-between gap-2">
                <UiBadge tone="neutral">{{ safeT(`purchases.legacy.${o.outcome}`, t('purchases.errors.unknownStatus')) }}</UiBadge>
                <span class="text-[11px] text-ink-muted gs-tabular">
                  {{ formatDateTime(o.occurredAt) }}
                </span>
              </div>
              <p v-if="o.note" class="mt-1 text-ink-secondary">{{ o.note }}</p>
            </li>
          </ul>
        </section>
      </div>
    </UiDrawer>

    <!-- ==================== 采购项目详情与推进抽屉（UiDrawer size="lg"） ==================== -->
    <UiDrawer
      :open="detailDrawerOpen"
      @update:open="!$event && (editingId = null)"
      :title="selectedProject?.title || t('purchases.detail.drawerTitleFallback')"
      size="lg"
    >
      <div v-if="selectedProject" class="space-y-5">
        <div v-if="fromHandover || originChat || relatedLeads.length" class="flex flex-wrap gap-2">
          <UiButton v-if="fromHandover" variant="outline" size="xs" @click="returnToHandover">
            {{ t('purchases.links.handover') }}
          </UiButton>
          <UiButton v-if="originChat" variant="outline" size="xs" :loading="openingSourceId === originChat.id"
            @click="openSource(originChat)">
            {{ t('purchases.links.backChat') }}
          </UiButton>
          <UiButton v-for="lead in relatedLeads" :key="lead.id" variant="outline" size="xs"
            class="max-w-full" @click="returnToCustomer(lead.id)">
            <span class="truncate">{{ t('purchases.links.openLead', { name: lead.name }) }}</span>
          </UiButton>
        </div>
        <!-- 顶部项目概览暖杏托盘 + 一键进入结构化报价 -->
        <section class="space-y-3 border-b border-border-subtle pb-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2">
              <UiBadge :tone="stateTone(selectedProject.state)" dot>
                {{ safeT(`purchases.states.${selectedProject.state}`, t('purchases.errors.unknownStatus')) }}
              </UiBadge>
              <span v-if="selectedProject.needsHandover" class="gs-triad-amber">
                {{ t('purchases.board.needsHandoverTag') }}
              </span>
            </div>
            <UiButton
              variant="primary"
              size="xs"
              @click="openQuotesForProject(selectedProject)"
            >
              <FileSpreadsheet :size="13" aria-hidden="true" />
              {{ t('purchases.detail.openQuotesBtn') }}
              <ArrowRight :size="12" aria-hidden="true" />
            </UiButton>
          </div>

          <dl class="grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
            <div>
              <dt class="text-ink-muted">{{ t('purchases.detail.buyerLabel') }}</dt>
              <dd class="mt-0.5 font-medium text-ink-primary">
                {{ selectedProject.buyerName || t('purchases.board.unconfirmedBuyer') }}
                <PurchaseContact class="mt-1" :person="selectedProject.contactAvatar" />
              </dd>
            </div>
            <div>
              <dt class="text-ink-muted">{{ t('purchases.detail.ownerLabel') }}</dt>
              <dd class="mt-0.5 font-medium text-ink-primary">
                {{ ownerDisplayName(selectedProject) }}
              </dd>
            </div>
            <div>
              <dt class="text-ink-muted">{{ t('purchases.detail.productsLabel') }}</dt>
              <dd class="mt-0.5 text-ink-primary">
                {{
                  selectedProject.products.length > 0
                    ? selectedProject.products.join('、')
                    : t('purchases.detail.emptyField')
                }}
              </dd>
            </div>
            <div>
              <dt class="text-ink-muted">{{ t('purchases.detail.participantsLabel') }}</dt>
              <dd class="mt-0.5 text-ink-primary">
                {{
                  selectedProject.participants.length > 0
                    ? selectedProject.participants.join('、')
                    : t('purchases.detail.emptyField')
                }}
              </dd>
            </div>
            <div class="sm:col-span-2">
              <dt class="text-ink-muted">{{ t('purchases.detail.nextStepLabel') }}</dt>
              <dd class="mt-0.5 text-ink-primary">
                {{ selectedProject.nextStep || t('purchases.detail.emptyField') }}
              </dd>
            </div>
          </dl>
        </section>

        <section v-if="conflictBase" class="gs-panel-brass space-y-2 p-3 text-xs" role="alert">
          <p>{{ t('purchases.detail.compare', { previous: conflictBase.version, latest: selectedProject.version }) }}</p>
          <div class="flex flex-wrap gap-2">
            <UiButton size="xs" :disabled="boardQuery.isFetching.value" @click="reviewVersion(true)">
              {{ t('purchases.detail.keepDraft') }}
            </UiButton>
            <UiButton variant="outline" size="xs" :disabled="boardQuery.isFetching.value" @click="reviewVersion(false)">
              {{ t('purchases.detail.resetDraft') }}
            </UiButton>
          </div>
        </section>
        <!-- 暂停 / 交接 / 只读提示 -->
        <div
          v-if="purchaseMode !== 'active'"
          class="gs-panel-brass flex items-start gap-2.5 px-3.5 py-3 text-xs"
        >
          <AlertTriangle :size="15" class="mt-0.5 shrink-0" aria-hidden="true" />
          <p>{{ t('common.lockedMode') }}</p>
        </div>
        <div
          v-else-if="selectedProject.needsHandover"
          class="gs-panel-brass flex items-start gap-2.5 px-3.5 py-3 text-xs"
        >
          <GainosOpticalIcon name="handover" :size="16" class="mt-0.5 shrink-0" />
          <p>
            {{
              t('purchases.detail.handoverWarning', {
                name: selectedProject.formerOwnerName || '—',
              })
            }}
          </p>
        </div>
        <div
          v-else-if="!canWriteProject(selectedProject)"
          class="gs-panel-maritime px-3.5 py-2.5 text-xs"
        >
          {{ t('purchases.detail.noWritePermissionHint') }}
        </div>

        <div class="space-y-5" :inert="!!conflictBase">
        <!-- 归属与协作区（认领 + Admin 专属指派负责人，Member 彻底隐藏零 403！） -->
        <section
          v-if="purchaseMode === 'active' && !selectedProject.needsHandover && (!selectedProject.ownerMembershipId || canManageMode)"
          class="space-y-3 border-t border-border-subtle pt-4"
        >
          <h4 class="text-xs font-semibold text-ink-primary">
            {{ t('purchases.detail.ownershipSection') }}
          </h4>

          <div class="flex flex-wrap items-end gap-3">
            <!-- 未认领时允许认领 -->
            <UiButton
              v-if="!selectedProject.ownerMembershipId"
              variant="primary"
              size="sm"
              :loading="claimMutation.isPending.value"
              @click="claimMutation.mutate(selectedProject)"
            >
              <UserCheck :size="14" aria-hidden="true" />
              {{
                claimMutation.isPending.value
                  ? t('purchases.detail.claiming')
                  : t('purchases.detail.claimBtn')
              }}
            </UiButton>

            <!-- 严格仅 Admin 可见：指派负责人（assignPurchaseProject） -->
            <div v-if="canManageMode && memberSelectOptions.length > 0" class="flex flex-1 flex-wrap items-end gap-2">
              <div class="min-w-48 flex-1 space-y-1">
                <label class="block text-[11px] font-medium text-ink-secondary">
                  {{ t('purchases.detail.assignLabel') }}
                </label>
                <UiSelect
                  v-model="assignOwnerId"
                  :options="memberSelectOptions"
                  :placeholder="t('purchases.detail.assignPlaceholder')"
                  class="h-8.5 w-full"
                />
              </div>
              <UiButton
                variant="outline"
                size="sm"
                :disabled="!assignOwnerId || assignOwnerId === selectedProject.ownerMembershipId"
                :loading="assignMutation.isPending.value"
                @click="assignMutation.mutate()"
              >
                <UserPlus :size="14" aria-hidden="true" />
                {{
                  assignMutation.isPending.value
                    ? t('purchases.detail.assigning')
                    : t('purchases.detail.assignBtn')
                }}
              </UiButton>
            </div>
          </div>
        </section>

        <!-- 操作页签 -->
        <UiTabs variant="underline" v-model="detailTab" :items="detailActionTabs" />

        <!-- TAB 1：阶段推进（买方确认 / 撤销 + 正式立项） -->
        <div v-if="detailTab === 'progress'" class="space-y-4">
          <!-- 确认采购买家 / 撤销确认 -->
          <div class="space-y-3 border-t border-border-subtle pt-4">
            <template v-if="!selectedProject.buyerId || selectedProject.state === 'review'">
              <div>
                <h4 class="text-xs font-semibold text-ink-primary">
                  {{ t('purchases.detail.confirmBuyerTitle') }}
                </h4>
                <p class="mt-0.5 text-xs text-ink-secondary">
                  {{ t('purchases.detail.confirmBuyerDesc') }}
                </p>
              </div>
              <div class="space-y-2.5">
                <div v-if="!selectedProject.buyerId" class="space-y-1">
                  <p class="text-xs text-ink-secondary">{{ t('purchases.detail.chooseBuyer') }}</p>
                  <UiSelect v-model="confirmForm.buyerId" :options="buyerChoices"
                    :disabled="!canWriteProject(selectedProject)" :aria-label="t('purchases.detail.chooseBuyer')" />
                  <UiButton v-if="boardQuery.hasNextPage.value" variant="ghost" size="xs"
                    :loading="boardQuery.isFetching.value" @click="boardQuery.fetchNextPage()">
                    {{ t('purchases.board.loadMoreProjects') }}
                  </UiButton>
                </div>
                <div v-if="selectedProject.buyerId || confirmForm.buyerId === '__new__'" class="space-y-1">
                  <label class="block text-xs text-ink-secondary">
                    {{ t('purchases.detail.buyerNameLabel') }}
                  </label>
                  <UiInput
                    v-model="confirmForm.buyerName"
                    :disabled="!canWriteProject(selectedProject)"
                    :placeholder="t('purchases.detail.buyerNamePlaceholder')"
                  />
                </div>
                <div class="space-y-1">
                  <label class="block text-xs text-ink-secondary">
                    {{ t('purchases.detail.buyerEvidenceLabel') }}
                  </label>
                  <UiInput
                    v-model="confirmForm.evidence"
                    :disabled="!canWriteProject(selectedProject)"
                    :placeholder="t('purchases.detail.buyerEvidencePlaceholder')"
                  />
                </div>
                <div class="flex justify-end">
                  <UiButton
                    variant="primary"
                    size="sm"
                    :disabled="!canWriteProject(selectedProject)"
                    :loading="confirmBuyerMutation.isPending.value"
                    @click="confirmBuyerMutation.mutate()"
                  >
                    <CheckCircle2 :size="14" aria-hidden="true" />
                    {{ t('purchases.detail.confirmBuyerBtn') }}
                  </UiButton>
                </div>
              </div>
            </template>

            <template v-else>
              <div>
                <h4 class="text-xs font-semibold text-ink-primary">
                  {{ t('purchases.detail.revokeBuyerTitle') }}
                </h4>
                <p class="mt-0.5 text-xs text-ink-secondary">
                  {{ t('purchases.detail.buyerLabel') }}：{{ selectedProject.buyerName }}
                </p>
              </div>
              <div class="space-y-2.5">
                <div class="space-y-1">
                  <label class="block text-xs text-ink-secondary">
                    {{ t('purchases.detail.revokeBuyerReasonLabel') }}
                  </label>
                  <UiInput
                    v-model="revokeBuyerReason"
                    :disabled="!canWriteProject(selectedProject)"
                    :placeholder="t('purchases.detail.revokeBuyerReasonPlaceholder')"
                  />
                </div>
                <div class="flex justify-end">
                  <UiButton
                    variant="outline"
                    size="sm"
                    :disabled="!canWriteProject(selectedProject)"
                    :loading="revokeBuyerMutation.isPending.value"
                    @click="revokeBuyerMutation.mutate()"
                  >
                    {{ t('purchases.detail.revokeBuyerBtn') }}
                  </UiButton>
                </div>
              </div>
            </template>
          </div>

          <!-- 正式接手立项（accept） -->
          <div v-if="selectedProject.state === 'pending'" class="space-y-3 border-t border-border-subtle pt-4">
            <div>
              <h4 class="text-xs font-semibold text-ink-primary">
                {{ t('purchases.detail.acceptTitle') }}
              </h4>
              <p class="mt-0.5 text-xs text-ink-secondary">
                {{ t('purchases.detail.acceptDesc') }}
              </p>
            </div>
            <div class="space-y-2.5">
              <div class="space-y-1">
                <label class="block text-xs text-ink-secondary">
                  {{ t('purchases.detail.acceptNextStepLabel') }}
                </label>
                <UiInput
                  v-model="acceptForm.nextStep"
                  :disabled="!canWriteProject(selectedProject)"
                  :placeholder="t('purchases.detail.acceptNextStepPlaceholder')"
                />
              </div>
              <div class="space-y-1">
                <label class="block text-xs text-ink-secondary">
                  {{ t('purchases.detail.acceptEvidenceLabel') }}
                </label>
                <UiInput
                  v-model="acceptForm.evidence"
                  :disabled="!canWriteProject(selectedProject)"
                  :placeholder="t('purchases.detail.acceptEvidencePlaceholder')"
                />
              </div>
              <div class="flex justify-end">
                <UiButton
                  variant="primary"
                  size="sm"
                  :disabled="!canWriteProject(selectedProject) || !mayAcceptProject"
                  :loading="acceptProjectMutation.isPending.value"
                  @click="acceptProjectMutation.mutate()"
                >
                  <FolderKanban :size="14" aria-hidden="true" />
                  {{ t('purchases.detail.acceptBtn') }}
                </UiButton>
              </div>
            </div>
          </div>
        </div>

        <!-- TAB 2：结果与输赢（quote / won / lost） -->
        <div v-else-if="detailTab === 'outcome'" class="space-y-3.5 border-t border-border-subtle pt-4">
          <div>
            <h4 class="text-xs font-semibold text-ink-primary">
              {{ t('purchases.detail.outcomeTitle') }}
            </h4>
            <p class="mt-0.5 text-xs text-ink-secondary">
              {{ t('purchases.detail.outcomeDesc') }}
            </p>
          </div>
          <div v-if="selectedProject.currentOutcomeId && canWriteProject(selectedProject)" class="space-y-2">
            <UiButton v-if="!correctionOpen" size="xs" variant="outline" @click="correctionOpen = true">
              {{ t('purchases.detail.correct') }}
            </UiButton>
            <div v-else class="gs-panel-brass space-y-2 p-3 text-xs">
              <p>{{ t('purchases.detail.correctionHint', { result: safeT('purchases.states.' + selectedProject.state, t('purchases.errors.unknownStatus')) }) }}</p>
              <UiInput v-model="correctionReason" :maxlength="500" :aria-label="t('purchases.detail.reason')"
                :placeholder="t('purchases.detail.reason')" />
              <div class="flex gap-2">
                <UiButton size="xs" variant="outline" :disabled="correctOutcomeMutation.isPending.value"
                  @click="correctionOpen = false; correctionReason = ''">{{ t('purchases.create.cancelBtn') }}</UiButton>
                <UiButton size="xs" variant="danger" :disabled="!correctionReason.trim()"
                  :loading="correctOutcomeMutation.isPending.value" @click="correctCurrentOutcome">
                  {{ t('purchases.detail.correct') }}
                </UiButton>
              </div>
            </div>
          </div>
          <p v-if="!mayRecordOutcome" class="text-xs text-ink-secondary">{{ t('purchases.detail.outcomePrerequisite') }}</p>
          <template v-else-if="!correctionOpen">

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="space-y-1">
              <label class="block text-xs text-ink-secondary">
                {{ t('purchases.detail.outcomeKindLabel') }}
              </label>
              <UiSelect
                v-model="outcomeForm.outcome"
                :options="outcomeTypeOptions"
                :disabled="!canWriteProject(selectedProject)"
                class="h-10 w-full"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs text-ink-secondary">
                {{ t('purchases.detail.outcomeOccurredAtLabel') }}
              </label>
              <UiInput
                v-model="outcomeForm.occurredAt"
                type="datetime-local"
                :disabled="!canWriteProject(selectedProject)"
              />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-xs text-ink-secondary">
              {{ t('purchases.detail.outcomeSourceLabel') }}
            </label>
            <UiSelect
              v-model="outcomeForm.sourceId"
              :options="outcomeSourceOptions"
              :disabled="!canWriteProject(selectedProject)"
              class="h-10 w-full"
            />
          </div>

          <!-- 仅 won 时展示并要求币种、金额、交易凭据号 -->
          <div
            v-if="outcomeForm.outcome === 'won'"
            class="grid grid-cols-1 gap-3 rounded-sm border border-pine-border bg-pine-bg/40 p-3 sm:grid-cols-3"
          >
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.detail.outcomeCurrencyLabel') }}
              </label>
              <UiInput
                v-model="outcomeForm.currency"
                maxlength="3"
                :disabled="!canWriteProject(selectedProject)"
                :placeholder="t('purchases.detail.outcomeCurrencyPlaceholder')"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.detail.outcomeAmountLabel') }}
              </label>
              <UiInput
                v-model="outcomeForm.amount"
                inputmode="decimal"
                :disabled="!canWriteProject(selectedProject)"
                :placeholder="t('purchases.detail.outcomeAmountPlaceholder')"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.detail.outcomeTxRefLabel') }}
              </label>
              <UiInput
                v-model="outcomeForm.transactionRef"
                :disabled="!canWriteProject(selectedProject)"
                :placeholder="t('purchases.detail.outcomeTxRefPlaceholder')"
              />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-xs text-ink-secondary">
              {{ t('purchases.detail.outcomeEvidenceLabel') }}
            </label>
            <textarea
              v-model="outcomeForm.evidence"
              rows="3"
              :disabled="!canWriteProject(selectedProject)"
              :placeholder="t('purchases.detail.outcomeEvidencePlaceholder')"
              class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none disabled:bg-surface-subtle"
            />
          </div>

          <div class="flex justify-end">
            <UiButton
              :variant="outcomeForm.outcome === 'won' ? 'emerald' : 'primary'"
              size="sm"
              :disabled="!canWriteProject(selectedProject)"
              :loading="outcomeMutation.isPending.value"
              @click="outcomeMutation.mutate()"
            >
              {{ t('purchases.detail.outcomeSubmitBtn') }}
            </UiButton>
          </div>
          </template>
        </div>

        <!-- TAB 3：编辑项目信息与关联来源 -->
        <div v-else-if="detailTab === 'edit'" class="space-y-4">
          <div class="space-y-3 border-t border-border-subtle pt-4">
            <h4 class="text-xs font-semibold text-ink-primary">
              {{ t('purchases.detail.editTitle') }}
            </h4>
            <div class="space-y-2.5">
              <div class="space-y-1">
                <label class="block text-xs text-ink-secondary">
                  {{ t('purchases.create.projectTitleLabel') }}
                </label>
                <UiInput
                  v-model="editForm.title"
                  :disabled="!canWriteProject(selectedProject)"
                />
              </div>
              <div class="space-y-1">
                <label class="block text-xs text-ink-secondary">
                  {{ t('purchases.create.productsLabel') }}
                </label>
                <UiInput
                  v-model="editForm.productsText"
                  :disabled="!canWriteProject(selectedProject)"
                />
              </div>
              <div class="space-y-1">
                <label class="block text-xs text-ink-secondary">
                  {{ t('purchases.create.participantsLabel') }}
                </label>
                <UiInput
                  v-model="editForm.participantsText"
                  :disabled="!canWriteProject(selectedProject)"
                />
              </div>
              <div class="space-y-1">
                <label class="block text-xs text-ink-secondary">
                  {{ t('purchases.create.nextStepLabel') }}
                </label>
                <UiInput
                  v-model="editForm.nextStep"
                  :disabled="!canWriteProject(selectedProject)"
                />
              </div>
              <div class="flex justify-end">
                <UiButton
                  variant="primary"
                  size="sm"
                  :disabled="!canWriteProject(selectedProject)"
                  :loading="editProjectMutation.isPending.value"
                  @click="editProjectMutation.mutate()"
                >
                  {{ t('purchases.detail.editSaveBtn') }}
                </UiButton>
              </div>
            </div>
          </div>

          <!-- 关联来源列表 + 新增来源并关联 -->
          <div class="space-y-3 border-t border-border-subtle pt-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h4 class="flex items-center gap-1.5 text-xs font-semibold text-ink-primary">
                <Link2 :size="13" aria-hidden="true" />
                {{ t('purchases.detail.sourcesTitle', { count: projectSources.length }) }}
              </h4>
              <UiButton
                v-if="canWriteProject(selectedProject)"
                variant="outline"
                size="xs"
                @click="showAddSourceForm ? closeAddSourceForm() : (showAddSourceForm = true)"
              >
                <Plus :size="12" aria-hidden="true" />
                {{ t('purchases.detail.addSourceToggle') }}
              </UiButton>
            </div>

            <p v-if="pendingLinks.has(selectedProject.id)" class="gs-panel-brass p-3 text-sm">{{ t('purchases.checkIntent') }}</p>
            <div v-if="canWriteProject(selectedProject) && !showAddSourceForm && (linkChoices.length || sourceCursor)"
              class="flex flex-wrap items-center gap-2">
              <UiSelect v-if="linkChoices.length" v-model="sourceToLink" :options="linkChoices" class="min-w-0 flex-1"
                :aria-label="t('purchases.detail.selectOrigin')" :placeholder="t('purchases.detail.selectOrigin')" />
              <UiButton v-if="linkChoices.length" variant="outline" size="xs"
                :disabled="!sourceToLink" :loading="linkExisting.isPending.value"
                @click="linkExisting.mutate({ projectId: selectedProject.id, version: selectedProject.version, choice: sourceToLink })">
                {{ t('purchases.detail.attachOrigin') }}
              </UiButton>
              <UiButton v-if="sourceCursor" variant="ghost" size="xs" :loading="fetchingSources" @click="loadMoreSources">
                {{ t('purchases.detail.moreSources') }}
              </UiButton>
            </div>
            <!-- 新增来询内联表单 -->
            <div
              v-if="showAddSourceForm" :inert="!canWriteProject(selectedProject)"
              class="space-y-2.5 rounded-sm border border-border-default bg-shell p-3"
            >
              <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <UiSelect
                  v-model="addSourceForm.kind"
                  :options="sourceKindOptions"
                  class="h-9 w-full"
                />
                <UiInput
                  v-model="addSourceForm.occurredAt"
                  type="datetime-local"
                  class="h-9"
                />
              </div>
              <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <UiInput
                  v-model="addSourceForm.account"
                  class="h-9"
                  :placeholder="t('purchases.create.sourceAccountPlaceholder')"
                />
                <UiInput
                  v-model="addSourceForm.externalId"
                  class="h-9"
                  :placeholder="t('purchases.create.sourceExternalIdPlaceholder')"
                />
              </div>
              <UiInput
                v-model="addSourceForm.summary"
                class="h-9"
                :placeholder="t('purchases.create.sourceSummaryPlaceholder')"
              />
              <div class="flex justify-end gap-2">
                <UiButton variant="ghost" size="xs" @click="closeAddSourceForm()">
                  {{ t('purchases.create.cancelBtn') }}
                </UiButton>
                <UiButton
                  variant="primary"
                  size="xs"
                  :loading="addAndLinkSourceMutation.isPending.value"
                  @click="addAndLinkSourceMutation.mutate()"
                >
                  {{ t('purchases.detail.addSourceBtn') }}
                </UiButton>
              </div>
            </div>

            <p v-if="projectSources.length === 0" class="text-xs text-ink-muted">
              {{ t('purchases.detail.sourcesEmpty') }}
            </p>

            <ul v-else class="space-y-2">
              <li
                v-for="src in projectSources"
                :key="src.id"
                class="space-y-2 rounded-sm border border-border-subtle bg-shell px-3 py-2.5 text-xs"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <UiBadge tone="info">{{ safeT(`purchases.sourceKinds.${src.kind}`, t('purchases.sourceKinds.other')) }}</UiBadge>
                    <span v-if="!readId(src.account) && src.account !== 'engine' && src.account !== 'shared'" class="break-words font-medium text-ink-primary">{{ sourceAccount(src) }}</span>
                  </div>
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-[11px] text-ink-muted gs-tabular">
                      {{ formatDateTime(src.occurredAt) }}
                    </span>
                    <UiButton
                      v-if="readId(src.threadId) && (src.origin === 'chat' || src.origin === 'mail')"
                      size="xs" variant="outline" :loading="openingSourceId === src.id" :disabled="!!openingSourceId"
                      @click="openSource(src)"
                    >
                      {{ t(src.origin === 'chat' ? 'purchases.links.chat' : 'purchases.links.mail') }}
                    </UiButton>
                    <UiButton
                      v-if="canWriteProject(selectedProject) && unlinkingSourceId !== src.id"
                      variant="ghost"
                      size="xs"
                      class="text-cinnabar-ink"
                      @click="unlinkingSourceId = src.id; unlinkReason = ''"
                    >
                      <Unlink :size="12" aria-hidden="true" />
                      {{ t('purchases.detail.unlinkBtn') }}
                    </UiButton>
                  </div>
                </div>
                <p class="text-ink-secondary">{{ displaySourceSummary(src) }}</p>

                <div
                  v-if="unlinkingSourceId === src.id"
                  class="flex flex-wrap items-center gap-2 pt-1"
                >
                  <UiInput
                    v-model="unlinkReason"
                    class="h-8 flex-1 text-xs"
                    :placeholder="t('purchases.detail.unlinkReasonPlaceholder')"
                  />
                  <UiButton
                    variant="danger"
                    size="xs"
                    :loading="unlinkSourceMutation.isPending.value"
                    @click="unlinkSourceMutation.mutate(src.id)"
                  >
                    {{ t('purchases.detail.unlinkConfirmBtn') }}
                  </UiButton>
                  <UiButton variant="ghost" size="xs" @click="cancelUnlinkSource()">
                    {{ t('purchases.create.cancelBtn') }}
                  </UiButton>
                </div>
              </li>
            </ul>
          </div>
        </div>

        <!-- TAB 4：项目审计时间线 -->
        <div v-else class="space-y-3 border-t border-border-subtle pt-4">
          <h4 class="flex items-center gap-1.5 text-xs font-semibold text-ink-primary">
            <Clock :size="13" aria-hidden="true" />
            {{ t('purchases.detail.timelineTitle', { count: selectedProject.events.length }) }}
          </h4>
          <p v-if="selectedProject.events.length === 0" class="text-xs text-ink-muted">
            {{ t('purchases.detail.timelineEmpty') }}
          </p>
          <ol v-else class="space-y-2.5">
            <li
              v-for="ev in [...selectedProject.events].reverse()"
              :key="ev.id"
              class="rounded-sm border border-border-subtle bg-shell px-3 py-2.5 text-xs"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span class="font-mono text-[11px] font-semibold text-brand-primary gs-tabular">
                    {{ t('purchases.board.versionTag', { version: ev.version }) }}
                  </span>
                  <span class="font-medium text-ink-primary">{{ eventKindLabel(ev.kind) }}</span>
                </div>
                <span class="text-[11px] text-ink-muted gs-tabular">
                  {{ formatDateTime(ev.occurredAt) }}
                </span>
              </div>
              <p
                v-if="typeof ev.detail?.evidence === 'string' && ev.detail.evidence"
                class="mt-1 text-ink-secondary"
              >
                {{ ev.detail.evidence }}
              </p>
              <p
                v-else-if="typeof ev.detail?.reason === 'string' && ev.detail.reason"
                class="mt-1 text-ink-secondary"
              >
                {{ ev.detail.reason }}
              </p>
            </li>
          </ol>
        </div>
        </div>
      </div>
    </UiDrawer>

    <!-- ==================== 结构化报价抽屉（支持 /purchases/:projectId/quotes） ==================== -->
    <PurchaseQuoteDrawer
      v-if="quoteDrawerOpen && selectedProject"
      :key="[selectedProject.id, quoteVersionId].join(':')"
      :open="quoteDrawerOpen"
      :focus-version="quoteVersionId"
      :from-discounts="fromDiscounts"
      @back-today="returnToDiscounts"
      @all-versions="showQuoteList"
      @focus-quote="selectedProject && openQuotesForProject(selectedProject, $event)"
      @source="openSource"
      :project-id="selectedProject?.id ?? null"
      :project="selectedProject"
      :chat-sources="chatSources"
      :preferred-conversation-id="originChat?.threadId ?? null"
      :mode="purchaseMode"
      :can-write="canWriteProject(selectedProject)"
      @update:open="!$event && closeQuotes()"
      :is-admin="isAdmin"
      @updated="refreshWorkspace"
    />
  </div>
</template>

<style scoped>
.inquiry-space { container: inquiry / inline-size; }
.inquiry-layout.with-inspector {
  display: grid;
  align-items: start;
  grid-template-columns: minmax(320px, 46%) minmax(0, 1fr);
}
.inquiry-panel {
  position: sticky;
  top: var(--gs-topbar-h);
  min-height: calc(100dvh - var(--gs-topbar-h));
  max-height: calc(100dvh - var(--gs-topbar-h));
  overflow-y: auto;
  overscroll-behavior: contain;
}
@container inquiry (width < 51rem) {
  .inquiry-layout.with-inspector { display: block; }
  .inquiry-layout.with-inspector .inquiry-collection { display: none; }
  .inquiry-panel { position: static; min-height: 0; max-height: none; overflow-y: visible; }
}
</style>
