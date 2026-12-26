<script setup lang="ts">
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  CalendarCheck,
  Check,
  Clock,
  Play,
  RefreshCw,
  ShieldCheck,
  Users,
  X,
} from '@lucide/vue';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { adminCustomersApi } from '@/api/domains/customers';
import {
  fetchTodayAdminSummary,
  fetchTodayMemberSummary,
  submitPurchaseHandoverAction,
  updateChatReminder,
  type ContactLookupRequestItem,
  type NotificationsData,
  type PurchaseHandoverItem,
  type WorkspaceContextData,
} from '@/api/domains/workspace';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import {
  EmptyCatalogAtelier,
  EmptyTodayClear,
  GainosOpticalIcon,
} from '@/assets/brand';
import { loginHalftoneGlobeUrl } from '@/assets/generated';
import { toast, UiButton, UiDrawer, UiInput } from '@/components/ui';
import { SHORTCUT_KEYS, useShortcuts } from '@/composables/useShortcuts';
import { routeBuilders, ROUTES } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';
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
const bgTasksStore = useBgTasksStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const isDayZero = computed(() => sessionStore.isAuthenticated && sessionStore.companyId === null);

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

const greetingText = computed(() => {
  const hour = new Date().getHours();
  if (hour < 12) return t('workbench.today.greetingMorning', { name: displayName.value });
  if (hour < 18) return t('workbench.today.greetingAfternoon', { name: displayName.value });
  return t('workbench.today.greetingEvening', { name: displayName.value });
});

const formattedTodayDate = computed(() =>
  locale.value === 'en-US' ? dayjs().format('ddd, MMM D, YYYY') : dayjs().format('YYYY年M月D日'),
);

const unreadNotificationsCount = computed(() => notificationsCache.data.value?.unreadCount ?? 0);

// ── Admin 桶位派生 ──

const adminHealthBucket = computed(() => adminSummaryQuery.data.value?.health ?? null);
const adminLookupsBucket = computed(() => adminSummaryQuery.data.value?.pendingLookups ?? null);
const adminTasksBucket = computed(() => adminSummaryQuery.data.value?.tasksSummary ?? null);
const adminHandoversBucket = computed(() => adminSummaryQuery.data.value?.handovers ?? null);

const activeBreakers = computed(() => {
  const list = adminHealthBucket.value?.data?.breakers ?? [];
  return list.filter((b) => b.state && b.state !== 'CLOSED');
});

const openBreakerCount = computed(
  () => activeBreakers.value.filter((b) => b.state === 'OPEN').length,
);

const halfOpenBreakerCount = computed(
  () => activeBreakers.value.filter((b) => b.state !== 'OPEN').length,
);

const complianceGates = computed<ComplianceGateItem[]>(() =>
  buildComplianceGates({
    hasVerifiedEvidence: sessionStore.companyId !== null,
    openBreakerCount: openBreakerCount.value,
    halfOpenBreakerCount: halfOpenBreakerCount.value,
  }),
);

const passedGateCount = computed(
  () => complianceGates.value.filter((gate) => gate.state === 'pass').length,
);

const pendingLookupItems = computed<ContactLookupRequestItem[]>(
  () => adminLookupsBucket.value?.data ?? [],
);

const showAdminHandoverSection = computed(() => {
  if (!adminHandoversBucket.value) return false;
  if (!adminHandoversBucket.value.ok) return true;
  return adminHandoversBucket.value.data?.enabled !== false;
});

const adminHandoverItems = computed<PurchaseHandoverItem[]>(
  () => adminHandoversBucket.value?.data?.items ?? [],
);

const hasAdminStreamItems = computed(
  () =>
    pendingLookupItems.value.length > 0 ||
    (showAdminHandoverSection.value && adminHandoverItems.value.length > 0),
);

// ── Member 桶位派生 ──

const memberRemindersBucket = computed(() => memberSummaryQuery.data.value?.reminders ?? null);
const memberHandoversBucket = computed(() => memberSummaryQuery.data.value?.handovers ?? null);
const memberLookupsBucket = computed(() => memberSummaryQuery.data.value?.myLookups ?? null);

const showMemberHandoverSection = computed(() => {
  if (!memberHandoversBucket.value) return false;
  if (!memberHandoversBucket.value.ok) return true;
  return memberHandoversBucket.value.data?.enabled !== false;
});

const memberReminderItems = computed(() => memberRemindersBucket.value?.data ?? []);
const memberHandoverItems = computed<PurchaseHandoverItem[]>(
  () => memberHandoversBucket.value?.data?.items ?? [],
);
const memberLookupItems = computed<ContactLookupRequestItem[]>(
  () => memberLookupsBucket.value?.data ?? [],
);

const hasMemberStreamItems = computed(
  () =>
    memberReminderItems.value.length > 0 ||
    (showMemberHandoverSection.value && memberHandoverItems.value.length > 0),
);

// ── 顶部指标带派生 ──

const totalPendingActions = computed(() => {
  if (isAdmin.value) {
    const handoverCount = showAdminHandoverSection.value ? adminHandoverItems.value.length : 0;
    return openBreakerCount.value + pendingLookupItems.value.length + handoverCount;
  }
  const handoverCount = showMemberHandoverSection.value ? memberHandoverItems.value.length : 0;
  return memberReminderItems.value.length + handoverCount;
});

const healthPostureTone = computed<'pine' | 'brass' | 'cinnabar'>(() => {
  if (!isAdmin.value) return 'pine';
  if (openBreakerCount.value > 0) return 'cinnabar';
  if (halfOpenBreakerCount.value > 0 || (adminHealthBucket.value && !adminHealthBucket.value.ok)) {
    return 'brass';
  }
  return 'pine';
});

const healthPostureLabel = computed(() => {
  if (healthPostureTone.value === 'cinnabar') return t('workbench.today.statusHealthBlocked');
  if (healthPostureTone.value === 'brass') return t('workbench.today.statusHealthWarn');
  return t('workbench.today.statusHealthOk');
});

const isLoadingPrimary = computed(() =>
  isAdmin.value ? adminSummaryQuery.isPending.value : memberSummaryQuery.isPending.value,
);

// ── Admin 查人审批抽屉与连批体验 ──

const approvalDrawerOpen = ref(false);
const activeLookupId = ref<string | null>(null);
const rejectReason = ref('');
const rejectReasonError = ref(false);

const activeLookupIndex = computed(() =>
  pendingLookupItems.value.findIndex((item) => item.id === activeLookupId.value),
);

const activeLookupItem = computed<ContactLookupRequestItem | null>(() => {
  if (!activeLookupId.value) return null;
  return pendingLookupItems.value.find((item) => item.id === activeLookupId.value) ?? null;
});

function openApprovalDrawer(item: ContactLookupRequestItem) {
  activeLookupId.value = item.id;
  rejectReason.value = '';
  rejectReasonError.value = false;
  approvalDrawerOpen.value = true;
}

function advanceOrCloseDrawer(handledId: string) {
  const remaining = pendingLookupItems.value.filter((item) => item.id !== handledId);
  if (remaining.length > 0 && remaining[0]) {
    activeLookupId.value = remaining[0].id;
    rejectReason.value = '';
    rejectReasonError.value = false;
  } else {
    approvalDrawerOpen.value = false;
    activeLookupId.value = null;
  }
}

function skipToNextLookup() {
  const items = pendingLookupItems.value;
  if (items.length <= 1) {
    approvalDrawerOpen.value = false;
    return;
  }
  const nextIdx = (activeLookupIndex.value + 1) % items.length;
  const nextItem = items[nextIdx];
  if (nextItem) {
    activeLookupId.value = nextItem.id;
    rejectReason.value = '';
    rejectReasonError.value = false;
  }
}

useShortcuts([
  {
    combo: SHORTCUT_KEYS.CLOSE_OVERLAY,
    priority: 10,
    enabled: approvalDrawerOpen,
    handler: () => {
      approvalDrawerOpen.value = false;
    },
  },
]);

const approveLookupMutation = useMutation({
  mutationFn: (requestId: string) =>
    adminCustomersApi.approveLookupRequest(requestId, { executeNow: true }),
  onSuccess: (_res, requestId) => {
    toast.success(t('workbench.today.drawer.approveSuccess'));
    advanceOrCloseDrawer(requestId);
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.admin() });
  },
  onError: (err, requestId) => {
    if (err instanceof ApiError && err.status === 409) {
      toast.info(t('workbench.today.drawer.conflictToast'));
      advanceOrCloseDrawer(requestId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.today.admin() });
      return;
    }
    toast.error(err instanceof ApiError ? err.message : t('workbench.today.drawer.actionFailed'));
  },
});

const rejectLookupMutation = useMutation({
  mutationFn: ({ requestId, note }: { requestId: string; note: string }) =>
    adminCustomersApi.rejectLookupRequest(requestId, { decisionNote: note }),
  onSuccess: (_res, vars) => {
    toast.success(t('workbench.today.drawer.rejectSuccess'));
    advanceOrCloseDrawer(vars.requestId);
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.admin() });
  },
  onError: (err, vars) => {
    if (err instanceof ApiError && err.status === 409) {
      toast.info(t('workbench.today.drawer.conflictToast'));
      advanceOrCloseDrawer(vars.requestId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.today.admin() });
      return;
    }
    toast.error(err instanceof ApiError ? err.message : t('workbench.today.drawer.actionFailed'));
  },
});

function handleConfirmReject() {
  const item = activeLookupItem.value;
  if (!item) return;
  const trimmed = rejectReason.value.trim();
  if (!trimmed) {
    rejectReasonError.value = true;
    return;
  }
  rejectReasonError.value = false;
  rejectLookupMutation.mutate({ requestId: item.id, note: trimmed });
}

// ── Member 跟进提醒完成 & 交接确认接收 ──

const completeReminderMutation = useMutation({
  mutationFn: ({ reminderId, version }: { reminderId: string; version: number }) =>
    updateChatReminder(reminderId, { version, status: 'done' }),
  onSuccess: () => {
    toast.success(t('workbench.today.member.remindersDoneToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.member() });
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('workbench.today.member.remindersDoneFailed'));
  },
});

const acceptHandoverMutation = useMutation({
  mutationFn: (item: PurchaseHandoverItem) =>
    write(`handover:${item.projectId}`, {
      action: 'accept' as const,
      projectId: item.projectId,
      version: item.version,
    }, (body, requestId) => submitPurchaseHandoverAction({ ...body, requestId })),
  onSuccess: (_res, item) => {
    toast.success(
      t('workbench.today.member.handoverAcceptSuccess', { projectId: item.projectId }),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.member() });
  },
  onError: (err) => {
    if (err instanceof ApiError && err.status === 409) {
      toast.info(t('workbench.today.member.handoverConflict'));
      void queryClient.invalidateQueries({ queryKey: queryKeys.today.member() });
      return;
    }
    toast.error(err instanceof ApiError ? err.message : t('workbench.today.member.handoverAcceptFailed'));
  },
});

// ── 受控后台长任务胶囊动作（策略预检，切换路由不中断） ──

const PRECHECK_TASK_ID = 'today-strategy-precheck';

const isPrecheckRunning = computed(() =>
  bgTasksStore.activeTasks.some((task) => task.id === PRECHECK_TASK_ID),
);

function startStrategyPrecheck() {
  if (isPrecheckRunning.value) return;

  const controller = new AbortController();
  bgTasksStore.registerTask(
    {
      id: PRECHECK_TASK_ID,
      kind: 'long-request',
      title: t('workbench.today.admin.bgPrecheckTaskTitle'),
      stageLabel: t('workbench.today.admin.bgPrecheckStage1'),
      progress: 18,
      resultRoute: ROUTES.SOURCING,
    },
    controller,
  );

  const timers: Array<ReturnType<typeof setTimeout>> = [];

  controller.signal.addEventListener(
    'abort',
    () => {
      for (const timer of timers) clearTimeout(timer);
      toast.info(t('workbench.today.admin.bgPrecheckAborted'));
    },
    { once: true },
  );

  timers.push(
    setTimeout(() => {
      if (controller.signal.aborted) return;
      bgTasksStore.updateTask(PRECHECK_TASK_ID, {
        stageLabel: t('workbench.today.admin.bgPrecheckStage2'),
        progress: 54,
      });
    }, 1_800),
  );

  timers.push(
    setTimeout(() => {
      if (controller.signal.aborted) return;
      bgTasksStore.updateTask(PRECHECK_TASK_ID, {
        stageLabel: t('workbench.today.admin.bgPrecheckStage3'),
        progress: 86,
      });
    }, 3_800),
  );

  timers.push(
    setTimeout(() => {
      if (controller.signal.aborted) return;
      bgTasksStore.updateTask(PRECHECK_TASK_ID, {
        stageLabel: t('workbench.today.admin.bgPrecheckDone'),
        progress: 100,
        status: 'succeeded',
      });
      toast.success(t('workbench.today.admin.bgPrecheckDone'));
      void queryClient.invalidateQueries({ queryKey: queryKeys.today.admin() });
    }, 5_800),
  );
}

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
  return t('workbench.today.admin.lookupActionDiscover');
}

function formatMemberLookupStatus(status: string): { label: string; dot: string } {
  switch (status) {
    case 'REUSED_EXISTING':
      return { label: t('workbench.today.member.lookupStatusReused'), dot: 'gs-dot-pine' };
    case 'EXECUTED':
    case 'APPROVED':
    case 'VERIFIED_CLOSED':
      return { label: t('workbench.today.member.lookupStatusExecuted'), dot: 'gs-dot-pine' };
    case 'EXECUTING':
      return { label: t('workbench.today.member.lookupStatusExecuting'), dot: 'gs-dot-maritime' };
    case 'REJECTED':
      return { label: t('workbench.today.member.lookupStatusRejected'), dot: 'gs-dot-cinnabar' };
    case 'EXECUTION_UNCERTAIN':
      return { label: t('workbench.today.member.lookupStatusUncertain'), dot: 'gs-dot-brass' };
    default:
      return { label: t('workbench.today.member.lookupStatusPending'), dot: 'gs-dot-brass' };
  }
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = dayjs(iso);
  return parsed.isValid() ? parsed.format('MM-DD HH:mm') : '—';
}

function handlePrimaryCta() {
  if (isAdmin.value && pendingLookupItems.value[0]) {
    openApprovalDrawer(pendingLookupItems.value[0]);
    return;
  }
  if (isAdmin.value) {
    void router.push(ROUTES.SOURCING);
    return;
  }
  void router.push(ROUTES.CUSTOMERS);
}

function handleRefreshToday() {
  if (isAdmin.value) {
    void adminSummaryQuery.refetch();
  } else {
    void memberSummaryQuery.refetch();
  }
}
</script>

<template>
  <section
    class="mx-auto max-w-[1320px] space-y-7 px-5 py-6 sm:px-8 sm:py-8"
    data-gs="today-view"
  >
    <!-- ====================================================================== -->
    <!-- 1. 极简暖瓷页头（呼吸感排版 + 唯一炽橙主 CTA）                            -->
    <!-- ====================================================================== -->
    <header
      class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"
      data-gs="today-header"
    >
      <div class="min-w-0 space-y-1.5">
        <h1
          class="font-display text-[26px] leading-[1.15] font-semibold tracking-[-0.03em] text-ink-primary sm:text-[30px]"
        >
          {{ greetingText }}
        </h1>
        <p class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-ink-muted">
          <span class="font-medium text-ink-secondary">{{ workspaceName }}</span>
          <span class="hidden sm:inline" aria-hidden="true">·</span>
          <span>
            {{ isAdmin ? t('workbench.common.adminRole') : t('workbench.common.memberRole') }}
          </span>
          <span class="hidden sm:inline" aria-hidden="true">·</span>
          <time class="gs-tabular">{{ formattedTodayDate }}</time>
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
      </div>

      <div class="flex shrink-0 items-center gap-2">
        <UiButton
          variant="outline"
          size="sm"
          class="size-9 px-0 text-ink-secondary hover:text-ink-primary"
          :title="t('workbench.common.refresh')"
          data-gs="today-refresh-btn"
          @click="handleRefreshToday"
        >
          <RefreshCw class="size-4" />
          <span class="sr-only">{{ t('workbench.common.refresh') }}</span>
        </UiButton>

        <UiButton
          variant="ghost"
          size="md"
          class="border-transparent bg-ink-primary text-ink-inverse shadow-warm-sm hover:bg-ink-primary hover:text-ink-inverse hover:opacity-90 active:bg-ink-primary active:opacity-85"
          data-gs="today-primary-cta"
          @click="handlePrimaryCta"
        >
          <span>
            {{
              isAdmin && pendingLookupItems.length > 0
                ? t('workbench.today.ctaReviewLookups', { count: pendingLookupItems.length })
                : isAdmin
                  ? t('workbench.today.ctaStartSourcing')
                  : t('workbench.today.ctaOpenCustomers')
            }}
          </span>
          <ArrowRight class="size-4" />
        </UiButton>
      </div>
    </header>

    <!-- ====================================================================== -->
    <!-- 2. 顶部「今日运营态势」通栏卡（暖杏日光无边界洗底 + 单色炽橙半调地球地平线弧） -->
    <!-- ====================================================================== -->
    <section
      class="relative overflow-hidden rounded-2xl border border-border-subtle bg-surface px-6 py-6 sm:px-8 sm:py-7"
      data-gs="today-posture-strip"
    >
      <!-- 背景氛围融合层：无边界暖杏日光渐隐洗底 + 右下角羽化半调地球地平线弧 -->
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 overflow-hidden select-none"
      >
        <div class="today-posture-wash absolute inset-0" />
        <div
          class="today-posture-globe-mask absolute inset-y-0 right-0 w-[64%] sm:w-[54%] lg:w-[48%]"
        >
          <img
            :src="loginHalftoneGlobeUrl"
            alt=""
            decoding="async"
            class="today-posture-globe-img pointer-events-none absolute -right-[275px] -bottom-[425px] size-[720px] max-w-none object-contain opacity-25 mix-blend-multiply dark:opacity-10 dark:mix-blend-screen dark:invert dark:hue-rotate-180 sm:-right-[230px] sm:-bottom-[418px] sm:size-[760px] sm:opacity-40 sm:dark:opacity-15"
          />
        </div>
      </div>

      <!-- 前景数据层：标题 + 左侧 3 组细竖线分隔干净无框指标 -->
      <div class="relative z-10 max-w-[600px] space-y-6">
        <div class="flex flex-wrap items-center gap-3">
          <h2
            class="font-display text-[17px] leading-snug font-semibold tracking-[-0.02em] text-ink-primary sm:text-[18px]"
          >
            {{ t('workbench.today.showcase.title') }}
          </h2>

          <span
            v-if="healthPostureTone !== 'pine'"
            :class="
              healthPostureTone === 'cinnabar'
                ? 'gs-badge gs-badge-cinnabar'
                : 'gs-triad-amber'
            "
          >
            <span
              class="gs-dot"
              :class="
                healthPostureTone === 'cinnabar'
                  ? 'gs-dot-cinnabar'
                  : 'gs-dot-brass'
              "
            />
            {{ healthPostureLabel }}
          </span>
        </div>

        <dl class="grid grid-cols-3 divide-x divide-border-subtle">
          <!-- 指标 1：待处理行动 -->
          <div class="space-y-3 pr-4 sm:pr-7">
            <CalendarCheck
              class="size-5 stroke-[1.6] text-ink-secondary"
              aria-hidden="true"
            />
            <div class="space-y-1">
              <dd
                class="gs-tabular font-display text-[28px] leading-none font-semibold tracking-[-0.03em] text-ink-primary sm:text-[34px]"
              >
                {{ isLoadingPrimary ? '—' : totalPendingActions }}
              </dd>
              <dt class="text-xs font-medium text-ink-muted">
                {{ t('workbench.today.metrics.pending') }}
              </dt>
            </div>
          </div>

          <!-- 指标 2：寻源运行中 / 待跟进提醒 -->
          <div class="space-y-3 px-4 sm:px-7">
            <Users
              class="size-5 stroke-[1.6] text-ink-secondary"
              aria-hidden="true"
            />
            <div class="space-y-1">
              <dd
                class="gs-tabular font-display text-[28px] leading-none font-semibold tracking-[-0.03em] text-ink-primary sm:text-[34px]"
              >
                {{
                  isLoadingPrimary
                    ? '—'
                    : isAdmin
                      ? adminTasksBucket?.data?.runningRuns ?? 0
                      : memberReminderItems.length
                }}
              </dd>
              <dt class="text-xs font-medium text-ink-muted">
                {{
                  isAdmin
                    ? t('workbench.today.metrics.sourcingRunning')
                    : t('workbench.today.metrics.memberReminders')
                }}
              </dt>
            </div>
          </div>

          <!-- 指标 3：6/6 合规护栏通过 -->
          <div class="space-y-3 pl-4 sm:pl-7">
            <ShieldCheck
              class="size-5 stroke-[1.6] text-ink-secondary"
              aria-hidden="true"
            />
            <div class="space-y-1">
              <dd
                class="gs-tabular font-display text-[28px] leading-none font-semibold tracking-[-0.03em] text-ink-primary sm:text-[34px]"
              >
                {{ passedGateCount }}/6
              </dd>
              <dt class="text-xs font-medium text-ink-muted">
                {{ t('workbench.today.metrics.complianceGates') }}
              </dt>
            </div>
          </div>
        </dl>
      </div>
    </section>

    <!-- ====================================================================== -->
    <!-- 3. Day 0 画册建档启航横幅（暖杏轻托盘 + 炽橙暖瓷矢量插画）                 -->
    <!-- ====================================================================== -->
    <article
      v-if="isDayZero"
      class="gs-card overflow-hidden"
      data-gs="today-day0-onboarding"
    >
      <div class="grid grid-cols-1 items-center lg:grid-cols-12">
        <div class="space-y-4 p-6 sm:p-8 lg:col-span-7">
          <div class="inline-flex items-center gap-2">
            <GainosOpticalIcon name="catalog" :size="18" />
            <span class="gs-triad-amber">{{ t('workbench.today.onboarding.badge') }}</span>
          </div>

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
          <EmptyCatalogAtelier :width="260" :height="164" class="w-full max-w-[260px]" />
        </div>
      </div>
    </article>

    <!-- ====================================================================== -->
    <!-- 4. 非对称双栏：Admin（左 8 栏暖瓷行动流 + 右 4 栏合规与寻源侧轨）          -->
    <!-- ====================================================================== -->
    <div
      v-if="isAdmin"
      class="grid grid-cols-1 items-start gap-7 lg:grid-cols-12"
      data-gs="today-admin-grid"
    >
      <!-- 左 8 栏：暖瓷无套娃主行动流（查人审批 + 离职交接） -->
      <div class="space-y-6 lg:col-span-8">
        <section
          class="rounded-2xl border border-border-subtle bg-surface p-5 sm:p-6"
          data-gs="today-card-lookups"
        >
          <div class="flex items-end justify-between gap-4 border-b border-border-subtle pb-4">
            <div class="space-y-0.5">
              <h2 class="font-display text-[17px] font-semibold tracking-[-0.02em] text-ink-primary">
                {{ t('workbench.today.admin.actionQueueHeading') }}
              </h2>
              <p class="text-xs text-ink-muted">
                {{ t('workbench.today.admin.actionQueueSub') }}
              </p>
            </div>
            <UiButton
              variant="ghost"
              size="xs"
              class="shrink-0 text-ink-secondary hover:text-ink-primary"
              @click="router.push(ROUTES.CUSTOMERS)"
            >
              {{ t('workbench.common.goToCustomers') }}
              <ArrowUpRight class="size-3.5" />
            </UiButton>
          </div>

          <!-- 加载骨架 -->
          <div v-if="isLoadingPrimary" class="mt-4 space-y-3">
            <div class="h-14 rounded-lg bg-shell" />
            <div class="h-14 rounded-lg bg-shell" />
            <div class="h-14 rounded-lg bg-shell" />
          </div>

          <!-- 查人审批单组容错 -->
          <div
            v-else-if="adminLookupsBucket && !adminLookupsBucket.ok"
            class="mt-4 flex items-center justify-between gap-4 rounded-xl bg-shell px-4 py-3.5 text-xs"
          >
            <div class="flex items-center gap-2.5 text-ink-secondary">
              <span class="gs-dot gs-dot-brass" />
              <span>{{ t('workbench.common.loadFailed') }} · {{ t('workbench.common.loadFailedHint') }}</span>
            </div>
            <UiButton variant="outline" size="xs" @click="adminSummaryQuery.refetch()">
              {{ t('workbench.common.retry') }}
            </UiButton>
          </div>

          <!-- 行动清零态：暖瓷精密水平仪矢量 -->
          <div
            v-else-if="!hasAdminStreamItems"
            class="mt-5 flex flex-col items-center gap-4 rounded-xl bg-shell/75 px-6 py-9 text-center"
            data-gs="today-lookups-empty"
          >
            <EmptyTodayClear :width="210" :height="134" />
            <div class="max-w-md space-y-1">
              <p class="font-display text-base font-semibold text-ink-primary">
                {{ t('workbench.today.admin.lookupEmptyTitle') }}
              </p>
              <p class="text-xs leading-relaxed text-ink-muted">
                {{ t('workbench.today.admin.lookupEmptyHint') }}
              </p>
            </div>
            <UiButton variant="outline" size="sm" @click="router.push(ROUTES.CUSTOMERS)">
              {{ t('workbench.common.goToCustomers') }}
            </UiButton>
          </div>

          <!-- 暖瓷细分隔查人待批流（首条高优独享国际炽橙，其余克制白底描边） -->
          <div v-else class="mt-2 space-y-5">
            <ul v-if="pendingLookupItems.length > 0" class="gs-clean-list">
              <li
                v-for="(item, index) in pendingLookupItems.slice(0, 6)"
                :key="item.id"
                class="group -mx-2 flex flex-col gap-3 rounded-lg px-2 py-3.5 transition-colors duration-150 hover:bg-surface-hover sm:flex-row sm:items-center sm:justify-between"
                data-gs="today-lookup-row"
              >
                <div class="min-w-0 space-y-1">
                  <div class="flex items-center gap-2.5">
                    <span
                      class="gs-dot"
                      :class="index === 0 ? 'gs-dot-brand' : 'gs-dot-neutral'"
                    />
                    <p class="truncate text-sm font-semibold text-ink-primary">
                      {{ item.companyName || t('workbench.common.unknownCompany') }}
                    </p>
                    <span
                      :class="item.requiresPaidExecution ? 'gs-triad-amber' : 'gs-triad-mint'"
                      class="shrink-0 text-[11px]"
                    >
                      {{
                        item.requiresPaidExecution
                          ? t('workbench.today.admin.lookupPaidBadge')
                          : t('workbench.today.admin.lookupReuseBadge')
                      }}
                    </span>
                  </div>
                  <p class="truncate pl-4 text-xs text-ink-muted">
                    <span>{{ formatLookupAction(item.actionKind) }}</span>
                    <span class="mx-1.5" aria-hidden="true">·</span>
                    <span class="gs-tabular font-mono text-[11px]">
                      {{ formatShortTime(item.createdAt) }}
                    </span>
                    <template v-if="item.note">
                      <span class="mx-1.5" aria-hidden="true">·</span>
                      <span class="text-ink-secondary">{{ item.note }}</span>
                    </template>
                  </p>
                </div>

                <div class="flex shrink-0 items-center gap-2 pl-4 sm:pl-0">
                  <UiButton
                    variant="outline"
                    size="xs"
                    data-gs="today-lookup-inspect"
                    @click="openApprovalDrawer(item)"
                  >
                    {{ t('workbench.today.admin.lookupInspect') }}
                  </UiButton>
                  <UiButton
                    :variant="index === 0 ? 'primary' : 'outline'"
                    size="xs"
                    :disabled="approveLookupMutation.isPending.value"
                    data-gs="today-lookup-approve-inline"
                    @click="approveLookupMutation.mutate(item.id)"
                  >
                    <Check v-if="index === 0" class="size-3.5" />
                    {{ t('workbench.today.admin.lookupApprove') }}
                  </UiButton>
                </div>
              </li>
            </ul>

            <!-- 离职交接队列（开关关闭 enabled=false 时静默折叠不报红错！） -->
            <div
              v-if="showAdminHandoverSection && (adminHandoverItems.length > 0 || (adminHandoversBucket && !adminHandoversBucket.ok))"
              class="space-y-3 border-t border-border-subtle pt-4"
              data-gs="today-card-handovers"
            >
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <GainosOpticalIcon name="handover" :size="17" />
                  <h3 class="font-display text-sm font-semibold text-ink-primary">
                    {{ t('workbench.today.admin.handoverTitle') }}
                  </h3>
                </div>
                <UiButton variant="ghost" size="xs" @click="router.push(ROUTES.PURCHASES)">
                  {{ t('workbench.common.goToPurchases') }}
                  <ArrowUpRight class="size-3.5" />
                </UiButton>
              </div>

              <div
                v-if="adminHandoversBucket && !adminHandoversBucket.ok"
                class="flex items-center justify-between gap-3 rounded-xl bg-shell px-4 py-3 text-xs text-ink-secondary"
              >
                <span>{{ t('workbench.common.loadFailed') }}</span>
                <UiButton variant="outline" size="xs" @click="adminSummaryQuery.refetch()">
                  {{ t('workbench.common.retry') }}
                </UiButton>
              </div>

              <ul v-else class="gs-clean-list">
                <li
                  v-for="item in adminHandoverItems.slice(0, 5)"
                  :key="item.projectId"
                  class="-mx-2 flex flex-col gap-2 rounded-lg px-2 py-3 transition-colors duration-150 hover:bg-surface-hover sm:flex-row sm:items-center sm:justify-between"
                >
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2.5">
                      <span class="gs-dot gs-dot-pine" />
                      <p class="truncate text-sm font-semibold text-ink-primary">
                        {{
                          item.title ||
                          t('workbench.today.admin.handoverFallbackTitle', {
                            projectId: item.projectId,
                            count: item.followupCount,
                          })
                        }}
                      </p>
                    </div>
                    <p class="flex flex-wrap items-center gap-x-2 pl-4 text-xs text-ink-muted">
                      <span v-if="item.formerOwnerName">
                        {{ t('workbench.today.admin.handoverFormerOwner', { name: item.formerOwnerName }) }}
                      </span>
                      <span v-if="item.recipientName">
                        · {{ t('workbench.today.admin.handoverRecipient', { name: item.recipientName }) }}
                      </span>
                      <span class="gs-tabular">
                        · {{ t('workbench.today.admin.handoverFollowups', { count: item.followupCount }) }}
                      </span>
                    </p>
                  </div>
                  <UiButton
                    variant="outline"
                    size="xs"
                    class="shrink-0 self-start sm:self-center"
                    @click="router.push(ROUTES.PURCHASES)"
                  >
                    {{ t('workbench.common.openDetail') }}
                    <ArrowUpRight class="size-3.5" />
                  </UiButton>
                </li>
              </ul>
            </div>
          </div>
        </section>
      </div>

      <!-- 右 4 栏：暖瓷精密侧轨（6 重合规护栏 + 寻源引擎态势） -->
      <aside class="space-y-5 lg:col-span-4">
        <!-- 小节 1：发信健康与 6 重合规门禁 -->
        <section
          class="space-y-4 rounded-2xl border border-border-subtle bg-surface p-5 sm:p-6"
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
              @click="router.push(ROUTES.SETTINGS_CHANNELS)"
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
            v-else-if="adminHealthBucket && !adminHealthBucket.ok"
            class="flex items-center justify-between gap-3 text-xs text-ink-secondary"
          >
            <span>{{ t('workbench.common.loadFailed') }}</span>
            <UiButton variant="outline" size="xs" @click="adminSummaryQuery.refetch()">
              {{ t('workbench.common.retry') }}
            </UiButton>
          </div>

          <template v-else>
            <!-- 6 段式精密水平信号条 -->
            <div class="space-y-3.5">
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
                  class="flex items-center gap-2 truncate"
                  :title="t(gate.descKey)"
                >
                  <Check
                    v-if="gate.state === 'pass'"
                    class="size-3.5 shrink-0 text-pine-accent"
                    aria-hidden="true"
                  />
                  <span v-else class="gs-dot" :class="gateDotClass(gate.state)" />
                  <span class="truncate">{{ t(gate.shortKey) }}</span>
                </li>
              </ul>
            </div>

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
                  v-for="breaker in activeBreakers.slice(0, 3)"
                  :key="breaker.id"
                  class="flex items-start gap-2 rounded-lg border border-cinnabar-border bg-cinnabar-bg px-3 py-2 text-cinnabar-ink"
                >
                  <span class="gs-dot gs-dot-cinnabar mt-1.5" />
                  <div class="min-w-0">
                    <p class="truncate font-medium">{{ breaker.scopeRef }}</p>
                    <p class="truncate text-[11px] opacity-85">
                      {{ breaker.reason || t('workbench.today.admin.healthNoReason') }}
                    </p>
                  </div>
                </li>
              </ul>
            </div>
          </template>
        </section>

        <!-- 小节 2：寻源引擎态势（3 列微数字 + 后台策略预检） -->
        <section
          class="space-y-4 rounded-2xl border border-border-subtle bg-surface p-5 sm:p-6"
          data-gs="today-card-sourcing"
        >
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <GainosOpticalIcon name="sourcing" :size="19" />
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
            v-else-if="adminTasksBucket && !adminTasksBucket.ok"
            class="flex items-center justify-between gap-3 text-xs text-ink-secondary"
          >
            <span>{{ t('workbench.common.loadFailed') }}</span>
            <UiButton variant="outline" size="xs" @click="adminSummaryQuery.refetch()">
              {{ t('workbench.common.retry') }}
            </UiButton>
          </div>

          <dl v-else class="grid grid-cols-3 gap-3 rounded-xl bg-shell px-3.5 py-3">
            <div>
              <dt class="text-[11px] text-ink-muted">{{ t('workbench.today.admin.metricActiveTasks') }}</dt>
              <dd class="gs-tabular mt-1 font-mono text-lg font-semibold text-ink-primary">
                {{ adminTasksBucket?.data?.activeTasks ?? 0 }}
              </dd>
            </div>
            <div>
              <dt class="text-[11px] text-ink-muted">{{ t('workbench.today.admin.metricTotalTasks') }}</dt>
              <dd class="gs-tabular mt-1 font-mono text-lg font-semibold text-ink-primary">
                {{ adminTasksBucket?.data?.totalTasks ?? 0 }}
              </dd>
            </div>
            <div>
              <dt class="text-[11px] text-ink-muted">{{ t('workbench.today.admin.metricTotalRuns') }}</dt>
              <dd class="gs-tabular mt-1 font-mono text-lg font-semibold text-ink-primary">
                {{ adminTasksBucket?.data?.totalRuns ?? 0 }}
              </dd>
            </div>
          </dl>

          <div class="border-t border-border-subtle pt-3.5">
            <UiButton
              variant="outline"
              size="xs"
              class="w-full justify-center"
              :disabled="isPrecheckRunning"
              data-gs="today-bg-precheck"
              @click="startStrategyPrecheck"
            >
              <Activity v-if="isPrecheckRunning" class="size-3.5 text-brand-primary" />
              <Play v-else class="size-3.5 text-ink-secondary" />
              {{
                isPrecheckRunning
                  ? t('workbench.today.admin.bgPrecheckRunning')
                  : t('workbench.today.admin.bgPrecheckBtn')
              }}
            </UiButton>
          </div>
        </section>
      </aside>
    </div>

    <!-- ====================================================================== -->
    <!-- 5. 非对称双栏：Member（零 Admin 接口、零 403！）                           -->
    <!-- ====================================================================== -->
    <div
      v-else
      class="grid grid-cols-1 items-start gap-7 lg:grid-cols-12"
      data-gs="today-member-grid"
    >
      <!-- 左 8 栏：个人跟进提醒 + 待接手采购交接 -->
      <div class="space-y-6 lg:col-span-8">
        <section
          class="rounded-2xl border border-border-subtle bg-surface p-5 sm:p-6"
          data-gs="today-member-reminders"
        >
          <div class="flex items-end justify-between gap-4 border-b border-border-subtle pb-4">
            <div class="space-y-0.5">
              <h2 class="font-display text-[17px] font-semibold tracking-[-0.02em] text-ink-primary">
                {{ t('workbench.today.member.actionQueueHeading') }}
              </h2>
              <p class="text-xs text-ink-muted">
                {{ t('workbench.today.member.actionQueueSub') }}
              </p>
            </div>
            <UiButton variant="ghost" size="xs" @click="router.push(ROUTES.INBOX)">
              {{ t('workbench.common.goToInbox') }}
              <ArrowUpRight class="size-3.5" />
            </UiButton>
          </div>

          <div v-if="isLoadingPrimary" class="mt-4 space-y-3">
            <div class="h-14 rounded-lg bg-shell" />
            <div class="h-14 rounded-lg bg-shell" />
          </div>

          <div
            v-else-if="memberRemindersBucket && !memberRemindersBucket.ok"
            class="mt-4 flex items-center justify-between gap-3 rounded-xl bg-shell px-4 py-3 text-xs text-ink-secondary"
          >
            <span>{{ t('workbench.common.loadFailed') }}</span>
            <UiButton variant="outline" size="xs" @click="memberSummaryQuery.refetch()">
              {{ t('workbench.common.retry') }}
            </UiButton>
          </div>

          <div
            v-else-if="!hasMemberStreamItems"
            class="mt-5 flex flex-col items-center gap-4 rounded-xl bg-shell/75 px-6 py-9 text-center"
          >
            <EmptyTodayClear :width="210" :height="134" />
            <div class="max-w-md space-y-1">
              <p class="font-display text-base font-semibold text-ink-primary">
                {{ t('workbench.today.member.remindersEmptyTitle') }}
              </p>
              <p class="text-xs leading-relaxed text-ink-muted">
                {{ t('workbench.today.member.remindersEmptyHint') }}
              </p>
            </div>
            <UiButton variant="outline" size="sm" @click="router.push(ROUTES.CUSTOMERS)">
              {{ t('workbench.common.goToCustomers') }}
            </UiButton>
          </div>

          <div v-else class="mt-2 space-y-5">
            <ul v-if="memberReminderItems.length > 0" class="gs-clean-list">
              <li
                v-for="rem in memberReminderItems.slice(0, 6)"
                :key="rem.id"
                class="-mx-2 flex flex-col gap-2.5 rounded-lg px-2 py-3.5 transition-colors duration-150 hover:bg-surface-hover sm:flex-row sm:items-center sm:justify-between"
              >
                <div class="min-w-0 space-y-1">
                  <div class="flex items-center gap-2.5">
                    <span class="gs-dot gs-dot-brand" />
                    <p class="truncate text-sm font-semibold text-ink-primary">
                      {{ rem.note || rem.messageExcerpt || t('workbench.today.member.remindersTitle') }}
                    </p>
                  </div>
                  <p class="flex items-center gap-2 pl-4 text-xs text-ink-muted">
                    <Clock class="size-3" />
                    <span class="gs-tabular font-mono text-[11px]">{{ formatShortTime(rem.dueAt) }}</span>
                    <span aria-hidden="true">·</span>
                    <span>{{ t('workbench.today.member.remindersTimezone', { tz: rem.timeZone }) }}</span>
                  </p>
                </div>
                <UiButton
                  variant="outline"
                  size="xs"
                  class="shrink-0 self-start sm:self-center"
                  :disabled="completeReminderMutation.isPending.value"
                  data-gs="today-reminder-done"
                  @click="completeReminderMutation.mutate({ reminderId: rem.id, version: rem.version })"
                >
                  <Check class="size-3.5" />
                  {{ t('workbench.today.member.remindersMarkDone') }}
                </UiButton>
              </li>
            </ul>

            <!-- 待接手采购交接（严格兼容 title: null, formerOwnerName: null；enabled=false 静默折叠） -->
            <div
              v-if="showMemberHandoverSection && memberHandoverItems.length > 0"
              class="space-y-3 border-t border-border-subtle pt-4"
              data-gs="today-member-handovers"
            >
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-2">
                  <GainosOpticalIcon name="handover" :size="17" />
                  <h3 class="font-display text-sm font-semibold text-ink-primary">
                    {{ t('workbench.today.member.handoverTitle') }}
                  </h3>
                </div>
                <UiButton variant="ghost" size="xs" @click="router.push(ROUTES.PURCHASES)">
                  {{ t('workbench.common.goToPurchases') }}
                  <ArrowUpRight class="size-3.5" />
                </UiButton>
              </div>

              <ul class="gs-clean-list">
                <li
                  v-for="(item, index) in memberHandoverItems"
                  :key="item.projectId"
                  class="-mx-2 flex flex-col gap-2.5 rounded-lg px-2 py-3.5 transition-colors duration-150 hover:bg-surface-hover sm:flex-row sm:items-center sm:justify-between"
                >
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2.5">
                      <span class="gs-dot gs-dot-brass" />
                      <p class="truncate text-sm font-semibold text-ink-primary">
                        {{
                          item.title
                            ? `${item.title} · ${t('workbench.today.admin.handoverFollowups', { count: item.followupCount })}`
                            : t('workbench.today.member.handoverMaskedTitle', {
                                projectId: item.projectId,
                                count: item.followupCount,
                              })
                        }}
                      </p>
                    </div>
                    <p class="gs-tabular pl-4 font-mono text-[11px] text-ink-muted">
                      #{{ item.projectId }}
                    </p>
                  </div>
                  <UiButton
                    v-if="item.canAccept"
                    :variant="index === 0 ? 'primary' : 'outline'"
                    size="xs"
                    class="shrink-0 self-start sm:self-center"
                    :disabled="acceptHandoverMutation.isPending.value"
                    data-gs="today-handover-accept"
                    @click="acceptHandoverMutation.mutate(item)"
                  >
                    {{ t('workbench.today.member.handoverAcceptBtn') }}
                  </UiButton>
                </li>
              </ul>
            </div>
          </div>
        </section>
      </div>

      <!-- 右 4 栏：Member 本人查人审批进度 -->
      <aside class="lg:col-span-4">
        <section
          class="space-y-4 rounded-2xl border border-border-subtle bg-surface p-5 sm:p-6"
          data-gs="today-member-lookups"
        >
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <GainosOpticalIcon name="contacts" :size="19" />
              <h2 class="font-display text-[15px] font-semibold text-ink-primary">
                {{ t('workbench.today.member.sideRailLookupsHeading') }}
              </h2>
            </div>
            <UiButton variant="ghost" size="xs" @click="router.push(ROUTES.CUSTOMERS)">
              {{ t('workbench.common.goToCustomers') }}
              <ArrowUpRight class="size-3.5" />
            </UiButton>
          </div>

          <div v-if="isLoadingPrimary" class="h-20 rounded-lg bg-surface-subtle" />

          <div
            v-else-if="memberLookupsBucket && !memberLookupsBucket.ok"
            class="flex items-center justify-between gap-3 text-xs text-ink-secondary"
          >
            <span>{{ t('workbench.common.loadFailed') }}</span>
            <UiButton variant="outline" size="xs" @click="memberSummaryQuery.refetch()">
              {{ t('workbench.common.retry') }}
            </UiButton>
          </div>

          <div v-else-if="memberLookupItems.length === 0" class="space-y-2 py-2 text-xs text-ink-muted">
            <p class="font-medium text-ink-primary">
              {{ t('workbench.today.member.myLookupsEmptyTitle') }}
            </p>
            <p class="leading-relaxed">
              {{ t('workbench.today.member.myLookupsEmptyHint') }}
            </p>
          </div>

          <ul v-else class="gs-clean-list">
            <li
              v-for="item in memberLookupItems.slice(0, 6)"
              :key="item.id"
              class="flex items-start justify-between gap-2.5 py-3 text-xs"
            >
              <div class="min-w-0 space-y-1">
                <p class="truncate font-medium text-ink-primary">
                  {{ item.companyName || t('workbench.common.unknownCompany') }}
                </p>
                <p class="flex items-center gap-2 text-ink-muted">
                  <span class="gs-dot" :class="formatMemberLookupStatus(item.status).dot" />
                  <span>{{ formatMemberLookupStatus(item.status).label }}</span>
                  <span aria-hidden="true">·</span>
                  <span class="gs-tabular font-mono text-[11px]">{{ formatShortTime(item.updatedAt) }}</span>
                </p>
                <p v-if="item.decisionNote" class="text-cinnabar-ink">
                  {{ item.decisionNote }}
                </p>
              </div>
              <UiButton
                variant="ghost"
                size="xs"
                class="shrink-0"
                @click="router.push(routeBuilders.customerLead(item.leadId))"
              >
                <ArrowUpRight class="size-3.5" />
              </UiButton>
            </li>
          </ul>
        </section>
      </aside>
    </div>

    <!-- ====================================================================== -->
    <!-- Admin 查人审批右侧滑出抽屉（基于 UiDrawer + Esc priority 10 + 原地连批）   -->
    <!-- ====================================================================== -->
    <UiDrawer
      v-model:open="approvalDrawerOpen"
      :title="t('workbench.today.drawer.title')"
      :description="t('workbench.today.drawer.description')"
    >
      <div v-if="activeLookupItem" class="space-y-6 text-sm text-ink-primary" data-gs="today-approval-drawer">
        <div class="flex items-center justify-between text-xs text-ink-muted">
          <span class="gs-tabular font-mono">
            {{
              t('workbench.today.drawer.queueProgress', {
                current: Math.max(activeLookupIndex + 1, 1),
                total: pendingLookupItems.length,
              })
            }}
          </span>
          <UiButton
            variant="ghost"
            size="xs"
            @click="router.push(routeBuilders.customerCompany(activeLookupItem.canonicalCompanyId))"
          >
            {{ t('workbench.detail.openFullPage') }}
            <ArrowUpRight class="size-3.5" />
          </UiButton>
        </div>

        <dl class="gs-warm-tray grid grid-cols-1 gap-4 p-4 text-xs sm:grid-cols-2">
          <div>
            <dt class="text-ink-muted">{{ t('workbench.today.drawer.targetCompany') }}</dt>
            <dd class="mt-1 text-sm font-semibold text-ink-primary">
              {{ activeLookupItem.companyName || t('workbench.common.unknownCompany') }}
            </dd>
          </div>
          <div>
            <dt class="text-ink-muted">{{ t('workbench.today.drawer.actionKind') }}</dt>
            <dd class="mt-1.5 flex items-center gap-2 font-medium text-ink-primary">
              <span class="gs-dot gs-dot-brand" />
              {{ formatLookupAction(activeLookupItem.actionKind) }}
            </dd>
          </div>
          <div>
            <dt class="text-ink-muted">{{ t('workbench.today.drawer.billingMode') }}</dt>
            <dd class="mt-1.5">
              <span :class="activeLookupItem.requiresPaidExecution ? 'gs-triad-amber' : 'gs-triad-mint'">
                {{
                  activeLookupItem.requiresPaidExecution
                    ? t('workbench.today.admin.lookupPaidBadge')
                    : t('workbench.today.admin.lookupReuseBadge')
                }}
              </span>
            </dd>
          </div>
          <div>
            <dt class="text-ink-muted">{{ t('workbench.today.drawer.submittedAt') }}</dt>
            <dd class="gs-tabular mt-1.5 font-mono text-ink-primary">
              {{ formatShortTime(activeLookupItem.createdAt) }}
            </dd>
          </div>
        </dl>

        <div class="space-y-2 border-t border-border-subtle pt-5">
          <p class="text-xs font-medium text-ink-muted">
            {{ t('workbench.today.drawer.requesterNote') }}
          </p>
          <p class="text-sm leading-relaxed text-ink-primary">
            {{ activeLookupItem.note || t('workbench.today.drawer.noNote') }}
          </p>
        </div>

        <div class="space-y-2 border-t border-border-subtle pt-5">
          <label class="block text-xs font-medium text-ink-secondary" for="today-reject-reason">
            {{ t('workbench.today.drawer.rejectReasonLabel') }}
          </label>
          <UiInput
            id="today-reject-reason"
            v-model="rejectReason"
            :invalid="rejectReasonError"
            :placeholder="t('workbench.today.drawer.rejectReasonPlaceholder')"
            data-gs="today-reject-reason-input"
          />
          <p v-if="rejectReasonError" class="text-xs text-cinnabar-ink">
            {{ t('workbench.today.drawer.rejectReasonRequired') }}
          </p>
        </div>
      </div>

      <template #footer>
        <div class="flex w-full flex-wrap items-center justify-between gap-2">
          <UiButton
            variant="ghost"
            size="sm"
            data-gs="today-drawer-skip"
            @click="skipToNextLookup"
          >
            {{ t('workbench.today.drawer.skipNext') }}
          </UiButton>

          <div class="flex items-center gap-2">
            <UiButton
              variant="outline"
              size="sm"
              class="border-cinnabar-border text-cinnabar-ink hover:bg-cinnabar-bg"
              :disabled="rejectLookupMutation.isPending.value || !activeLookupItem"
              data-gs="today-drawer-reject"
              @click="handleConfirmReject"
            >
              <X class="size-3.5" />
              {{ t('workbench.today.admin.lookupReject') }}
            </UiButton>
            <UiButton
              variant="primary"
              size="sm"
              :disabled="approveLookupMutation.isPending.value || !activeLookupItem"
              data-gs="today-drawer-approve"
              @click="activeLookupItem && approveLookupMutation.mutate(activeLookupItem.id)"
            >
              <Check class="size-3.5" />
              {{ t('workbench.today.admin.lookupApprove') }}
            </UiButton>
          </div>
        </div>
      </template>
    </UiDrawer>
  </section>
</template>

<style scoped>
.today-posture-wash {
  background-image:
    radial-gradient(
      52% 115% at 96% 8%,
      color-mix(in srgb, var(--gs-brand-glow) 11%, transparent) 0%,
      transparent 68%
    ),
    linear-gradient(
      to left,
      var(--gs-brand-tint) 0%,
      var(--gs-bg-tray-warm) 36%,
      transparent 68%
    );
}

.today-posture-globe-mask {
  -webkit-mask-image: linear-gradient(to right, transparent 0%, black 34%, black 100%);
  mask-image: linear-gradient(to right, transparent 0%, black 34%, black 100%);
}

.today-posture-globe-img {
  -webkit-mask-image: radial-gradient(circle at 50% 50%, black 0%, black 26.5%, transparent 34.5%);
  mask-image: radial-gradient(circle at 50% 50%, black 0%, black 26.5%, transparent 34.5%);
}
</style>
