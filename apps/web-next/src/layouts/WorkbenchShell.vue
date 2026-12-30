<script setup lang="ts">
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Globe,
  Loader2,
  LogOut,
  Menu,
  Moon,
  RefreshCw,
  Search,
  Sun,
  Trash2,
  UserCog,
  X,
} from '@lucide/vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
} from 'reka-ui';
import { createReusableTemplate, useIntervalFn, useMediaQuery } from '@vueuse/core';
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { logout } from '@/api/domains/auth';
import {
  deleteNotification,
  fetchNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type NotificationItem,
} from '@/api/domains/workspace';
import { queryKeys } from '@/api/query-keys';
import { EntityAvatar } from '@/assets/brand';
import { GainBrandMark, GainIcon, type GainIconName } from '@/components/visual';
import { toast, UiButton, UiTooltip } from '@/components/ui';
import { formatShortcutLabel, SHORTCUT_KEYS, useShortcuts } from '@/composables/useShortcuts';
import { loadLocaleMessages } from '@/i18n';
import { pendingPage, snapshotToRouteSession } from '@/router';
import {
  getMobileBottomNavItems,
  getNavSections,
  isNavItemActive,
  routeBuilders,
  sanitizeNextPath,
  ROUTES,
  type NavItem,
} from '@/router/navigation';
import { useBgTasksStore, type BgTaskItem } from '@/stores/bgTasks';
import { useRealtimeStore } from '@/stores/realtime';
import { useSessionStore } from '@/stores/session';
import { useUiPrefsStore } from '@/stores/uiPrefs';

const { t, locale } = useI18n();

const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();

const sessionStore = useSessionStore();
const uiPrefs = useUiPrefsStore();
const bgTasksStore = useBgTasksStore();
const realtimeStore = useRealtimeStore();

const [DefineActivity, WorkbenchActivity] = createReusableTemplate();
const [DefineBell, NotificationBell] = createReusableTemplate();
const [DefineToggle, SidebarToggle] = createReusableTemplate();

const isDark = computed(() => uiPrefs.theme === 'dark');
const sidebarCollapsed = computed(() => uiPrefs.sidebarCollapsed);

// The guard, rail and command palette share the same workspace and feature snapshot.
const routeSession = computed(() => snapshotToRouteSession(sessionStore.snapshot));
const toggleLabel = computed(() => t(sidebarCollapsed.value ? 'shell.sidebar.expand' : 'shell.sidebar.collapse'));
const sidebar = ref<HTMLElement>();
const mobileMore = ref<HTMLButtonElement>();
const bell = ref<HTMLButtonElement>();
const accountTrigger = ref<HTMLButtonElement>();
function toggleFromButton() {
  uiPrefs.toggleSidebar();
  void nextTick(() => sidebar.value?.querySelector<HTMLButtonElement>('[data-gs="sidebar-toggle-collapse"]')?.focus());
}

const workspaceTitle = computed(() =>
  sessionStore.workspaceName?.trim() || t('shell.sidebar.workspaceFallback'),
);
const calendarDate = ref(new Date());
useIntervalFn(() => {
  const next = new Date();
  if (next.toDateString() !== calendarDate.value.toDateString()) calendarDate.value = next;
}, 60_000);
const dateLabel = computed(() => new Intl.DateTimeFormat(locale.value, {
  weekday: 'short', month: 'short', day: 'numeric',
}).format(calendarDate.value));

const navSections = computed(() => getNavSections(routeSession.value));
const mobileBottomItems = computed(() => getMobileBottomNavItems(routeSession.value));
const moreItems = computed(() =>
  navSections.value.flatMap((section) =>
    section.items.filter((item) => !mobileBottomItems.value.some((tab) => tab.id === item.id)),
  ),
);
const moreActive = computed(
  () => moreItems.value.some(isItemActive) || route.path.startsWith(ROUTES.ACCOUNT),
);

const opticalIconMap: Record<string, GainIconName> = {
  today: 'today',
  sourcing: 'sourcing',
  customers: 'customers',
  inbox: 'inbox',
  purchases: 'purchases',
  catalog: 'catalog',
  social: 'social',
  analytics: 'analytics',
  settings: 'settings',
  'restricted-projects': 'purchases',
  'restricted-employees': 'customers',
};

function resolveOpticalIcon(itemId: string): GainIconName {
  return opticalIconMap[itemId] ?? 'today';
}

// 当前面包屑标题
const currentBreadcrumb = computed(() => {
  for (const section of navSections.value) {
    for (const item of section.items) {
      if (isNavItemActive(item, route.path)) {
        return {
          group: workspaceTitle.value,
          title: t(item.labelKey),
        };
      }
    }
  }
  if (route.path.startsWith(ROUTES.ACCOUNT)) {
    return {
      group: workspaceTitle.value,
      title: t('nav.items.account'),
    };
  }
  return {
    group: t('common.brand'),
    title: t('nav.items.today'),
  };
});

// ── 弹层与快捷键状态 ──
const commandPaletteOpen = ref(false);
// Load on intent, then let the dialog own its exit animation and focus cleanup.
const paletteRequested = ref(false);
const CommandPalette = defineAsyncComponent({
  loader: () => import('./CommandPalette.vue'),
  onError(_error, _retry, fail) {
    // A failed preload must not leave an empty component mounted permanently.
    // Retry only on the next intent, and don't toast for passive preloading.
    if (commandPaletteOpen.value) toast.error(t('workbench.common.loadFailed'));
    commandPaletteOpen.value = false;
    paletteRequested.value = false;
    fail();
  },
});
function toggleCommandPalette() {
  paletteRequested.value = true;
  commandPaletteOpen.value = !commandPaletteOpen.value;
}
const mobileDrawerOpen = ref(false);
const desktop = useMediaQuery('(min-width: 48rem)');
watch(desktop, (wide) => {
  if (wide) mobileDrawerOpen.value = false;
});

const notificationsOpen = ref(false);
const taskPopoverOpen = ref(false);
const logoutConfirmOpen = ref(false);
const loggingOut = ref(false);

const shortcutKLabel = computed(() => formatShortcutLabel(SHORTCUT_KEYS.COMMAND_PALETTE));

useShortcuts([
  {
    combo: SHORTCUT_KEYS.COMMAND_PALETTE,
    allowInInput: true,
    handler: toggleCommandPalette,
  },
  {
    combo: SHORTCUT_KEYS.TOGGLE_SIDEBAR,
    allowInInput: false,
    handler: () => {
      uiPrefs.toggleSidebar();
    },
  },
  {
    combo: SHORTCUT_KEYS.CLOSE_OVERLAY,
    priority: 10,
    enabled: notificationsOpen,
    handler: () => {
      notificationsOpen.value = false;
    },
  },
]);

// ── 后台长任务耗时计时器 ──
const nowTs = ref(Date.now());
watch(
  () => bgTasksStore.activeTasks.length > 0,
  (running, _, onCleanup) => {
    if (!running) return;
    nowTs.value = Date.now();
    const timer = setInterval(() => { nowTs.value = Date.now(); }, 1000);
    onCleanup(() => clearInterval(timer));
  },
  { immediate: true },
);

const primaryBgTask = computed<BgTaskItem | null>(() => {
  return bgTasksStore.activeTasks[0] ?? bgTasksStore.tasks[0] ?? null;
});

function formatElapsed(startedAt: number): string {
  const sec = Math.max(0, Math.floor((nowTs.value - startedAt) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function goTaskResult(task: BgTaskItem) {
  if (!task.resultRoute) return;
  taskPopoverOpen.value = false;
  void router.push(task.resultRoute);
}

// ── 实时 SSE 连接健康微点 ──
const realtimeIndicator = computed(() => {
  switch (realtimeStore.health) {
    case 'connected':
      return { dotClass: 'gs-dot gs-dot-pine', label: t('shell.realtime.connected') };
    case 'reconnecting':
      return { dotClass: 'gs-dot gs-dot-brass gs-dot-pulse', label: t('shell.realtime.reconnecting') };
    case 'degraded':
      return { dotClass: 'gs-dot gs-dot-brass', label: t('shell.realtime.degraded') };
    case 'maintenance':
      return { dotClass: 'gs-dot gs-dot-cinnabar', label: t('shell.realtime.maintenance') };
    default:
      return { dotClass: 'gs-dot gs-dot-neutral', label: t('shell.realtime.idle') };
  }
});

// ── 站内通知（TanStack Vue Query，严禁存进 Pinia） ──
const notificationsQuery = useQuery({
  queryKey: queryKeys.notifications.list(),
  queryFn: ({ signal }) => fetchNotifications(signal),
  enabled: computed(() => sessionStore.isAuthenticated && !sessionStore.isIdentityOnly),
  staleTime: 30_000,
});

const unreadCount = computed(() => notificationsQuery.data.value?.unreadCount ?? 0);
const notificationLabel = computed(() => t('shell.topbar.notificationsAria') +
  (unreadCount.value ? ' · ' + t('shell.topbar.unreadCount', { count: unreadCount.value }) : ''));
const notificationItems = computed<NotificationItem[]>(() => notificationsQuery.data.value?.items ?? []);
// The shared read-all endpoint can also clear review reminders outside the first
// 50 displayed rows. Only administrators can process those records.
function adminReviewOnly(item: NotificationItem) {
  return item.type === 'outreach.recipient_review.pending' && !sessionStore.isAdmin;
}

const markReadMutation = useMutation({
  mutationFn: markNotificationRead,
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
  },
});

const markAllReadMutation = useMutation({
  mutationFn: markAllNotificationsRead,
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
  },
});

const deleteNotifMutation = useMutation({
  mutationFn: deleteNotification,
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
  },
});

function openNotificationsDrawer() {
  notificationsOpen.value = true;
  void notificationsQuery.refetch({ cancelRefetch: false });
}

watch(() => route.query.panel, (panel) => {
  if (route.path !== ROUTES.TODAY || panel !== 'notifications') return;
  notificationsOpen.value = true;
  void router.replace({ path: route.path, query: { ...route.query, panel: undefined } });
}, { immediate: true });

function notificationTarget(item: NotificationItem) {
  const id = item.refId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.refId) ? item.refId : null;
  if (item.type === 'ContactLookupApprovalRequested' && sessionStore.isAdmin) {
    return { path: ROUTES.TODAY, query: { queue: 'approvals', lookupLead: id ?? undefined } };
  }
  if (id && (item.type === 'LeadQualified' || item.type === 'ContactLookupRequestDecided')) {
    return routeBuilders.customerLead(id);
  }
  if (item.type === 'SanctionsHoldDetected') {
    return { path: ROUTES.SOURCING_LEADS, query: { queue: 'sanctions_hold', icpId: id ?? undefined } };
  }
  if (item.type === 'outreach.recipient_review.pending') {
    return sessionStore.isAdmin && id
      ? { path: ROUTES.INBOX, query: { tab: 'email', pane: 'reviews', reviewId: id } }
      : null;
  }
  if (item.type === 'WorkspaceJoinRequestSubmitted' || item.type === 'WorkspaceJoinQueueFull') {
    return sessionStore.isAdmin ? ROUTES.SETTINGS_TEAM : null;
  }
  if (item.type.startsWith('Claim')) return { path: ROUTES.CATALOG, query: { tab: 'claims' } };
  if (item.type.startsWith('OnboardingSuggestion')) return { path: ROUTES.CATALOG, query: { tab: 'profile' } };
  return sanitizeNextPath(item.link);
}

async function handleNotificationClick(item: NotificationItem) {
  const target = notificationTarget(item);
  if (!target && item.type === 'outreach.recipient_review.pending') {
    toast.info(sessionStore.isAdmin ? t('actions.reviewMissing') : t('actions.reviewByAdmin'));
    return;
  }
  if (target) {
    const failure = await router.push(target);
    if (failure && router.resolve(target).fullPath !== route.fullPath) return;
    notificationsOpen.value = false;
  }
  if (!item.readAt) markReadMutation.mutate(item.id, {
    onError: () => toast.error(t('workbench.common.loadFailed')),
  });
}

// ── 偏好切换与安全登出 ──
async function toggleLocale() {
  const next = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  await loadLocaleMessages(next);
  uiPrefs.setLocale(next);
}

function toggleTheme() {
  uiPrefs.setTheme(isDark.value ? 'light' : 'dark');
}

function requestLogout() {
  if (bgTasksStore.hasActiveUpload) {
    logoutConfirmOpen.value = true;
    return;
  }
  void performLogout();
}

async function performLogout() {
  if (loggingOut.value) return;
  loggingOut.value = true;
  logoutConfirmOpen.value = false;
  const generation = sessionStore.sessionGeneration;
  try {
    await logout(sessionStore.snapshot?.userId, () => generation === sessionStore.sessionGeneration);
  } catch {
    // 登出接口报错仍须清空本地会话并跳登录
  } finally {
    loggingOut.value = false;
    if (generation === sessionStore.sessionGeneration) {
      sessionStore.clearSession();
      await router.replace(`${ROUTES.LOGIN}?reason=logged_out`);
    }
  }
}

function logoutFromMobile() {
  mobileDrawerOpen.value = false;
  requestLogout();
}

const userEmail = computed(() => sessionStore.snapshot?.email ?? '');
const userDisplay = computed(() => sessionStore.snapshot?.displayName || userEmail.value || 'GainOS');
const userRoleLabel = computed(() =>
  sessionStore.isAdmin
    ? t('shell.sidebar.roleAdmin')
    : sessionStore.snapshot?.position?.trim() || t('shell.sidebar.roleMember'),
);

function isItemActive(item: NavItem): boolean {
  return isNavItemActive(item, route.path);
}
</script>

<template>
  <DefineToggle>
    <UiTooltip side="right" :text="toggleLabel + ' · ' + SHORTCUT_KEYS.TOGGLE_SIDEBAR">
      <button
        type="button"
        class="gs-motion-press inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
        :aria-label="toggleLabel" :aria-expanded="!sidebarCollapsed"
        data-gs="sidebar-toggle-collapse" @click="toggleFromButton"
      >
        <GainIcon :name="sidebarCollapsed ? 'chevronRight' : 'chevronLeft'" :size="17" />
      </button>
    </UiTooltip>
  </DefineToggle>
  <DefineBell>
    <UiTooltip :text="notificationLabel" side="right" :disabled="!desktop">
      <button
        ref="bell" type="button"
        class="gs-motion-press relative inline-flex h-11 items-center gap-2.5 rounded-sm text-ink-secondary hover:bg-surface-hover hover:text-ink-primary md:h-10"
        :class="desktop && !sidebarCollapsed ? 'w-full px-2.5' : 'w-11 justify-center md:w-10'"
        :aria-label="notificationLabel" aria-haspopup="dialog"
        data-gs="topbar-notifications-trigger" @click="openNotificationsDrawer"
      >
        <GainIcon name="bell" />
        <span v-if="desktop && !sidebarCollapsed" class="truncate text-[13px] font-medium">{{ t('shell.notifications.drawerTitle') }}</span>
        <span
          v-if="unreadCount > 0" aria-hidden="true" data-gs="topbar-notifications-badge"
          :class="desktop && !sidebarCollapsed ? 'ml-auto' : 'absolute top-0 right-0'"
          class="flex h-4 min-w-4 items-center justify-center rounded-full bg-cta px-1 text-[10px] font-semibold text-cta-ink ring-1 ring-surface"
        >{{ unreadCount > 99 ? '99+' : unreadCount }}</span>
      </button>
    </UiTooltip>
  </DefineBell>
  <DefineActivity>
    <!-- Background activity retains its own progress and exit controls. -->
    <PopoverRoot v-if="bgTasksStore.tasks.length > 0" v-model:open="taskPopoverOpen">
      <PopoverTrigger as-child>
        <button
          type="button"
          class="inline-flex h-11 min-w-0 max-w-full items-center justify-center gap-2 rounded-full px-2 text-xs font-medium text-ink-primary transition-colors hover:bg-surface-hover md:h-8"
          :class="desktop && !sidebarCollapsed ? 'border border-border-subtle bg-surface' : 'w-11 md:w-10'"
          :aria-label="t('shell.bgTasks.panelTitle') + ' · ' + (primaryBgTask?.title ?? '')"
          :title="primaryBgTask?.title"
          data-gs="bg-task-capsule"
        >
          <svg
            v-if="primaryBgTask?.status === 'running'"
            viewBox="0 0 24 24"
            class="size-5 shrink-0 -rotate-90"
            fill="none"
            stroke-width="3"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9.5" stroke="var(--gs-border-default)" />
            <circle
              cx="12"
              cy="12"
              r="9.5"
              pathLength="100"
              stroke="var(--gs-brand-vivid)"
              stroke-linecap="round"
              :class="{ 'animate-spin origin-center': primaryBgTask.progress === null }"
              :stroke-dasharray="Math.min(100, Math.max(0, primaryBgTask.progress ?? 25)) + ' 100'"
            />
          </svg>
          <GainIcon v-else name="clock" :size="18" />
          <span v-if="desktop && !sidebarCollapsed" class="truncate">
            {{
              bgTasksStore.activeTasks.length > 1
                ? t('shell.bgTasks.capsuleRunning', { count: bgTasksStore.activeTasks.length })
                : bgTasksStore.activeTasks.length === 1 && primaryBgTask
                  ? primaryBgTask.title
                  : t('shell.bgTasks.panelTitle')
            }}
          </span>
          <span
            v-if="
              desktop && !sidebarCollapsed && primaryBgTask && primaryBgTask.progress !== null && primaryBgTask.status === 'running'
            "
            class="gs-tabular hidden shrink-0 font-mono text-[11px] text-ink-muted md:inline"
          >
            {{ Math.round(primaryBgTask.progress) }}%
          </span>
        </button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          :side="desktop ? 'top' : 'bottom'" :align="desktop ? 'start' : 'end'"
          :side-offset="8"
          class="gs-motion-popover gs-elev-3 z-[60] max-h-[calc(100dvh-1rem)] overflow-y-auto w-[328px] max-w-[calc(100vw-1rem)] rounded-md p-4 focus:outline-none"
          data-gs="bg-task-popover"
        >
          <div class="mb-3 flex items-center justify-between">
            <h2 class="text-xs font-semibold text-ink-primary">
              {{ t('shell.bgTasks.panelTitle') }}
            </h2>
            <span class="gs-tabular font-mono text-[11px] text-ink-muted">
              {{ bgTasksStore.activeTasks.length }} / {{ bgTasksStore.tasks.length }}
            </span>
          </div>

          <div class="max-h-[260px] divide-y divide-border-subtle overflow-y-auto">
            <div v-for="task in bgTasksStore.tasks" :key="task.id" class="space-y-2 py-3 text-xs">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <p class="truncate font-semibold text-ink-primary">{{ task.title }}</p>
                  <p class="mt-0.5 text-[11px] text-ink-secondary">{{ task.stageLabel }}</p>
                </div>
                <span class="gs-tabular shrink-0 font-mono text-[11px] text-ink-muted">
                  {{ t('shell.bgTasks.elapsed', { time: formatElapsed(task.startedAt) }) }}
                </span>
              </div>

              <div
                v-if="task.status === 'running' && task.progress !== null"
                class="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle"
              >
                <div
                  class="h-full rounded-full bg-brand-vivid transition-[width] duration-200"
                  :style="{ width: `${Math.min(100, Math.max(0, task.progress))}%` }"
                />
              </div>

              <div class="flex items-center justify-between gap-2 pt-0.5">
                <span
                  class="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-secondary"
                >
                  <span
                    class="gs-dot"
                    :class="
                      task.status === 'running'
                        ? 'gs-dot-brand'
                        : task.status === 'succeeded'
                          ? 'gs-dot-pine'
                          : task.status === 'failed'
                            ? 'gs-dot-cinnabar'
                            : 'gs-dot-brass'
                    "
                  />
                  <span>
                    {{
                      task.status === 'running'
                        ? t('shell.bgTasks.statusRunning')
                        : task.status === 'succeeded'
                          ? t('shell.bgTasks.statusSucceeded')
                          : task.status === 'failed'
                            ? t('shell.bgTasks.statusFailed')
                            : t('shell.bgTasks.statusAborted')
                    }}
                  </span>
                </span>

                <div class="flex items-center gap-2">
                  <button
                    v-if="task.status === 'succeeded' && task.resultRoute"
                    type="button"
                    class="inline-flex items-center gap-0.5 font-medium text-brand-primary hover:underline"
                    @click="goTaskResult(task)"
                  >
                    <span>{{ t('shell.bgTasks.viewResult') }}</span>
                    <ArrowRight class="h-3 w-3" :stroke-width="1.75" />
                  </button>
                  <button
                    v-if="task.status === 'running'"
                    type="button"
                    class="font-medium text-cinnabar-accent hover:underline"
                    data-gs="bg-task-stop-waiting"
                    @click="bgTasksStore.abortTask(task.id)"
                  >
                    {{ t('shell.bgTasks.stopWaiting') }}
                  </button>
                  <button
                    v-else
                    type="button"
                    class="text-ink-muted hover:text-ink-primary"
                    @click="bgTasksStore.dismissTask(task.id)"
                  >
                    {{ t('shell.bgTasks.dismiss') }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- 强制免责文案：停止等待仅断前端监听，不保证终止服务端推理 -->
          <p
            class="mt-3 rounded-lg border border-brass-border bg-brass-bg px-3 py-2 text-[11px] leading-[1.45] text-brass-ink"
            data-gs="bg-task-disclaimer"
          >
            {{ t('shell.bgTasks.cancelDisclaimer') }}
          </p>
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>

    <span
      v-if="realtimeStore.health === 'degraded' || realtimeStore.health === 'reconnecting' || realtimeStore.health === 'maintenance'"
      class="inline-flex min-w-0 max-w-full items-center gap-1.5 px-1 md:justify-center md:py-1 text-xs text-ink-secondary"
      :aria-label="realtimeIndicator.label" :title="realtimeIndicator.label"
      data-gs="topbar-sse-health"
    >
      <span :class="realtimeIndicator.dotClass" />
      <span v-if="desktop && !sidebarCollapsed" class="truncate">{{ realtimeIndicator.label }}</span>
    </span>
  </DefineActivity>

  <div
    class="gs-workbench flex min-h-dvh w-full overflow-x-clip bg-canvas text-ink-primary"
    :data-running="bgTasksStore.activeTasks.length ? 'true' : 'false'"
  >
    <aside
      v-if="desktop" ref="sidebar"
      class="gs-rail sticky top-0 hidden h-dvh shrink-0 flex-col overflow-x-clip border-r border-border-subtle bg-[var(--gs-rail)] motion-reduce:transition-none md:flex"
      :class="sidebarCollapsed ? 'w-sidebar-collapsed' : 'w-sidebar'"
      data-gs="workbench-sidebar"
    >
      <div class="flex h-[52px] shrink-0 items-center gap-1" :class="sidebarCollapsed ? 'justify-center' : 'pl-3 pr-2'">
        <RouterLink
          :to="ROUTES.TODAY" class="flex min-w-0 items-center gap-2 rounded-sm"
          :class="{ 'flex-1': !sidebarCollapsed }"
          :aria-label="t('common.brand') + ' · ' + workspaceTitle" data-gs="sidebar-brand"
        >
          <GainBrandMark />
          <span :class="sidebarCollapsed ? 'sr-only' : 'truncate text-[13px] font-semibold'"
            :title="workspaceTitle" data-gs="sidebar-workspace">{{ workspaceTitle }}</span>
        </RouterLink>
        <SidebarToggle v-if="!sidebarCollapsed" />
      </div>

      <div class="flex shrink-0 justify-center px-3 pb-2">
        <UiTooltip side="right" :text="t('shell.topbar.searchAria') + ' · ' + shortcutKLabel">
          <button
            type="button"
            class="gs-motion-press flex h-8 items-center justify-center gap-2 rounded-sm text-[13px] font-medium text-ink-primary hover:bg-surface-active hover:text-brand-primary"
            :class="sidebarCollapsed ? 'w-8 shrink-0 bg-surface shadow-level-1 ring-1 ring-border-subtle' : 'w-full px-1.5'"
            :aria-label="t('shell.topbar.searchAria')" aria-haspopup="dialog"
            data-gs="cmd-palette-trigger"
            @pointerenter="paletteRequested = true" @focus="paletteRequested = true" @click="toggleCommandPalette"
          >
            <GainIcon name="plus" />
            <template v-if="!sidebarCollapsed">
              <span class="min-w-0 flex-1 truncate text-left">{{ t('workbench.rail.commands') }}</span>
              <kbd class="shrink-0 text-[11px] text-ink-muted">{{ shortcutKLabel }}</kbd>
            </template>
          </button>
        </UiTooltip>
      </div>
      <span class="sr-only" data-gs="topbar-breadcrumb">{{ currentBreadcrumb.group }} / {{ currentBreadcrumb.title }}</span>
      <nav
        class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-2 py-1"
        :aria-label="t('shell.mobileNav.drawerTitle')" data-gs="sidebar-nav"
      >
        <div v-for="(section, index) in navSections" :key="section.id">
          <div v-if="index" aria-hidden="true" class="my-3 h-px bg-border-subtle" :class="sidebarCollapsed ? 'mx-auto w-5' : 'mx-2'" />
          <ul :aria-label="t(section.labelKey)">
            <li v-for="item in section.items" :key="item.id" :data-gs="item.id === 'today' ? 'topbar-date' : undefined">
              <UiTooltip side="right" :text="t(item.labelKey) + (item.id === 'today' ? ' · ' + dateLabel : '')"
                :disabled="!sidebarCollapsed && item.id !== 'today'">
                <RouterLink
                  :to="item.to" class="gs-nav-item gs-motion-press"
                  :class="sidebarCollapsed ? 'justify-center px-0' : 'px-2'"
                  :data-pending="pendingPage?.path === item.to || undefined"
                  :data-active="isItemActive(item) ? 'true' : undefined"
                  :aria-current="isItemActive(item) ? 'page' : undefined"
                  :aria-label="t(item.labelKey)" :data-gs="item.dataGs"
                >
                  <GainIcon :name="resolveOpticalIcon(item.id)" />
                  <span v-if="!sidebarCollapsed" class="gs-nav-label min-w-0 truncate">{{ t(item.labelKey) }}</span>
                </RouterLink>
              </UiTooltip>
            </li>
          </ul>
        </div>
      </nav>

      <div class="flex shrink-0 flex-col items-center gap-1 px-2 pt-2 pb-3">
        <WorkbenchActivity />
        <NotificationBell />
        <div class="flex w-full items-center justify-center gap-1">
          <RouterLink
            v-if="!sidebarCollapsed" :to="ROUTES.ACCOUNT"
            class="gs-motion-press flex h-10 min-w-0 flex-1 items-center gap-2 rounded-sm px-1 text-[13px] hover:bg-surface-hover"
            :title="t('nav.items.account') + ' · ' + userDisplay" data-gs="sidebar-account-link"
          >
            <EntityAvatar kind="person" :name="userDisplay" size="sm" />
            <span class="truncate font-medium">{{ userDisplay }}</span>
          </RouterLink>
          <DropdownMenuRoot>
            <UiTooltip side="right" :text="t('shell.topbar.accountMenuAria') + ' · ' + userDisplay">
              <DropdownMenuTrigger as-child>
                <button
                  type="button"
                  class="gs-motion-press inline-flex h-10 shrink-0 items-center justify-center rounded-sm text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
                  :class="sidebarCollapsed ? 'w-10' : 'w-7'"
                  ref="accountTrigger" :aria-label="t('shell.topbar.accountMenuAria')" data-gs="topbar-account-trigger"
                >
                  <EntityAvatar v-if="sidebarCollapsed" kind="person" :name="userDisplay" size="sm" />
                  <GainIcon v-else name="chevronDown" :size="16" />
                </button>
              </DropdownMenuTrigger>
            </UiTooltip>
            <DropdownMenuPortal>
              <!-- The tooltip and menu have separate positioning contexts. -->
              <DropdownMenuContent
                :reference="accountTrigger" :collision-padding="8"
                side="top" :align="sidebarCollapsed ? 'start' : 'end'" :side-offset="8"
                class="gs-motion-popover gs-elev-2 z-[60] max-h-[calc(100dvh-1rem)] overflow-y-auto w-60 max-w-[90vw] rounded-md p-1.5"
              >
                <div class="min-w-0 px-2.5 py-2">
                  <p class="truncate text-sm font-semibold">{{ userDisplay }}</p>
                  <p class="truncate text-xs text-ink-muted">{{ userRoleLabel }}</p>
                  <p v-if="userEmail && userEmail !== userDisplay" class="truncate text-xs text-ink-muted">{{ userEmail }}</p>
                </div>
                <DropdownMenuSeparator class="my-1 h-px bg-border-subtle" />
                <DropdownMenuItem
                  class="gs-account-option"
                  data-gs="topbar-menu-account"
                  @select="router.push(ROUTES.ACCOUNT)"
                >
                  <UserCog :size="16" aria-hidden="true" />{{ t('nav.items.account') }}
                </DropdownMenuItem>
                <DropdownMenuItem
                  class="gs-account-option" data-gs="topbar-toggle-locale"
                  @select="toggleLocale"
                >
                  <Globe :size="16" aria-hidden="true" />
                  {{ uiPrefs.locale === 'zh-CN' ? t('commandPalette.actionSwitchLocaleToEn') : t('commandPalette.actionSwitchLocaleToZh') }}
                </DropdownMenuItem>
                <DropdownMenuItem
                  class="gs-account-option" data-gs="topbar-toggle-theme"
                  @select="toggleTheme"
                >
                  <Sun v-if="isDark" :size="16" aria-hidden="true" /><Moon v-else :size="16" aria-hidden="true" />
                  {{ isDark ? t('common.switchToLight') : t('common.switchToDark') }}
                </DropdownMenuItem>
                <DropdownMenuSeparator class="my-1 h-px bg-border-subtle" />
                <DropdownMenuItem
                  class="gs-account-option text-cinnabar-accent"
                  data-gs="topbar-menu-logout"
                  @select="requestLogout"
                >
                  <LogOut :size="16" aria-hidden="true" />{{ t('shell.topbar.logout') }}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
        </div>
        <SidebarToggle v-if="sidebarCollapsed" />
      </div>
    </aside>

    <div class="flex min-w-0 flex-1 flex-col bg-canvas">
      <header v-if="!desktop"
        class="sticky top-0 z-30 flex h-topbar shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-surface px-3"
        data-gs="workbench-topbar"
      >
        <span v-if="pendingPage" class="gs-navigation-progress" aria-hidden="true" />
        <RouterLink :to="ROUTES.TODAY" class="flex min-h-11 min-w-0 items-center gap-2 font-display font-semibold" data-gs="mobile-brand">
          <GainBrandMark /><span class="truncate">{{ t('common.brand') }}</span>
        </RouterLink>

        <div class="flex shrink-0 items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            class="inline-flex size-11 items-center justify-center rounded-sm text-ink-secondary hover:bg-surface-hover"
            :aria-label="t('shell.topbar.searchAria')"
            data-gs="cmd-palette-trigger-compact"
            @focus="paletteRequested = true"
            @click="toggleCommandPalette"
          >
            <Search class="size-[19px]" :stroke-width="1.65" />
          </button>

          <WorkbenchActivity />
          <NotificationBell />

        </div>
      </header>

      <!-- 主内容路由视口（移动端底部预留安全高度避免被底栏遮挡） -->
      <main
        class="gs-route-view min-w-0 flex-1 bg-canvas"
        :aria-busy="pendingPage ? true : undefined"
      >
        <span v-if="desktop && pendingPage" class="gs-navigation-progress fixed! inset-x-0! top-0! bottom-auto! z-40" aria-hidden="true" />
        <RouterView :key="sessionStore.sessionGeneration" />
      </main>
    </div>

    <!-- 390px 移动端后台长任务贴底通栏进度条 -->
    <div
      v-if="!desktop && bgTasksStore.activeTasks.length > 0 && primaryBgTask"
      class="fixed inset-x-0 bottom-[var(--gs-mobile-nav-h)] z-30 h-[var(--gs-task-strip-h)] border-t border-border-subtle bg-surface px-3.5 text-ink-primary md:hidden"
      data-gs="bg-task-mobile-bar"
    >
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="flex min-w-0 items-center gap-2 font-medium">
          <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin text-brand-primary" :stroke-width="1.8" />
          <span class="truncate">{{ primaryBgTask.title }}</span>
        </span>
        <div class="flex shrink-0 items-center gap-2">
          <span
            v-if="primaryBgTask.progress !== null"
            class="gs-tabular font-mono text-[11px] text-ink-secondary"
          >
            {{ Math.round(primaryBgTask.progress) }}%
          </span>
          <button
            type="button"
            class="min-h-11 text-xs font-semibold text-cinnabar-accent underline"
            @click="bgTasksStore.abortTask(primaryBgTask.id)"
          >
            {{ t('shell.bgTasks.stopWaiting') }}
          </button>
        </div>
      </div>
      <div
        v-if="primaryBgTask.progress !== null"
        class="h-1 w-full overflow-hidden rounded-full bg-surface-subtle"
      >
        <div
          class="h-full rounded-full bg-brand-vivid transition-[width] duration-200"
          :style="{ width: `${Math.min(100, Math.max(0, primaryBgTask.progress))}%` }"
        />
      </div>
    </div>

    <!-- 移动底栏与后台任务条共用安全区 -->
    <nav
      v-if="!desktop && mobileBottomItems.length > 0"
      class="fixed inset-x-0 bottom-0 z-30 flex h-[var(--gs-mobile-nav-h)] items-center justify-around border-t border-border-subtle bg-surface px-1 pb-[env(safe-area-inset-bottom)] md:hidden"
      :aria-label="t('shell.mobileNav.drawerTitle')"
      data-gs="mobile-bottom-nav"
    >
      <RouterLink
        v-for="item in mobileBottomItems"
        :key="item.id"
        :to="item.to"
        class="gs-motion-press flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg py-1 text-xs font-medium"
        :data-pending="pendingPage?.path === item.to || undefined"
        :data-active="isItemActive(item)"
        :class="
          isItemActive(item) ? 'font-semibold text-brand-primary' : 'text-ink-muted hover:text-ink-primary'
        "
        :aria-current="isItemActive(item) ? 'page' : undefined"
        :data-gs="`mobile-${item.dataGs}`"
      >
        <GainIcon :name="resolveOpticalIcon(item.id)" :size="21" />
        <span class="max-w-full truncate">{{ item.id === 'sourcing' && locale === 'en-US' ? t('shell.mobileNav.find') : t(item.labelKey) }}</span>
      </RouterLink>
      <button
        type="button"
        class="gs-motion-press flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-xs"
        :class="moreActive || mobileDrawerOpen ? 'font-semibold text-brand-primary' : 'text-ink-muted'"
        :aria-expanded="mobileDrawerOpen"
        aria-haspopup="dialog"
        ref="mobileMore" data-gs="mobile-more"
        @click="mobileDrawerOpen = true"
      >
        <Menu :size="21" :stroke-width="1.6" aria-hidden="true" />
        {{ t('shell.mobileNav.more') }}
      </button>
    </nav>

    <!-- 移动端更多菜单 -->
    <DialogRoot v-model:open="mobileDrawerOpen">
      <DialogPortal>
        <DialogOverlay class="gs-motion-overlay fixed inset-0 z-50 bg-[var(--gs-bg-scrim)] md:hidden" />
        <DialogContent
          :inert="!mobileDrawerOpen"
          class="gs-motion-drawer fixed inset-y-0 right-0 z-50 flex w-full max-w-[420px] flex-col bg-surface shadow-level-3 focus:outline-none md:hidden"
          data-gs="mobile-nav-drawer"
          @close-auto-focus.prevent="mobileMore?.focus()"
        >
          <header class="flex shrink-0 items-center justify-between gap-3 px-5 pt-5 pb-3">
            <div class="min-w-0">
              <DialogTitle class="text-[22px] font-semibold">{{ t('shell.mobileNav.more') }}</DialogTitle>
              <DialogDescription class="mt-1 truncate text-sm text-ink-secondary">
                {{ workspaceTitle }} · {{ userDisplay }}
              </DialogDescription>
            </div>
            <DialogClose
              class="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-ink-secondary hover:bg-surface-hover"
              :aria-label="t('common.close')"
            >
              <X :size="19" :stroke-width="1.75" />
            </DialogClose>
          </header>

          <nav class="min-h-0 flex-1 overflow-y-auto px-3 py-3">
            <RouterLink
              v-for="item in moreItems"
              :key="item.id"
              :to="item.to"
              class="gs-nav-item h-14 gap-3 text-sm"
              :data-active="isItemActive(item)"
              :aria-current="isItemActive(item) ? 'page' : undefined"
              :data-pending="pendingPage?.path === item.to || undefined"
              :data-gs="`mobile-${item.dataGs}`"
              @click="mobileDrawerOpen = false"
            >
              <span class="inline-flex size-9 shrink-0 items-center justify-center rounded-sm bg-surface-subtle">
                <GainIcon :name="resolveOpticalIcon(item.id)" :size="18" />
              </span>
              <span class="truncate">{{ t(item.labelKey) }}</span>
              <ChevronRight class="ml-auto size-4 shrink-0 text-ink-muted" aria-hidden="true" />
            </RouterLink>
            <RouterLink
              :to="ROUTES.ACCOUNT"
              class="gs-nav-item h-14 gap-3 text-sm"
              data-gs="mobile-account"
              @click="mobileDrawerOpen = false"
            >
              <span class="inline-flex size-9 shrink-0 items-center justify-center rounded-sm bg-surface-active text-brand-primary"><UserCog :size="18" aria-hidden="true" /></span>
              <span class="truncate">{{ t('nav.items.account') }}</span>
              <ChevronRight class="ml-auto size-4 shrink-0 text-ink-muted" aria-hidden="true" />
            </RouterLink>
          </nav>


          <footer
            class="max-h-[45dvh] shrink-0 space-y-2.5 overflow-y-auto border-t border-border-subtle px-4 pt-3 pb-[calc(10px+env(safe-area-inset-bottom))]"
          >
            <div
              class="flex items-center gap-2 text-xs text-ink-secondary"
              data-gs="mobile-drawer-sse-health"
            >
              <span :class="realtimeIndicator.dotClass" />
              <span class="truncate">{{ realtimeIndicator.label }}</span>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <button
                type="button"
                class="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary hover:bg-surface-hover"
                data-gs="mobile-drawer-toggle-locale"
                @click="toggleLocale"
              >
                <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
                <span>{{
                  uiPrefs.locale === 'zh-CN' ? t('common.localeFullEn') : t('common.localeFullZh')
                }}</span>
              </button>
              <button
                type="button"
                class="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary hover:bg-surface-hover"
                data-gs="mobile-drawer-toggle-theme"
                @click="toggleTheme"
              >
                <Sun v-if="isDark" class="h-3.5 w-3.5" :stroke-width="1.6" />
                <Moon v-else class="h-3.5 w-3.5" :stroke-width="1.6" />
                <span>{{ isDark ? t('common.themeLight') : t('common.themeDark') }}</span>
              </button>
            </div>
            <button type="button" class="gs-motion-press flex min-h-11 w-full items-center justify-center gap-2 rounded-sm text-sm text-cinnabar-accent hover:bg-cinnabar-bg" data-gs="mobile-logout" @click="logoutFromMobile">
              <LogOut class="size-4" :stroke-width="1.65" />{{ t('shell.topbar.logout') }}
            </button>
          </footer>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>

    <!-- 站内通知右侧滑出抽屉（真实对接 /api/notifications 与已读/删除操作） -->
    <DialogRoot v-model:open="notificationsOpen">
      <DialogPortal>
        <DialogOverlay class="gs-motion-overlay fixed inset-0 z-50 bg-[var(--gs-bg-scrim)]" />
        <DialogContent
          :inert="!notificationsOpen"
          class="gs-motion-drawer gs-drawer-surface fixed inset-y-0 right-0 z-50 flex w-full max-w-[420px] flex-col focus:outline-none"
          data-gs="notifications-drawer"
          @close-auto-focus.prevent="bell?.focus()"
        >
          <header class="flex items-start justify-between gap-3 border-b border-border-subtle px-5 py-4">
            <div>
              <DialogTitle class="font-display text-base font-semibold text-ink-primary">
                {{ t('shell.notifications.drawerTitle') }}
              </DialogTitle>
              <DialogDescription class="mt-0.5 text-xs text-ink-muted">
                {{ t('shell.notifications.drawerDesc') }}
              </DialogDescription>
            </div>
            <div class="flex items-center gap-1.5">
              <UiButton
                v-if="sessionStore.isAdmin && unreadCount > 0"
                variant="outline"
                size="xs"
                :disabled="markAllReadMutation.isPending.value"
                data-gs="notifications-mark-all-read"
                @click="markAllReadMutation.mutate()"
              >
                <Check class="h-3.5 w-3.5 text-pine-accent" :stroke-width="1.75" />
                <span>{{ t('shell.notifications.markAllRead') }}</span>
              </UiButton>
              <DialogClose
                class="inline-flex size-11 shrink-0 md:size-7 items-center justify-center rounded-lg text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
                :aria-label="t('common.close')"
              >
                <X class="h-4 w-4" :stroke-width="1.75" />
              </DialogClose>
            </div>
          </header>

          <div class="flex-1 overflow-y-auto px-4 py-3">
            <div v-if="notificationsQuery.isPending.value" class="space-y-2.5">
              <div v-for="n in 4" :key="n" class="h-14 rounded-xl bg-shell" />
            </div>

            <div
              v-else-if="notificationsQuery.isError.value"
              class="gs-panel-cinnabar space-y-2.5 p-4 text-xs"
            >
              <p>{{ t('shell.notifications.loadError') }}</p>
              <UiButton variant="outline" size="xs" @click="notificationsQuery.refetch()">
                <RefreshCw class="h-3 w-3" :stroke-width="1.75" />
                <span>{{ t('common.retry') }}</span>
              </UiButton>
            </div>

            <div
              v-else-if="notificationItems.length === 0"
              class="flex flex-col items-center justify-center py-14 text-center"
              data-gs="notifications-empty"
            >
              <div
                class="flex h-11 w-11 items-center justify-center rounded-full bg-pine-bg text-pine-accent"
              >
                <CheckCircle2 class="h-5 w-5" :stroke-width="1.75" />
              </div>
              <p class="mt-3 text-sm font-semibold text-ink-primary">
                {{ t('shell.notifications.emptyTitle') }}
              </p>
              <p class="mt-1 max-w-[32ch] text-xs leading-[1.55] text-ink-muted">
                {{ t('shell.notifications.emptyDesc') }}
              </p>
            </div>

            <ul v-else class="gs-clean-list divide-y divide-border-subtle">
              <li
                v-for="item in notificationItems"
                :key="item.id"
                class="px-3 py-4 transition-colors"
                :class="item.readAt ? 'bg-surface' : 'bg-brand-tint/45'"
              >
                <div class="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    class="min-w-0 flex-1 text-left"
                    @click="handleNotificationClick(item)"
                  >
                    <p class="text-[13px] font-medium leading-[1.45] text-ink-primary">
                      {{ uiPrefs.locale === 'en-US' && item.titleEn ? item.titleEn : item.title }}
                    </p>
                    <p class="gs-tabular mt-1 font-mono text-[11px] text-ink-muted">
                      {{ item.createdAt.slice(0, 16).replace('T', ' ') }}
                    </p>
                  </button>

                  <span v-if="adminReviewOnly(item)" class="shrink-0 text-xs text-ink-muted">
                    {{ t('actions.reviewForAdmin') }}
                  </span>
                  <div v-else class="flex shrink-0 items-center gap-1">
                    <button
                      v-if="!item.readAt"
                      type="button"
                      class="inline-flex size-11 md:size-6 items-center justify-center rounded text-pine-accent hover:bg-surface-hover"
                      :title="t('shell.notifications.markRead')"
                      @click="markReadMutation.mutate(item.id)"
                    >
                      <Check class="h-3.5 w-3.5" :stroke-width="1.8" />
                    </button>
                    <button
                      type="button"
                      class="inline-flex size-11 md:size-6 items-center justify-center rounded text-ink-muted hover:bg-cinnabar-bg hover:text-cinnabar-accent"
                      :title="t('shell.notifications.delete')"
                      @click="deleteNotifMutation.mutate(item.id)"
                    >
                      <Trash2 class="h-3.5 w-3.5" :stroke-width="1.6" />
                    </button>
                  </div>
                </div>
              </li>
            </ul>

            <!-- 满 50 条强制截断说明 -->
            <p
              v-if="notificationItems.length >= 50"
              class="mt-3 rounded-lg bg-shell px-3 py-2 text-[11px] leading-[1.45] text-ink-secondary"
              data-gs="notifications-cap-notice"
            >
              {{ t('shell.notifications.capNotice') }}
            </p>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>

    <!-- 活跃大文件上传时登出二次确认弹窗 -->
    <DialogRoot v-model:open="logoutConfirmOpen">
      <DialogPortal>
        <DialogOverlay class="gs-motion-overlay fixed inset-0 z-[70] bg-[var(--gs-bg-scrim)]" />
        <DialogContent
          :inert="!logoutConfirmOpen"
          class="gs-motion-dialog gs-elev-3 fixed top-1/2 left-1/2 z-[70] w-[calc(100%-2rem)] max-w-[420px] -translate-x-1/2 -translate-y-1/2 rounded-2xl p-6 focus:outline-none"
        >
          <div class="flex items-start gap-3">
            <AlertTriangle class="mt-0.5 h-5 w-5 shrink-0 text-brass-accent" :stroke-width="1.75" />
            <div>
              <DialogTitle class="font-display text-base font-semibold text-ink-primary">
                {{ t('shell.topbar.logoutConfirmTitle') }}
              </DialogTitle>
              <DialogDescription class="mt-1.5 text-[13px] leading-[1.55] text-ink-secondary">
                {{ t('shell.topbar.logoutConfirmDesc') }}
              </DialogDescription>
            </div>
          </div>
          <div class="mt-5 flex justify-end gap-2">
            <UiButton variant="outline" size="sm" @click="logoutConfirmOpen = false">
              {{ t('common.cancel') }}
            </UiButton>
            <UiButton variant="danger" size="sm" @click="performLogout">
              {{ t('shell.topbar.logoutConfirmBtn') }}
            </UiButton>
          </div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>

    <!-- 异步按需加载 ⌘K 命令面板 -->
    <CommandPalette
      v-if="paletteRequested"
      v-model:open="commandPaletteOpen"
      :session="routeSession"
    />
  </div>
</template>
