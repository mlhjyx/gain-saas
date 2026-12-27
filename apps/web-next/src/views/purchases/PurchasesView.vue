<script setup lang="ts">
import { formatDateTime } from '@/utils/format';
import { safeExternalHref } from '@/utils/url';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  AlertTriangle,
  ArrowRight,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  Clock,
  Eye,
  FileSpreadsheet,
  FolderKanban,
  Link2,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Unlink,
  UserCheck,
  UserPlus,
} from '@lucide/vue';
import { computed, reactive, ref, watch } from 'vue';
import { humanizeSourceType } from '@/utils/humanize-labels';
import { buyerCountry } from './buyer-country';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  actPurchase,
  assignPurchaseProject,
  claimPurchaseProject,
  getLegacyQgoDetail,
  listLegacyQgos,
  readPurchases,
  switchPurchaseMode,
  type LegacyQgoItem,
  type PurchaseMode,
  type PurchaseProjectState,
  type PurchaseProjectView,
  type PurchaseSourceKind,
  type PurchaseSourceView,
} from '@/api/domains/purchases';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { companyAvatarProps, EntityAvatar, GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { authSync } from '@/realtime/auth-sync';
import { useSessionStore } from '@/stores/session';
import { createIdempotencyLocker, createUuidV4, isUnknownOutcomeError } from '@/utils/id';
import PurchaseQuoteDrawer from './PurchaseQuoteDrawer.vue';

const { t, te, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const generation = sessionStore.sessionGeneration;
const locker = sessionStore.sessionResource('purchase-keys', createIdempotencyLocker);
const requests = sessionStore.sessionResource('purchase-requests', () =>
  reactive(new Map<string, Parameters<typeof actPurchase>[0]>()));
async function submitPurchase(command: Parameters<typeof actPurchase>[0], key: string) {
  if (generation !== sessionStore.sessionGeneration || purchaseMode.value !== 'active') {
    throw new Error(t('purchases.checkIntent'));
  }
  const original = requests.get(key) ?? command;
  requests.set(key, original);
  try {
    const result = await actPurchase(original, key);
    if ((original.kind === 'intake' && !result.sourceId) ||
        (original.kind === 'open' && !result.projectId)) throw new Error(t('purchases.checkIntent'));
    requests.delete(key);
    return result;
  } catch (error) {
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
  if (!parsed.isValid()) return new Date().toISOString();
  // 防止略微超前系统时间被后端 occurredAt <= now + 60s 拦截
  const safe = parsed.valueOf() > Date.now() ? dayjs() : parsed;
  return safe.toISOString();
}

const isAdmin = computed(() => sessionStore.isAdmin);
const canQueryWorkspace = computed(
  () => sessionStore.isAuthenticated && !sessionStore.isIdentityOnly,
);

// 路由参数中的 projectId（支持 /purchases/:projectId/quotes 深链）
const routeQuoteProjectId = computed<string | null>(() => {
  const raw = route.params.projectId;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return null;
});

// ============================================================================
// 1. 主看板查询：以 GET /api/purchases 返回的 mode 为唯一真值（红线 5）
// ============================================================================

const extraProjects = ref<PurchaseProjectView[]>([]);
const currentCursor = ref<string | null>(null);
const loadingMoreProjects = ref(false);

const boardQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.purchases.list(
      routeQuoteProjectId.value ? { focusId: routeQuoteProjectId.value } : {},
    ),
  ),
  queryFn: async () => {
    const record = sessionStore.boardRead();
    const result = await readPurchases(routeQuoteProjectId.value ? { focusId: routeQuoteProjectId.value } : {});
    record(result.mode);
    return result;
  },
  enabled: canQueryWorkspace,
  staleTime: 15_000,
});

const board = computed(() => boardQuery.data.value ?? null);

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
);

// 合并首页与翻页加载的项目（按 ID 去重，以首页最新数据覆盖）
const allProjects = computed<PurchaseProjectView[]>(() => {
  const map = new Map<string, PurchaseProjectView>();
  for (const p of board.value?.projects ?? []) map.set(p.id, p);
  for (const p of extraProjects.value) {
    if (!map.has(p.id)) map.set(p.id, p);
  }
  return [...map.values()];
});

const nextProjectCursor = computed(() => currentCursor.value ?? board.value?.nextCursor ?? null);

async function loadMoreProjects() {
  const cursor = nextProjectCursor.value;
  if (!cursor || loadingMoreProjects.value) return;
  loadingMoreProjects.value = true;
  try {
    const res = await readPurchases({ cursor });
    const existing = new Set(allProjects.value.map((p) => p.id));
    for (const p of res.projects) {
      if (!existing.has(p.id)) extraProjects.value.push(p);
    }
    currentCursor.value = res.nextCursor;
  } catch (err) {
    handlePurchaseError(err);
  } finally {
    loadingMoreProjects.value = false;
  }
}

async function refreshWorkspace() {
  extraProjects.value = [];
  currentCursor.value = null;
  await queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
}

const membersById = computed(() => {
  const map = new Map<string, string>();
  for (const m of board.value?.members ?? []) map.set(m.id, m.name);
  return map;
});

const sourcesById = computed(() => {
  const map = new Map<string, PurchaseSourceView>();
  for (const s of board.value?.sources ?? []) map.set(s.id, s);
  return map;
});

function ownerDisplayName(project: PurchaseProjectView): string {
  if (!project.ownerMembershipId) return t('purchases.board.unassignedOwner');
  return membersById.value.get(project.ownerMembershipId) ?? project.ownerMembershipId.slice(0, 8);
}

function canWriteProject(project: PurchaseProjectView | null): boolean {
  if (!project || purchaseMode.value !== 'active') return false;
  if (project.needsHandover) return false;
  if (canManageMode.value) return true;
  if (!project.ownerMembershipId) return true;
  return project.ownerMembershipId === myMembershipId.value;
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
// 4. 旧商机只读模式（mode === 'legacy'：listLegacyQgos + getLegacyQgoDetail 抽屉）
// ============================================================================

const legacyStateFilter = ref<'ALL' | 'OPEN' | 'CONVERTED' | 'DROPPED'>('ALL');
const legacySearch = ref('');
const extraLegacyQgos = ref<LegacyQgoItem[]>([]);
const legacyNextCursor = ref<string | null>(null);
const loadingMoreLegacy = ref(false);

const legacyQgosQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.purchases.qgos({
      state: legacyStateFilter.value === 'ALL' ? undefined : legacyStateFilter.value,
    }),
  ),
  queryFn: () =>
    listLegacyQgos({
      state: legacyStateFilter.value === 'ALL' ? undefined : legacyStateFilter.value,
      limit: 50,
    }),
  enabled: computed(
    () => canQueryWorkspace.value && boardQuery.isSuccess.value && purchaseMode.value === 'legacy',
  ),
  staleTime: 30_000,
});

watch(legacyStateFilter, () => {
  extraLegacyQgos.value = [];
  legacyNextCursor.value = null;
});

const legacyItems = computed<LegacyQgoItem[]>(() => {
  const list = [...(legacyQgosQuery.data.value?.data ?? []), ...extraLegacyQgos.value];
  const kw = legacySearch.value.trim().toLowerCase();
  if (!kw) return list;
  return list.filter(
    (item) =>
      item.title.toLowerCase().includes(kw) ||
      item.leadRef.toLowerCase().includes(kw) ||
      (item.nextStep ?? '').toLowerCase().includes(kw),
  );
});

const hasMoreLegacy = computed(() => {
  if (legacyNextCursor.value) return true;
  return Boolean(legacyQgosQuery.data.value?.page?.hasMore && legacyQgosQuery.data.value?.page?.nextCursor);
});

async function loadMoreLegacyQgos() {
  const cursor = legacyNextCursor.value ?? legacyQgosQuery.data.value?.page?.nextCursor ?? null;
  if (!cursor || loadingMoreLegacy.value) return;
  loadingMoreLegacy.value = true;
  try {
    const res = await listLegacyQgos({
      state: legacyStateFilter.value === 'ALL' ? undefined : legacyStateFilter.value,
      limit: 50,
      cursor,
    });
    const seen = new Set(legacyItems.value.map((i) => i.id));
    for (const item of res.data) {
      if (!seen.has(item.id)) extraLegacyQgos.value.push(item);
    }
    legacyNextCursor.value = res.page?.hasMore ? (res.page.nextCursor ?? null) : null;
  } catch (err) {
    handlePurchaseError(err);
  } finally {
    loadingMoreLegacy.value = false;
  }
}

const legacyDetailDrawerOpen = ref(false);
const selectedLegacyId = ref<string | null>(null);

const legacyDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.qgoDetail(selectedLegacyId.value ?? 'none')),
  queryFn: () => getLegacyQgoDetail(selectedLegacyId.value!),
  enabled: computed(() => legacyDetailDrawerOpen.value && Boolean(selectedLegacyId.value)),
  staleTime: 30_000,
});

const legacyEvidence = computed(() => {
  const qgo = legacyDetailQuery.data.value;
  return qgo && Array.isArray(qgo.evidence) ? qgo.evidence : [];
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
const stageFilter = ref<'all' | PurchaseProjectState>('all');
const ownerFilter = ref<string>('all');
const viewMode = ref<'board' | 'list'>('board');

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
}

const filteredProjects = computed<PurchaseProjectView[]>(() => {
  const kw = searchKeyword.value.trim().toLowerCase();
  return allProjects.value.filter((p) => {
    if (stageFilter.value !== 'all' && p.state !== stageFilter.value) return false;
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

// Only the current won event carries a project-level amount. Preserve its decimal string.
function wonAmount(project: PurchaseProjectView) {
  if (project.state !== 'won' || !project.currentOutcomeId) return '';
  const detail = project.events.find(event => event.id === project.currentOutcomeId && event.kind === 'won')?.detail;
  return typeof detail?.currency === 'string' && typeof detail.amount === 'string'
    ? [detail.currency, detail.amount].join(' ')
    : '';
}

const sortableColumns = [
  { key: 'title', label: 'purchases.board.tableColProject' },
  { key: 'state', label: 'purchases.board.tableColStage' },
  { key: 'owner', label: 'purchases.board.tableColOwner' },
] as const;
type SortColumn = (typeof sortableColumns)[number]['key'];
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
const createOriginMode = sessionStore.sessionResource('purchase-origin', () => ref<'intake' | 'existing'>('intake'));
const existingOriginType = sessionStore.sessionResource('purchase-existing', () => ref<'source' | 'delivery'>('source'));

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

const existingSourceOptions = computed<SelectOption[]>(() =>
  (board.value?.sources ?? []).map((s) => ({
    value: s.id,
    label: `[${safeT(`purchases.sourceKinds.${s.kind}`, t('purchases.sourceKinds.other'))}] ${s.account} · ${s.summary.slice(0, 42)}`,
  })),
);

const existingDeliveryOptions = computed<SelectOption[]>(() =>
  (board.value?.deliveries ?? []).map((d) => ({
    value: d.id,
    label: `${d.companyName || d.buyerCompanyId.slice(0, 8)} · ${d.leadId.slice(0, 8)}`,
  })),
);

const createForm = sessionStore.sessionResource('purchase-create-form', () => reactive({
  title: '',
  productsText: '',
  participantsText: '',
  nextStep: '',
  sourceKind: 'email' as Exclude<PurchaseSourceKind, 'delivery'>,
  sourceAccount: '',
  sourceExternalId: '',
  sourceOccurredAt: nowLocalInput(),
  sourceSummary: '',
  existingSourceId: '',
  existingDeliveryId: '',
}));

const pendingCreateIntakeSourceId = sessionStore.sessionResource('purchase-source', () => ref<string | null>(null));
const pendingCreateExternalId = sessionStore.sessionResource('purchase-external', () => ref<string | null>(null));
const hasUncertainCreateRequest = computed(() => [...requests.values()].some(command =>
  command.kind === 'open' || (command.kind === 'intake' && !command.projectId)));
const hasRecordedIntakeSource = computed(() => Boolean(pendingCreateIntakeSourceId.value));
const pendingCreate = computed(() => hasUncertainCreateRequest.value || hasRecordedIntakeSource.value);
let createActiveSlot: string | null = null;
let lastCreateExistingSlot: string | null = null;

function resetCreatePendingState() {
  pendingCreateIntakeSourceId.value = null;
  pendingCreateExternalId.value = null;
  createActiveSlot = null;
  locker.release('create-intake');
  locker.release('create-open:intake');
  if (lastCreateExistingSlot) {
    locker.release(lastCreateExistingSlot);
    lastCreateExistingSlot = null;
  }
}

function restartCreate() {
  if (hasUncertainCreateRequest.value || purchaseMode.value !== 'active') return;
  resetCreatePendingState();
  openCreateDialog();
}

function openCreateDialog() {
  if (pendingCreate.value) {
    createDialogOpen.value = true;
    return;
  }
  createForm.title = '';
  createForm.productsText = '';
  createForm.participantsText = '';
  createForm.nextStep = '';
  createForm.sourceKind = 'email';
  createForm.sourceAccount = '';
  createForm.sourceExternalId = '';
  createForm.sourceOccurredAt = nowLocalInput();
  createForm.sourceSummary = '';
  createForm.existingSourceId = board.value?.sources?.[0]?.id ?? '';
  createForm.existingDeliveryId = board.value?.deliveries?.[0]?.id ?? '';
  createOriginMode.value = 'intake';
  existingOriginType.value = (board.value?.sources?.length ?? 0) > 0 ? 'source' : 'delivery';
  createDialogOpen.value = true;
}

const createProjectMutation = useMutation({
  mutationFn: async () => {
    if (purchaseMode.value !== 'active') throw new Error(t('purchases.checkIntent'));
    const title = createForm.title.trim();
    if (!title) throw new Error(t('purchases.create.validationTitleRequired'));

    const products = parseList(createForm.productsText);
    const participants = parseList(createForm.participantsText);
    const nextStep = createForm.nextStep.trim() || undefined;

    if (createOriginMode.value === 'intake') {
      let sourceId = pendingCreateIntakeSourceId.value;
      if (!sourceId) {
        const account = createForm.sourceAccount.trim();
        const summary = createForm.sourceSummary.trim();
        if (!account || !summary) {
          throw new Error(t('purchases.create.validationSourceRequired'));
        }
        if (!pendingCreateExternalId.value) {
          pendingCreateExternalId.value =
            createForm.sourceExternalId.trim() || createUuidV4();
        }
        const intakeSlot = 'create-intake';
        createActiveSlot = intakeSlot;
        const intakeCmd = locker.acquire(intakeSlot);
        const intakeRes = await submitPurchase(
          {
            commandId: intakeCmd,
            kind: 'intake',
            source: {
              kind: createForm.sourceKind,
              account,
              externalId: pendingCreateExternalId.value,
              summary,
              occurredAt: toIsoOffset(createForm.sourceOccurredAt),
            },
          },
          intakeCmd,
        );
        locker.release(intakeSlot);
        createActiveSlot = null;
        sourceId = intakeRes.sourceId!;
        pendingCreateIntakeSourceId.value = sourceId;
      }

      if (purchaseMode.value !== 'active') throw new Error(t('purchases.checkIntent'));
      const openSlot = 'create-open:intake';
      createActiveSlot = openSlot;
      const openCmd = locker.acquire(openSlot);
      return submitPurchase(
        {
          commandId: openCmd,
          kind: 'open',
          sourceId,
          title,
          products,
          participants,
          ...(nextStep ? { nextStep } : {}),
        },
        openCmd,
      );
    }

    // 关联已有来源或交付（后端要求 sourceId 与 deliveryId 二选一互斥）
    if (existingOriginType.value === 'source') {
      if (!createForm.existingSourceId) {
        throw new Error(t('purchases.create.validationExistingRequired'));
      }
      const openSlot = `create-open:source:${createForm.existingSourceId}`;
      createActiveSlot = openSlot;
      lastCreateExistingSlot = openSlot;
      const openCmd = locker.acquire(openSlot);
      return submitPurchase(
        {
          commandId: openCmd,
          kind: 'open',
          sourceId: createForm.existingSourceId,
          title,
          products,
          participants,
          ...(nextStep ? { nextStep } : {}),
        },
        openCmd,
      );
    }

    if (!createForm.existingDeliveryId) {
      throw new Error(t('purchases.create.validationExistingRequired'));
    }
    const openSlot = `create-open:delivery:${createForm.existingDeliveryId}`;
    createActiveSlot = openSlot;
    lastCreateExistingSlot = openSlot;
    const openCmd = locker.acquire(openSlot);
    return submitPurchase(
      {
        commandId: openCmd,
        kind: 'open',
        deliveryId: createForm.existingDeliveryId,
        title,
        products,
        participants,
        ...(nextStep ? { nextStep } : {}),
      },
      openCmd,
    );
  },
  onSuccess: async (res) => {
    if (createActiveSlot) {
      locker.release(createActiveSlot);
    }
    resetCreatePendingState();
    toast.success(t('purchases.create.createdToast'));
    createDialogOpen.value = false;
    await refreshWorkspace();
    if (res.projectId) {
      selectedProjectId.value = res.projectId;
      detailDrawerOpen.value = true;
    }
  },
  onError: (err) => {
    if (createActiveSlot) {
      const failedSlot = createActiveSlot;
      createActiveSlot = null;
      const stillLocked = locker.settleError(failedSlot, err);
      if (!stillLocked && failedSlot === 'create-intake') {
        pendingCreateExternalId.value = null;
      }
    }
    handlePurchaseError(err);
  },
});

// ============================================================================
// 7. 项目详情与推进抽屉（所有写动作必带 UUID commandId + 乐观锁 version）
// ============================================================================

const detailDrawerOpen = ref(false);
const selectedProjectId = ref<string | null>(null);
const detailTab = ref<'progress' | 'outcome' | 'edit' | 'timeline'>('progress');

const selectedProject = computed<PurchaseProjectView | null>(
  () => allProjects.value.find((p) => p.id === selectedProjectId.value) ?? null,
);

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

const confirmForm = reactive({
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

type LinkIntent = { form: typeof addSourceForm; externalId: string; sourceId?: string };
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
  assignOwnerId.value = project.ownerMembershipId ?? board.value?.members?.[0]?.id ?? '';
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
  () => [selectedProject.value?.id, selectedProject.value?.version] as const,
  () => {
    syncFormsFromProject(selectedProject.value);
  },
);

function openProjectDetail(project: PurchaseProjectView) {
  selectedProjectId.value = project.id;
  detailTab.value = 'progress';
  syncFormsFromProject(project);
  detailDrawerOpen.value = true;
}

const projectSources = computed<PurchaseSourceView[]>(() => {
  const p = selectedProject.value;
  if (!p) return [];
  return p.sourceIds
    .map((id) => sourcesById.value.get(id))
    .filter((s): s is PurchaseSourceView => Boolean(s));
});

const outcomeSourceOptions = computed<SelectOption[]>(() => [
  { value: '__auto__', label: t('purchases.detail.outcomeSourceAuto') },
  ...projectSources.value.map((s) => ({
    value: s.id,
    label: `[${safeT(`purchases.sourceKinds.${s.kind}`, t('purchases.sourceKinds.other'))}] ${s.account}`,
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
    const buyerName = confirmForm.buyerName.trim();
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
        occurredAt: toIsoOffset(outcomeForm.occurredAt),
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
            occurredAt: toIsoOffset(addSourceForm.occurredAt),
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

// ============================================================================
// 8. 结构化报价抽屉联动（支持 /purchases/:projectId/quotes 深链自动打开与同步关闭）
// ============================================================================

const quoteDrawerOpen = ref(false);
const quoteProjectId = ref<string | null>(null);

const quoteProject = computed<PurchaseProjectView | null>(
  () => allProjects.value.find((p) => p.id === quoteProjectId.value) ?? null,
);

// 监听路由变化：/purchases/:projectId/quotes 自动打开对应项目报价抽屉
watch(
  routeQuoteProjectId,
  (pid) => {
    if (pid) {
      quoteProjectId.value = pid;
      quoteDrawerOpen.value = true;
    } else if (route.name === 'workbench-purchases' && quoteDrawerOpen.value) {
      quoteDrawerOpen.value = false;
    }
  },
  { immediate: true },
);

// 关闭报价抽屉时，若当前位于 /purchases/:projectId/quotes 则回到 /purchases
watch(quoteDrawerOpen, (isOpen) => {
  if (!isOpen && route.name === 'workbench-purchase-quotes') {
    void router.push({ name: 'workbench-purchases' });
  }
});

function openQuotesForProject(project: PurchaseProjectView) {
  quoteProjectId.value = project.id;
  quoteDrawerOpen.value = true;
  if (route.name !== 'workbench-purchase-quotes' || routeQuoteProjectId.value !== project.id) {
    void router.push({
      name: 'workbench-purchase-quotes',
      params: { projectId: project.id },
    });
  }
}
</script>

<template>
  <div class="mx-auto w-full min-w-0 max-w-[1680px] space-y-4 bg-surface px-4 py-4 sm:px-6">
    <p v-if="requests.size || pendingLinks.size" class="gs-panel-brass p-3 text-sm">
      {{ t('purchases.checkIntent') }}
    </p>
    <header class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="font-display text-[24px] font-semibold tracking-tight text-ink-primary">
          {{ t('purchases.pageTitle') }}
        </h1>
        <span v-if="board" class="inline-flex items-center gap-1.5 text-xs text-ink-muted">
          <span class="gs-dot" :class="purchaseMode === 'active' ? 'gs-dot-success' : purchaseMode === 'paused' ? 'gs-dot-warning' : 'gs-dot-neutral'" />
          {{ purchaseMode === 'active' ? t('purchases.mode.activeBadge')
            : purchaseMode === 'paused' ? t('purchases.mode.pausedBadge') : t('purchases.mode.legacyBadge') }}
        </span>
      </div>

      <!-- 顶栏操作区：按模式与 Admin/Member 角色精准裁剪（零 403） -->
      <div class="flex flex-wrap items-center gap-2">
        <UiButton
          variant="ghost"
          size="sm"
          :loading="boardQuery.isFetching.value"
          @click="refreshWorkspace"
        >
          <RefreshCw :size="14" aria-hidden="true" />
          {{ t('purchases.refresh') }}
        </UiButton>

        <!-- 仅 Admin 可见：模式切换（legacy -> active / active <-> paused） -->
        <template v-if="board && canManageMode">
          <UiButton
            v-if="purchaseMode === 'legacy'"
            variant="primary"
            size="sm"
            @click="openModeSwitchDialog('active')"
          >
            <PlayCircle :size="14" aria-hidden="true" />
            {{ t('purchases.mode.switchToActiveBtn') }}
          </UiButton>

          <UiButton
            v-else-if="purchaseMode === 'active'"
            variant="outline"
            size="sm"
            @click="openModeSwitchDialog('paused')"
          >
            <PauseCircle :size="14" aria-hidden="true" />
            {{ t('purchases.mode.pauseBtn') }}
          </UiButton>

          <UiButton
            v-else-if="purchaseMode === 'paused'"
            variant="primary"
            size="sm"
            @click="openModeSwitchDialog('active')"
          >
            <PlayCircle :size="14" aria-hidden="true" />
            {{ t('purchases.mode.resumeBtn') }}
          </UiButton>
        </template>

        <!-- active 态主行动：新建采购项目 -->
        <UiButton
          v-if="board && purchaseMode === 'active'"
          variant="primary"
          size="sm"
          @click="openCreateDialog"
        >
          <Plus :size="15" aria-hidden="true" />
          {{ t('purchases.filters.createProjectBtn') }}
        </UiButton>
      </div>
    </header>

    <!-- ==================== 首屏加载 / 错误态 ==================== -->
    <div
      v-if="boardQuery.isPending.value"
      class="gs-card flex items-center justify-center gap-3 py-20 text-sm text-ink-muted"
    >
      <RefreshCw :size="16" class="animate-spin" aria-hidden="true" />
      <span>{{ t('purchases.loading') }}</span>
    </div>

    <div
      v-else-if="boardQuery.isError.value"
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

    <!-- ==================== 分支 A：mode === 'legacy' 旧商机只读兜底 ==================== -->
    <template v-else-if="purchaseMode === 'legacy'">
      <!-- 强制只读提示条 -->
      <section class="flex items-start gap-4 rounded-md border border-brass-border bg-brass-bg/60 px-4 py-3 text-ink-secondary" role="status">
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
      </section>

      <!-- 旧商机筛选条 -->
      <section class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <h3 class="text-sm font-semibold text-ink-primary">
            {{ t('purchases.legacy.sectionTitle') }}
          </h3>
          <span class="gs-triad-slate">{{ t('purchases.legacy.readOnlyTag') }}</span>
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
          v-if="legacyQgosQuery.isPending.value"
          class="flex items-center justify-center gap-2 py-14 text-xs text-ink-muted"
        >
          <RefreshCw :size="15" class="animate-spin" aria-hidden="true" />
          <span>{{ t('purchases.loading') }}</span>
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
          v-if="hasMoreLegacy"
          class="flex justify-center border-t border-border-subtle bg-shell px-4 py-3"
        >
          <UiButton
            variant="outline"
            size="xs"
            :loading="loadingMoreLegacy"
            @click="loadMoreLegacyQgos"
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

      <UiTabs v-model="stageFilter" :items="stageFilterOptions" variant="underline" />

      <section class="flex flex-wrap items-baseline gap-x-6 gap-y-2 text-xs">
        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.totalProjects') }}</p>
          <p class="text-sm font-semibold text-ink-primary gs-tabular">
            {{ reportTotals?.projects ?? allProjects.length }}
          </p>
        </div>

        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.acceptedProjects') }}</p>
          <p class="text-sm font-semibold text-ink-primary gs-tabular">
            {{ reportTotals?.accepted ?? 0 }}
          </p>
        </div>

        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.quotedProjects') }}</p>
          <p class="text-sm font-semibold text-brand-primary gs-tabular">
            {{ reportTotals?.quoted ?? 0 }}
          </p>
        </div>

        <div class="flex flex-wrap items-baseline gap-2">
          <p class="text-xs text-ink-muted">{{ t('purchases.summary.wonProjects') }}</p>
          <p class="text-sm font-semibold text-pine-ink gs-tabular">
            {{ reportTotals?.won ?? 0 }}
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

      <!-- 筛选与视图切换工具栏 -->
      <section class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <UiTabs v-model="viewMode" :items="viewModeTabs" variant="segmented" />
          <div class="flex min-w-0 flex-auto flex-wrap items-center justify-end gap-2.5">
            <div class="relative min-w-44 flex-1 sm:max-w-sm">
              <Search
                :size="14"
                class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted"
                aria-hidden="true"
              />
              <UiInput
                v-model="searchKeyword"
                :aria-label="t('purchases.filters.searchPlaceholder')"
                class="h-8.5 pl-8.5 text-xs"
                :placeholder="t('purchases.filters.searchPlaceholder')"
              />
            </div>

            <UiSelect v-model="ownerFilter" :options="ownerFilterOptions" :aria-label="t('purchases.board.tableColOwner')" />

            <UiButton
              v-if="hasActiveFilters"
              variant="ghost"
              size="xs"
              @click="resetFilters"
            >
              {{ t('purchases.filters.clearFilters') }}
            </UiButton>
          </div>

          <span class="gs-tabular text-xs text-ink-muted">
            {{ t('purchases.filters.resultCount', { count: filteredProjects.length }) }}
          </span>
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
              : t('purchases.board.emptyTitle')
          }}
        </h3>
        <p class="mt-1 max-w-md text-xs text-ink-secondary">
          {{
            hasActiveFilters
              ? t('purchases.board.emptyFilteredDesc')
              : t('purchases.board.emptyDesc')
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
              :class="project.state === 'quoted' || (detailDrawerOpen && selectedProjectId === project.id) || (quoteDrawerOpen && quoteProjectId === project.id)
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
                </div>
                <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
                  {{ t('purchases.board.versionTag', { version: project.version }) }}
                </span>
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
                <span class="gs-tabular">{{ t('purchases.board.sourcesCount', { count: project.sourceIds.length }) }}</span>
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

      <!-- 视图 2：高密度列表视图（List） -->
      <section v-else class="min-w-0 bg-surface">
        <div class="overflow-x-auto">
          <table class="w-full min-w-[960px] border-collapse text-left text-xs">
            <thead class="border-b border-border-subtle text-ink-secondary">
              <tr>
                <th v-for="column in sortableColumns" :key="column.key" scope="col" class="px-3 py-2 font-medium"
                  :aria-sort="sortColumn === column.key ? (sortDescending ? 'descending' : 'ascending') : 'none'">
                  <button type="button" class="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap py-1 hover:text-brand-primary"
                    @click="sortTable(column.key)">
                    {{ t(column.label) }}
                    <ArrowUpDown v-if="sortColumn !== column.key" :size="13" aria-hidden="true" />
                    <ArrowDown v-else-if="sortDescending" :size="13" aria-hidden="true" />
                    <ArrowUp v-else :size="13" aria-hidden="true" />
                  </button>
                </th>
                <th class="px-3 py-2 text-right font-medium">{{ t('purchases.board.tableColWon') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.board.tableColProducts') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.board.tableColNextStep') }}</th>
                <th class="px-4 py-2.5 font-medium">{{ t('purchases.board.tableColUpdated') }}</th>
                <th class="px-4 py-2.5 text-right font-medium">{{ t('purchases.board.tableColActions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="project in sortedProjects"
                :key="project.id"
                class="gs-table-row"
                :data-selected="(detailDrawerOpen && selectedProjectId === project.id) || (quoteDrawerOpen && quoteProjectId === project.id)"
              >
                <td class="max-w-64 px-3 py-3">
                  <button type="button" class="flex w-full cursor-pointer items-center gap-2.5 text-left hover:text-brand-primary"
                    @click="openProjectDetail(project)">
                    <EntityAvatar kind="company" v-bind="companyAvatarProps(project)" :country="buyerCountry(project)" :name="project.buyerName || '?'" />
                    <span class="min-w-0">
                      <span class="block truncate text-[13px] font-semibold">{{ project.title }}</span>
                      <span class="block truncate text-xs text-ink-muted">{{ project.buyerName || t('purchases.board.unconfirmedBuyer') }}</span>
                    </span>
                  </button>
                </td>
                <td class="px-4 py-3">
                  <UiBadge :tone="stateTone(project.state)" dot>
                    {{ safeT(`purchases.states.${project.state}`, t('purchases.errors.unknownStatus')) }}
                  </UiBadge>
                </td>
                <td class="px-4 py-3">
                  <div class="flex flex-wrap items-center gap-1.5 text-ink-secondary">
                    <span>{{ ownerDisplayName(project) }}</span>
                    <span v-if="project.needsHandover" class="gs-triad-amber">
                      {{ t('purchases.board.needsHandoverTag') }}
                    </span>
                  </div>
                </td>
                <td class="gs-tabular whitespace-nowrap px-3 py-3 text-right font-semibold">
                  {{ wonAmount(project) || '—' }}
                </td>
                <td class="max-w-[200px] truncate px-4 py-3 text-ink-secondary">
                  {{ project.products.length > 0 ? project.products.join(' · ') : '—' }}
                </td>
                <td class="max-w-[240px] truncate px-4 py-3 text-ink-secondary">
                  {{ project.nextStep || t('purchases.board.noNextStep') }}
                </td>
                <td class="px-4 py-3 text-ink-muted gs-tabular">
                  {{ t('purchases.board.sourcesCount', { count: project.sourceIds.length }) }}
                  ·
                  {{ t('purchases.board.versionTag', { version: project.version }) }}
                </td>
                <td class="px-4 py-3 text-right">
                  <div class="inline-flex items-center gap-1.5">
                    <UiButton
                      variant="outline"
                      size="xs"
                      @click="openQuotesForProject(project)"
                    >
                      <FileSpreadsheet :size="12" aria-hidden="true" />
                      {{ t('purchases.board.openQuotesBtn') }}
                    </UiButton>
                    <UiButton
                      variant="secondary"
                      size="xs"
                      @click="openProjectDetail(project)"
                    >
                      {{ t('purchases.board.openDetailBtn') }}
                    </UiButton>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 加载更多分页按钮 -->
      <div v-if="nextProjectCursor" class="flex justify-center">
        <UiButton
          variant="outline"
          size="sm"
          :loading="loadingMoreProjects"
          @click="loadMoreProjects"
        >
          {{ t('purchases.board.loadMoreProjects') }}
        </UiButton>
      </div>
    </template>

    <!-- ==================== 二次确认弹窗：采购模式切换（Admin 专属） ==================== -->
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
      <p v-if="hasUncertainCreateRequest" class="gs-panel-brass p-3 text-sm">{{ t('purchases.checkIntent') }}</p>
      <p v-else-if="hasRecordedIntakeSource" role="status" class="gs-panel-brass p-3 text-sm">
        {{ t('purchases.create.sourceRecorded') }}
      </p>
      <p v-if="purchaseMode !== 'active'" role="status" class="gs-panel-brass p-3">{{ t('common.lockedMode') }}</p>
      <form class="space-y-4" :inert="hasUncertainCreateRequest || purchaseMode !== 'active'" @submit.prevent="createProjectMutation.mutate()">
        <UiTabs variant="underline" v-if="!hasRecordedIntakeSource" v-model="createOriginMode" :items="createModeTabs" />

        <!-- 模式 A：登记新来询并建单 -->
        <div v-if="createOriginMode === 'intake'" :inert="hasRecordedIntakeSource" class="space-y-3 rounded-sm border border-border-subtle bg-shell p-3.5">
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
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium"
              :class="
                existingOriginType === 'source'
                  ? 'border-brand-border bg-brand-tint text-brand-ink'
                  : 'border-border-subtle bg-surface text-ink-secondary'
              "
              @click="existingOriginType = 'source'"
            >
              {{ t('purchases.create.existingTypeSource', { count: existingSourceOptions.length }) }}
            </button>
            <button
              type="button"
              class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium"
              :class="
                existingOriginType === 'delivery'
                  ? 'border-brand-border bg-brand-tint text-brand-ink'
                  : 'border-border-subtle bg-surface text-ink-secondary'
              "
              @click="existingOriginType = 'delivery'"
            >
              {{ t('purchases.create.existingTypeDelivery', { count: existingDeliveryOptions.length }) }}
            </button>
          </div>

          <template v-if="existingOriginType === 'source'">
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
        <UiButton v-if="hasRecordedIntakeSource && !hasUncertainCreateRequest"
          variant="secondary" size="sm" :disabled="purchaseMode !== 'active'" @click="restartCreate">
          {{ t('purchases.create.startOver') }}
        </UiButton>
        <UiButton variant="outline" size="sm" @click="createDialogOpen = false">
          {{ t('purchases.create.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="purchaseMode !== 'active'"
          :loading="createProjectMutation.isPending.value"
          @click="createProjectMutation.mutate()"
        >
          {{
            createProjectMutation.isPending.value
              ? t('purchases.create.submitting')
              : t('purchases.create.submitBtn')
          }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- ==================== 旧商机只读详情抽屉（mode === 'legacy'） ==================== -->
    <UiDrawer
      v-model:open="legacyDetailDrawerOpen"
      :title="legacyDetailQuery.data.value?.title || t('purchases.legacy.detailDrawerTitle')"
      :description="t('purchases.legacy.detailDrawerDesc')"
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
      v-model:open="detailDrawerOpen"
      :title="selectedProject?.title || t('purchases.detail.drawerTitleFallback')"
      :description="
        selectedProject
          ? t('purchases.detail.drawerDesc', { version: selectedProject.version })
          : ''
      "
      size="lg"
    >
      <div v-if="selectedProject" class="space-y-5">
        <!-- 顶部项目概览暖杏托盘 + 一键进入结构化报价 -->
        <section class="space-y-3 border-b border-border-subtle pb-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2">
              <UiBadge :tone="stateTone(selectedProject.state)" dot>
                {{ safeT(`purchases.states.${selectedProject.state}`, t('purchases.errors.unknownStatus')) }}
              </UiBadge>
              <span class="gs-triad-slate gs-tabular">
                {{ t('purchases.board.versionTag', { version: selectedProject.version }) }}
              </span>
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
                :disabled="!assignOwnerId"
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
                <div class="space-y-1">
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
          <div class="space-y-3 border-t border-border-subtle pt-4">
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
                  :disabled="!canWriteProject(selectedProject)"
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
                    <span class="font-medium text-ink-primary">{{ src.account }}</span>
                  </div>
                  <div class="flex items-center gap-2">
                    <span class="text-[11px] text-ink-muted gs-tabular">
                      {{ formatDateTime(src.occurredAt) }}
                    </span>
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
                <p class="text-ink-secondary">{{ src.summary }}</p>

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
    </UiDrawer>

    <!-- ==================== 结构化报价抽屉（支持 /purchases/:projectId/quotes） ==================== -->
    <PurchaseQuoteDrawer
      v-model:open="quoteDrawerOpen"
      :project-id="quoteProjectId"
      :project="quoteProject"
      :mode="purchaseMode"
      :can-write="canWriteProject(quoteProject)"
      :is-admin="isAdmin"
      @updated="refreshWorkspace"
    />
  </div>
</template>
