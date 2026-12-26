<script setup lang="ts">
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  Globe,
  Loader2,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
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
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from 'reka-ui';
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue';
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
import { GainosOpticalIcon, type GainosOpticalIconName } from '@/assets/brand';
import { UiButton } from '@/components/ui';
import {
  formatShortcutLabel,
  SHORTCUT_KEYS,
  useShortcuts,
} from '@/composables/useShortcuts';
import { loadLocaleMessages } from '@/i18n';
import {
  getMobileBottomNavItems,
  getNavSections,
  isNavItemActive,
  ROUTES,
  type NavItem,
  type RouteSession,
} from '@/router/navigation';
import { useBgTasksStore, type BgTaskItem } from '@/stores/bgTasks';
import { useRealtimeStore } from '@/stores/realtime';
import { useSessionStore } from '@/stores/session';
import { useUiPrefsStore } from '@/stores/uiPrefs';

// 异步按需加载全局命令面板，保持主壳轻量
const CommandPalette = defineAsyncComponent(() => import('./CommandPalette.vue'));

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();

const sessionStore = useSessionStore();
const uiPrefs = useUiPrefsStore();
const bgTasksStore = useBgTasksStore();
const realtimeStore = useRealtimeStore();

const isDark = computed(() => uiPrefs.theme === 'dark');
const sidebarCollapsed = computed(() => uiPrefs.sidebarCollapsed);

// 构造传给 navigation.ts 的标准 RouteSession
const routeSession = computed<RouteSession | null>(() => {
  const snap = sessionStore.snapshot;
  if (!snap || !snap.workspaceId) return null;
  return {
    user: { id: snap.userId, email: snap.email },
    workspace: {
      id: snap.workspaceId,
      role: snap.role,
      identityOnly: snap.identityOnly,
      canManageEmployees: snap.canManageEmployees,
    },
    // 社媒模块按工作空间能力配置显隐
    features: {
      socialEnabled: import.meta.env.VITE_FEATURE_SOCIAL !== 'false',
    },
  };
});

const navSections = computed(() => getNavSections(routeSession.value));
const mobileBottomItems = computed(() => getMobileBottomNavItems(routeSession.value));

// 全部侧栏导航项逐一映射为多层半透明定制光学 ICO
const opticalIconMap: Record<string, GainosOpticalIconName> = {
  today: 'today',
  sourcing: 'sourcing',
  customers: 'buyers',
  inbox: 'inbox',
  purchases: 'quotes',
  catalog: 'catalog',
  social: 'social',
  analytics: 'analytics',
  settings: 'vault',
  'restricted-projects': 'quotes',
  'restricted-employees': 'contacts',
};

function resolveOpticalIcon(itemId: string): GainosOpticalIconName {
  return opticalIconMap[itemId] ?? 'today';
}

// 当前面包屑标题
const currentBreadcrumb = computed(() => {
  for (const section of navSections.value) {
    for (const item of section.items) {
      if (isNavItemActive(item, route.path)) {
        return {
          group: t(section.labelKey),
          title: t(item.labelKey),
        };
      }
    }
  }
  if (route.path.startsWith(ROUTES.ACCOUNT)) {
    return {
      group: t('nav.groups.account'),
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
const mobileDrawerOpen = ref(false);
const notificationsOpen = ref(false);
const taskPopoverOpen = ref(false);
const logoutConfirmOpen = ref(false);
const loggingOut = ref(false);

const shortcutKLabel = computed(() => formatShortcutLabel(SHORTCUT_KEYS.COMMAND_PALETTE));

useShortcuts([
  {
    combo: SHORTCUT_KEYS.COMMAND_PALETTE,
    allowInInput: true,
    handler: () => {
      commandPaletteOpen.value = !commandPaletteOpen.value;
    },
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
let tickTimer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  tickTimer = setInterval(() => {
    if (bgTasksStore.activeTasks.length > 0) {
      nowTs.value = Date.now();
    }
  }, 1000);
});

onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer);
});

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
const notificationItems = computed<NotificationItem[]>(
  () => notificationsQuery.data.value?.items ?? [],
);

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
  void notificationsQuery.refetch();
}

function handleNotificationClick(item: NotificationItem) {
  if (!item.readAt) {
    markReadMutation.mutate(item.id);
  }
  if (item.link) {
    notificationsOpen.value = false;
    void router.push(item.link);
  }
}

// ── 偏好切换与安全登出 ──
async function toggleLocale() {
  const next = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  uiPrefs.setLocale(next);
  await loadLocaleMessages(next);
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

const userEmail = computed(() => sessionStore.snapshot?.email ?? '');
const userDisplay = computed(() => sessionStore.snapshot?.displayName || userEmail.value || 'GainOS');
const userInitial = computed(() => userDisplay.value.slice(0, 1).toUpperCase());
const userRoleLabel = computed(() =>
  sessionStore.isAdmin ? t('shell.sidebar.roleAdmin') : t('shell.sidebar.roleMember'),
);

function isItemActive(item: NavItem): boolean {
  return isNavItemActive(item, route.path);
}
</script>

<template>
  <div class="flex min-h-screen w-full overflow-x-clip bg-canvas text-ink-primary">
    <!-- 暖瓷白 / 深暖炭极净侧栏（1280×800 Admin 全 9 导航入口 + 底部账号区零裁切完整可见） -->
    <aside
      class="sticky top-0 hidden h-screen shrink-0 flex-col border-r border-border-subtle bg-shell transition-[width] duration-150 ease-out md:flex"
      :class="sidebarCollapsed ? 'w-[64px]' : 'w-[224px]'"
      data-gs="workbench-sidebar"
    >
      <!-- 54px 品牌头区：全新双棱镜字标 -->
      <div
        class="flex h-[54px] shrink-0 items-center border-b border-border-subtle px-3.5"
        :class="sidebarCollapsed ? 'justify-center px-2' : 'justify-start'"
      >
        <RouterLink
          :to="ROUTES.TODAY"
          class="flex min-w-0 items-center gap-2 focus-visible:rounded-sm"
          data-gs="sidebar-brand"
        >
          <template v-if="sidebarCollapsed">
            <img src="/logo-mark.svg" :alt="t('common.brand')" class="h-7 w-7 shrink-0" />
          </template>
          <template v-else>
            <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-6.5 w-auto dark:hidden" />
            <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-6.5 w-auto dark:block" />
          </template>
        </RouterLink>
      </div>

      <!-- 导航三分区：全部定制 20px 光学 ICO + 暖杏浅底激活胶囊 (.gs-nav-active-warm) -->
      <TooltipProvider :delay-duration="150">
        <nav
          class="flex-1 overflow-y-auto px-2.5 pt-2 pb-2"
          aria-label="Workspace navigation"
          data-gs="sidebar-nav"
        >
          <div
            v-for="(section, sIdx) in navSections"
            :key="section.id"
            :class="sIdx > 0 ? 'mt-2 border-t border-border-subtle pt-2' : ''"
          >
            <p
              v-if="!sidebarCollapsed"
              class="mb-0.5 flex h-[18px] items-center px-2.5 text-[11px] font-medium text-ink-muted/85"
            >
              {{ t(section.labelKey) }}
            </p>

            <ul class="space-y-0.5">
              <li v-for="item in section.items" :key="item.id">
                <TooltipRoot v-if="sidebarCollapsed">
                  <TooltipTrigger as-child>
                    <RouterLink
                      :to="item.to"
                      class="relative flex h-[34px] items-center justify-center rounded-lg text-[13px] font-medium transition-colors duration-150"
                      :class="
                        isItemActive(item)
                          ? 'bg-surface-active text-brand-ink'
                          : 'text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
                      "
                      :data-active="isItemActive(item) ? 'true' : undefined"
                      :aria-current="isItemActive(item) ? 'page' : undefined"
                      :aria-label="t(item.labelKey)"
                      :data-gs="item.dataGs"
                    >
                      <GainosOpticalIcon :name="resolveOpticalIcon(item.id)" :size="20" />
                      <span
                        v-if="isItemActive(item)"
                        class="absolute top-1/2 right-1 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-brand-vivid"
                        aria-hidden="true"
                      />
                    </RouterLink>
                  </TooltipTrigger>
                  <TooltipPortal>
                    <TooltipContent
                      side="right"
                      :side-offset="8"
                      class="gs-elev-2 z-[60] rounded-lg px-2.5 py-1 text-xs font-medium text-ink-primary animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none"
                    >
                      {{ t(item.labelKey) }}
                    </TooltipContent>
                  </TooltipPortal>
                </TooltipRoot>

                <RouterLink
                  v-else
                  :to="item.to"
                  class="relative flex h-[34px] items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors duration-150"
                  :class="
                    isItemActive(item)
                      ? 'gs-nav-active-warm pr-6'
                      : 'font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
                  "
                  :data-active="isItemActive(item) ? 'true' : undefined"
                  :aria-current="isItemActive(item) ? 'page' : undefined"
                  :data-gs="item.dataGs"
                >
                  <GainosOpticalIcon :name="resolveOpticalIcon(item.id)" :size="20" />
                  <span class="truncate">{{ t(item.labelKey) }}</span>
                </RouterLink>
              </li>
            </ul>
          </div>
        </nav>
      </TooltipProvider>

      <!-- 底部账号区 + 侧栏折叠开关（紧凑布局保证 1280×800 零裁切完整呈现） -->
      <div class="shrink-0 space-y-1 border-t border-border-subtle px-2.5 py-2">
        <RouterLink
          :to="ROUTES.ACCOUNT"
          class="flex h-9 items-center rounded-lg px-2 text-xs transition-colors duration-150 hover:bg-surface-hover"
          :class="sidebarCollapsed ? 'justify-center px-0' : 'justify-between gap-2'"
          :title="`${userRoleLabel} · ${userDisplay}`"
          data-gs="sidebar-account-link"
        >
          <span class="flex min-w-0 items-center gap-2">
            <span
              class="flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-full bg-cta text-[11px] font-semibold text-cta-ink"
            >
              {{ userInitial }}
            </span>
            <span v-if="!sidebarCollapsed" class="min-w-0 truncate text-[12px] font-medium text-ink-primary">
              {{ userRoleLabel }} · {{ userDisplay }}
            </span>
          </span>
          <Settings
            v-if="!sidebarCollapsed"
            class="h-3.5 w-3.5 shrink-0 text-ink-muted"
            :stroke-width="1.65"
          />
        </RouterLink>

        <button
          type="button"
          class="flex h-8 w-full items-center rounded-lg px-2 text-xs font-medium text-ink-muted transition-colors duration-150 hover:bg-surface-hover hover:text-ink-primary"
          :class="sidebarCollapsed ? 'justify-center px-0' : 'justify-between'"
          :aria-label="sidebarCollapsed ? t('shell.sidebar.expand') : t('shell.sidebar.collapse')"
          :title="t('shell.sidebar.collapseShortcut')"
          data-gs="sidebar-toggle-collapse"
          @click="uiPrefs.toggleSidebar()"
        >
          <span class="inline-flex items-center gap-2">
            <PanelLeftOpen v-if="sidebarCollapsed" class="h-4 w-4 shrink-0" :stroke-width="1.65" />
            <PanelLeftClose v-else class="h-4 w-4 shrink-0" :stroke-width="1.65" />
            <span v-if="!sidebarCollapsed">{{ t('shell.sidebar.collapse') }}</span>
          </span>
          <kbd v-if="!sidebarCollapsed" class="gs-kbd">[</kbd>
        </button>
      </div>
    </aside>

    <!-- 右侧主体区：54px 纯白毛玻璃通透顶栏 + 极净主画布 + 390px 移动端贴底任务条与底栏 -->
    <div class="flex min-w-0 flex-1 flex-col bg-canvas">
      <header
        class="sticky top-0 z-30 flex h-[54px] shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-canvas/88 px-3 backdrop-blur-md sm:px-6"
        data-gs="workbench-topbar"
      >
        <!-- 左：移动端无框汉堡 + 清晰面包屑（390px 标题完整不截断） -->
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary md:hidden"
            :aria-label="t('shell.topbar.openMenu')"
            data-gs="mobile-menu-trigger"
            @click="mobileDrawerOpen = true"
          >
            <Menu class="h-4 w-4" :stroke-width="1.75" />
          </button>

          <div class="flex min-w-0 items-center gap-1.5 text-[13px]">
            <span class="hidden truncate text-ink-muted sm:inline">
              {{ currentBreadcrumb.group }}
            </span>
            <span class="hidden text-border-strong sm:inline" aria-hidden="true">/</span>
            <span class="truncate font-semibold text-ink-primary" data-gs="topbar-breadcrumb">
              {{ currentBreadcrumb.title }}
            </span>
          </div>
        </div>

        <!-- 右区：轻盈 ⌘K 搜索胶囊 + 后台任务胶囊 + 极净无框透明图标钮 -->
        <div class="flex shrink-0 items-center gap-1 sm:gap-1.5">
          <!-- 桌面轻盈 ⌘K 触发胶囊 -->
          <button
            type="button"
            class="mr-1 hidden h-8.5 w-[220px] items-center justify-between gap-2 rounded-full border border-border-subtle bg-shell/90 px-3 text-xs text-ink-muted transition-all duration-150 hover:border-border-default hover:bg-surface hover:text-ink-secondary lg:inline-flex xl:w-[270px]"
            :aria-label="t('shell.topbar.searchAria')"
            data-gs="cmd-palette-trigger"
            @click="commandPaletteOpen = true"
          >
            <span class="inline-flex min-w-0 items-center gap-2">
              <Search class="h-3.5 w-3.5 shrink-0" :stroke-width="1.65" />
              <span class="truncate">{{ t('shell.topbar.searchPlaceholder') }}</span>
            </span>
            <kbd class="gs-kbd shrink-0">{{ shortcutKLabel }}</kbd>
          </button>

          <!-- 窄屏无框搜索图标 -->
          <button
            type="button"
            class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary lg:hidden"
            :aria-label="t('shell.topbar.searchAria')"
            data-gs="cmd-palette-trigger-compact"
            @click="commandPaletteOpen = true"
          >
            <Search class="h-4 w-4" :stroke-width="1.65" />
          </button>

          <!-- 桌面端后台长任务胶囊（390px 自动挪至贴底通栏条） -->
          <PopoverRoot v-if="bgTasksStore.tasks.length > 0" v-model:open="taskPopoverOpen">
            <PopoverTrigger as-child>
              <button
                type="button"
                class="hidden h-8 max-w-[210px] items-center gap-2 rounded-full border border-border-subtle bg-shell px-3 text-xs font-medium text-ink-primary transition-colors hover:border-border-default hover:bg-surface-hover sm:inline-flex"
                data-gs="bg-task-capsule"
              >
                <span
                  :class="
                    bgTasksStore.activeTasks.length > 0
                      ? 'gs-dot gs-dot-brand gs-dot-pulse'
                      : 'gs-dot gs-dot-pine'
                  "
                />
                <span class="truncate">
                  {{
                    bgTasksStore.activeTasks.length > 1
                      ? t('shell.bgTasks.capsuleRunning', { count: bgTasksStore.activeTasks.length })
                      : bgTasksStore.activeTasks.length === 1 && primaryBgTask
                        ? primaryBgTask.title
                        : t('shell.bgTasks.capsuleDone')
                  }}
                </span>
                <span
                  v-if="primaryBgTask && primaryBgTask.progress !== null && primaryBgTask.status === 'running'"
                  class="gs-tabular shrink-0 font-mono text-[11px] text-ink-muted"
                >
                  {{ Math.round(primaryBgTask.progress) }}%
                </span>
              </button>
            </PopoverTrigger>
            <PopoverPortal>
              <PopoverContent
                align="end"
                :side-offset="8"
                class="gs-elev-3 z-[60] w-[328px] rounded-xl p-4 focus:outline-none animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none"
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

                <div class="max-h-[260px] space-y-2 overflow-y-auto">
                  <div
                    v-for="task in bgTasksStore.tasks"
                    :key="task.id"
                    class="gs-tray space-y-2 p-3 text-xs"
                  >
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
                      <span class="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-secondary">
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

          <!-- SSE 连接健康微点（无框透明，390px 窄屏收至左侧抽屉底栏） -->
          <TooltipProvider :delay-duration="150">
            <TooltipRoot>
              <TooltipTrigger as-child>
                <span
                  class="hidden h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-surface-hover sm:inline-flex"
                  :aria-label="realtimeIndicator.label"
                  data-gs="topbar-sse-health"
                >
                  <span :class="realtimeIndicator.dotClass" />
                </span>
              </TooltipTrigger>
              <TooltipPortal>
                <TooltipContent
                  :side-offset="6"
                  class="gs-elev-2 z-[60] rounded-lg px-2.5 py-1 text-xs text-ink-primary"
                >
                  {{ realtimeIndicator.label }}
                </TooltipContent>
              </TooltipPortal>
            </TooltipRoot>
          </TooltipProvider>

          <!-- 站内通知铃铛（无框透明按钮） -->
          <button
            type="button"
            class="relative inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
            :aria-label="t('shell.topbar.notificationsAria')"
            data-gs="topbar-notifications-trigger"
            @click="openNotificationsDrawer"
          >
            <Bell class="h-4 w-4" :stroke-width="1.65" />
            <span
              v-if="unreadCount > 0"
              class="gs-tabular absolute top-0.5 right-0.5 inline-flex min-w-[15px] items-center justify-center rounded-full bg-danger-solid px-1 font-mono text-[10px] font-semibold leading-[15px] text-on-danger"
              data-gs="topbar-notifications-badge"
            >
              {{ unreadCount > 99 ? '99+' : unreadCount }}
            </span>
          </button>

          <!-- 中 / 英一键切换（无框透明按钮，390px 收至左侧抽屉底栏） -->
          <button
            type="button"
            class="hidden h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary sm:inline-flex"
            :aria-label="t('common.switchLocale')"
            data-gs="topbar-toggle-locale"
            @click="toggleLocale"
          >
            <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
            <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
          </button>

          <!-- 浅 / 深色一键切换（无框透明按钮，390px 收至左侧抽屉底栏） -->
          <button
            type="button"
            class="hidden h-8 w-8 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary sm:inline-flex"
            :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
            data-gs="topbar-toggle-theme"
            @click="toggleTheme"
          >
            <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
            <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
          </button>

          <!-- 账号头像下拉（极净无硬框） -->
          <DropdownMenuRoot>
            <DropdownMenuTrigger as-child>
              <button
                type="button"
                class="inline-flex h-8 items-center gap-1.5 rounded-full pl-1 pr-1.5 text-xs font-medium text-ink-primary transition-colors hover:bg-surface-hover"
                :aria-label="t('shell.topbar.accountMenuAria')"
                data-gs="topbar-account-trigger"
              >
                <span
                  class="flex h-6.5 w-6.5 items-center justify-center rounded-full bg-cta text-[11px] font-semibold text-cta-ink"
                >
                  {{ userInitial }}
                </span>
                <span class="hidden max-w-[96px] truncate xl:inline">{{ userDisplay }}</span>
                <ChevronDown class="h-3.5 w-3.5 text-ink-muted" :stroke-width="1.6" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent
                align="end"
                :side-offset="8"
                class="gs-elev-2 z-[60] min-w-[208px] rounded-xl p-1.5 animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none"
              >
                <div class="px-2.5 py-2">
                  <p class="truncate text-xs font-semibold text-ink-primary">{{ userDisplay }}</p>
                  <p v-if="userEmail" class="truncate text-[11px] text-ink-muted">{{ userEmail }}</p>
                  <span class="mt-1.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-brand-ink">
                    <span class="gs-dot gs-dot-brand" />
                    {{ userRoleLabel }}
                  </span>
                </div>
                <DropdownMenuSeparator class="my-1 h-px bg-border-subtle" />
                <DropdownMenuItem
                  class="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-ink-primary outline-none transition-colors data-[highlighted]:bg-surface-hover"
                  data-gs="topbar-menu-account"
                  @select="router.push(ROUTES.ACCOUNT)"
                >
                  <UserCog class="h-4 w-4 text-ink-muted" :stroke-width="1.6" />
                  <span>{{ t('shell.topbar.accountSettings') }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  class="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-cinnabar-accent outline-none transition-colors data-[highlighted]:bg-cinnabar-bg"
                  data-gs="topbar-menu-logout"
                  @select="requestLogout"
                >
                  <LogOut class="h-4 w-4" :stroke-width="1.6" />
                  <span>{{ t('shell.topbar.logout') }}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
        </div>
      </header>

      <!-- 主内容路由视口（移动端底部预留安全高度避免被底栏遮挡） -->
      <main
        class="flex-1 bg-canvas pb-[68px] md:pb-0"
        :class="bgTasksStore.activeTasks.length > 0 ? 'pb-[112px] md:pb-0' : ''"
      >
        <RouterView :key="sessionStore.sessionGeneration" />
      </main>
    </div>

    <!-- 390px 移动端后台长任务贴底通栏进度条 -->
    <div
      v-if="bgTasksStore.activeTasks.length > 0 && primaryBgTask"
      class="fixed inset-x-0 bottom-[56px] z-30 border-t border-border-tray-warm bg-tray-warm px-3.5 py-2 text-ink-primary sm:hidden"
      data-gs="bg-task-mobile-bar"
    >
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="flex min-w-0 items-center gap-2 font-medium">
          <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin text-brand-primary" :stroke-width="1.8" />
          <span class="truncate">{{ primaryBgTask.title }}</span>
        </span>
        <div class="flex shrink-0 items-center gap-2">
          <span v-if="primaryBgTask.progress !== null" class="gs-tabular font-mono text-[11px] text-ink-secondary">
            {{ Math.round(primaryBgTask.progress) }}%
          </span>
          <button
            type="button"
            class="text-[11px] font-semibold text-cinnabar-accent underline"
            @click="bgTasksStore.abortTask(primaryBgTask.id)"
          >
            {{ t('shell.bgTasks.stopWaiting') }}
          </button>
        </div>
      </div>
      <div
        v-if="primaryBgTask.progress !== null"
        class="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-surface-subtle"
      >
        <div
          class="h-full rounded-full bg-brand-vivid transition-[width] duration-200"
          :style="{ width: `${Math.min(100, Math.max(0, primaryBgTask.progress))}%` }"
        />
      </div>
    </div>

    <!-- 390px 移动端暖瓷毛玻璃固定底栏（严格消费 getMobileBottomNavItems，零横向溢出） -->
    <nav
      v-if="mobileBottomItems.length > 0"
      class="fixed inset-x-0 bottom-0 z-30 flex h-[56px] items-center justify-around border-t border-border-subtle bg-canvas/92 px-2 backdrop-blur-md md:hidden"
      aria-label="Mobile bottom navigation"
      data-gs="mobile-bottom-nav"
    >
      <RouterLink
        v-for="item in mobileBottomItems"
        :key="item.id"
        :to="item.to"
        class="flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg py-1 text-[11px] font-medium transition-colors"
        :class="
          isItemActive(item)
            ? 'font-semibold text-brand-ink'
            : 'text-ink-muted hover:text-ink-primary'
        "
        :data-gs="`mobile-${item.dataGs}`"
      >
        <GainosOpticalIcon :name="resolveOpticalIcon(item.id)" :size="18" />
        <span class="max-w-full truncate">{{ t(item.labelKey) }}</span>
      </RouterLink>
    </nav>

    <!-- 移动端左侧滑出导航抽屉（Reka UI Dialog 无障碍实现） -->
    <DialogRoot v-model:open="mobileDrawerOpen">
      <DialogPortal>
        <DialogOverlay class="fixed inset-0 z-50 bg-[var(--gs-bg-scrim)] backdrop-blur-[2px] md:hidden" />
        <DialogContent
          class="fixed inset-y-0 left-0 z-50 flex w-[272px] max-w-[85vw] flex-col border-r border-border-subtle bg-shell shadow-level-3 focus:outline-none md:hidden"
          data-gs="mobile-nav-drawer"
        >
          <header class="flex h-[54px] items-center justify-between border-b border-border-subtle px-4">
            <div>
              <DialogTitle class="sr-only">{{ t('shell.mobileNav.drawerTitle') }}</DialogTitle>
              <DialogDescription class="sr-only">{{ t('shell.mobileNav.drawerDesc') }}</DialogDescription>
              <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-6.5 w-auto dark:hidden" />
              <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-6.5 w-auto dark:block" />
            </div>
            <DialogClose
              class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
              :aria-label="t('common.close')"
            >
              <X class="h-4 w-4" :stroke-width="1.75" />
            </DialogClose>
          </header>

          <nav class="flex-1 overflow-y-auto px-3 py-3">
            <div
              v-for="(section, sIdx) in navSections"
              :key="section.id"
              :class="sIdx > 0 ? 'mt-3 border-t border-border-subtle pt-3' : ''"
            >
              <p class="mb-1 px-2.5 text-[11px] font-medium text-ink-muted">
                {{ t(section.labelKey) }}
              </p>
              <ul class="space-y-0.5">
                <li v-for="item in section.items" :key="item.id">
                  <RouterLink
                    :to="item.to"
                    class="relative flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors"
                    :class="
                      isItemActive(item)
                        ? 'gs-nav-active-warm pr-6'
                        : 'font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
                    "
                    :data-active="isItemActive(item) ? 'true' : undefined"
                    @click="mobileDrawerOpen = false"
                  >
                    <GainosOpticalIcon :name="resolveOpticalIcon(item.id)" :size="20" />
                    <span class="truncate">{{ t(item.labelKey) }}</span>
                  </RouterLink>
                </li>
              </ul>
            </div>
          </nav>

          <!-- 移动端抽屉底栏：收拢 SSE 健康态、语言与深浅主题切换 -->
          <footer class="shrink-0 space-y-2.5 border-t border-border-subtle px-3.5 py-3">
            <div class="flex items-center gap-2 text-xs text-ink-secondary" data-gs="mobile-drawer-sse-health">
              <span :class="realtimeIndicator.dotClass" />
              <span class="truncate">{{ realtimeIndicator.label }}</span>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <button
                type="button"
                class="inline-flex h-8.5 items-center justify-center gap-1.5 rounded-lg border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary hover:bg-surface-hover"
                data-gs="mobile-drawer-toggle-locale"
                @click="toggleLocale"
              >
                <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
                <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeFullEn') : t('common.localeFullZh') }}</span>
              </button>
              <button
                type="button"
                class="inline-flex h-8.5 items-center justify-center gap-1.5 rounded-lg border border-border-default bg-surface px-2.5 text-xs font-medium text-ink-primary hover:bg-surface-hover"
                data-gs="mobile-drawer-toggle-theme"
                @click="toggleTheme"
              >
                <Sun v-if="isDark" class="h-3.5 w-3.5" :stroke-width="1.6" />
                <Moon v-else class="h-3.5 w-3.5" :stroke-width="1.6" />
                <span>{{ isDark ? t('common.themeLight') : t('common.themeDark') }}</span>
              </button>
            </div>
          </footer>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>

    <!-- 站内通知右侧滑出抽屉（真实对接 /api/notifications 与已读/删除操作） -->
    <DialogRoot v-model:open="notificationsOpen">
      <DialogPortal>
        <DialogOverlay class="fixed inset-0 z-50 bg-[var(--gs-bg-scrim)] backdrop-blur-[2px]" />
        <DialogContent
          class="gs-drawer-surface fixed inset-y-0 right-0 z-50 flex w-full max-w-[420px] flex-col focus:outline-none"
          data-gs="notifications-drawer"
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
                v-if="unreadCount > 0"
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
                class="inline-flex h-7 w-7 items-center justify-center rounded-lg text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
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

            <div v-else-if="notificationsQuery.isError.value" class="gs-panel-cinnabar space-y-2.5 p-4 text-xs">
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
                class="rounded-xl p-3 transition-colors"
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

                  <div class="flex shrink-0 items-center gap-1">
                    <button
                      v-if="!item.readAt"
                      type="button"
                      class="inline-flex h-6 w-6 items-center justify-center rounded text-pine-accent hover:bg-surface-hover"
                      :title="t('shell.notifications.markRead')"
                      @click="markReadMutation.mutate(item.id)"
                    >
                      <Check class="h-3.5 w-3.5" :stroke-width="1.8" />
                    </button>
                    <button
                      type="button"
                      class="inline-flex h-6 w-6 items-center justify-center rounded text-ink-muted hover:bg-cinnabar-bg hover:text-cinnabar-accent"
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
        <DialogOverlay class="fixed inset-0 z-[70] bg-[var(--gs-bg-scrim)] backdrop-blur-[2px]" />
        <DialogContent
          class="gs-elev-3 fixed top-1/2 left-1/2 z-[70] w-[calc(100%-2rem)] max-w-[420px] -translate-x-1/2 -translate-y-1/2 rounded-2xl p-6 focus:outline-none"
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
      v-if="commandPaletteOpen"
      v-model:open="commandPaletteOpen"
      :session="routeSession"
    />
  </div>
</template>
