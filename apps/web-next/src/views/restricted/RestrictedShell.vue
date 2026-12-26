<script setup lang="ts">
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  Globe,
  Info,
  LogOut,
  Moon,
  Sparkles,
  Sun,
  UserCog,
} from '@lucide/vue';
import { useQueryClient } from '@tanstack/vue-query';
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { toast } from 'vue-sonner';
import { useI18n } from 'vue-i18n';
import { ApiError, notifyUnauthorized } from '@/api/http';
import { purgeDirectory } from '@/domains/settings/revoke-directory';
import { fetchSession, logout } from '@/api/domains/auth';
import { GainosOpticalIcon } from '@/assets/brand';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { useUiPrefsStore } from '@/stores/uiPrefs';

/**
 * 壳 ① identityOnly 受限企业安全轻壳：
 * - 0 业务 SSE 连接
 * - 严禁调用 GET /api/workspace/context
 * - 支持后台 3 分钟 / 切回前台节流（>=30s）探活 GET /api/auth/session 实现热升级与 disputed 降级
 */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const uiPrefs = useUiPrefsStore();

const isDark = computed(() => uiPrefs.theme === 'dark');
const canManageEmployees = computed(() => sessionStore.canManageEmployees);
const userEmail = computed(() => sessionStore.snapshot?.email ?? '');
const userInitial = computed(() => {
  const src = sessionStore.snapshot?.displayName || userEmail.value || 'U';
  return src.slice(0, 1).toUpperCase();
});

const upgradeAvailable = ref(false);
function downgradeNotice() {
  return sessionStore.sessionResource('restricted-downgrade', () => ref(false));
}
const disputedDowngraded = downgradeNotice();
const loggingOut = ref(false);

const probeFailed = ref(false);
let probeSeq = 0;
let lastProbeAt = 0;
let probeTimer: ReturnType<typeof setInterval> | null = null;

async function probeSession(force = false) {
  if (loggingOut.value) return;
  const now = Date.now();
  if (!force && now - lastProbeAt < 30_000) return;
  lastProbeAt = now;

  const generation = sessionStore.sessionGeneration;
  const seq = ++probeSeq;
  try {
    const fresh = await fetchSession(undefined, true);
    if (seq !== probeSeq || generation !== sessionStore.sessionGeneration) return;
    probeFailed.value = false;
    const wasManager = sessionStore.canManageEmployees;
    const nowIdentityOnly = fresh.workspace.identityOnly === true;
    const nowManager = fresh.workspace.canManageEmployees === true;

    if (wasManager && !nowManager) {
      await purgeDirectory(queryClient);
      if (seq !== probeSeq || generation !== sessionStore.sessionGeneration) return;
    }
    const resolvedEmail = fresh.user.email ?? userEmail.value;
    sessionStore.setSession({
      userId: fresh.user.id,
      email: resolvedEmail,
      displayName: resolvedEmail.split('@')[0] || resolvedEmail,
      workspaceId: fresh.workspace.id,
      companyId: null,
      role: fresh.workspace.role === 'admin' ? 'admin' : 'member',
      identityOnly: nowIdentityOnly,
      position: fresh.workspace.position ?? null,
      canManageEmployees: nowManager,
      purchaseMode: sessionStore.snapshot?.purchaseMode ?? 'modern',
    });

    if (!nowIdentityOnly) {
      await enterFullWorkbench();
      disputedDowngraded.value = false;
    } else if (wasManager && !nowManager) {
      // setSession clears old resources. Publish into the generation that will mount next.
      downgradeNotice().value = true;
      toast.warning(t('restricted.disputedDesc'));
      if (route.path === ROUTES.RESTRICTED_EMPLOYEES) {
        await router.replace(ROUTES.RESTRICTED_PROJECTS);
      }
    }
  } catch (error) {
    if (seq !== probeSeq || generation !== sessionStore.sessionGeneration) return;
    if (error instanceof ApiError && error.status === 401) {
      await notifyUnauthorized(error.code, true);
    } else if (error instanceof ApiError && error.status === 503) {
      sessionStore.setMaintenanceHold(error.retryAfterSeconds ?? 60);
    } else {
      probeFailed.value = true;
    }
  }
}

function handleVisibilityChange() {
  if (document.visibilityState === 'visible') {
    void probeSession(false);
  }
}

onMounted(() => {
  lastProbeAt = Date.now();
  probeTimer = setInterval(() => {
    void probeSession(true);
  }, 180_000);
  document.addEventListener('visibilitychange', handleVisibilityChange);
});

onUnmounted(() => {
  ++probeSeq;
  if (probeTimer) clearInterval(probeTimer);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
});

async function enterFullWorkbench() {
  queryClient.clear();
  await router.replace(ROUTES.TODAY);
}

async function toggleLocale() {
  const next = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  uiPrefs.setLocale(next);
  await loadLocaleMessages(next);
}

function toggleTheme() {
  uiPrefs.setTheme(isDark.value ? 'light' : 'dark');
}

async function handleLogout() {
  if (loggingOut.value) return;
  ++probeSeq;
  loggingOut.value = true;
  const generation = sessionStore.sessionGeneration;
  try {
    await logout(sessionStore.snapshot?.userId, () => generation === sessionStore.sessionGeneration);
  } catch {
    // 登出接口异常仍强制清理本地会话
  } finally {
    loggingOut.value = false;
    if (generation === sessionStore.sessionGeneration) {
      sessionStore.clearSession();
      await router.replace(`${ROUTES.LOGIN}?reason=logged_out`);
    }
  }
}

const isProjectsActive = computed(() => route.path.startsWith(ROUTES.RESTRICTED_PROJECTS));
const isEmployeesActive = computed(() => route.path.startsWith(ROUTES.RESTRICTED_EMPLOYEES));
</script>

<template>
  <div class="flex min-h-screen flex-col bg-canvas text-ink-primary">
    <!-- 54px 受限安全轻壳暖瓷毛玻璃顶栏 -->
    <header
      class="sticky top-0 z-30 flex h-[54px] items-center justify-between gap-3 border-b border-border-subtle bg-shell/90 px-4 backdrop-blur-md sm:px-6"
      data-gs="restricted-topbar"
    >
      <div class="flex min-w-0 items-center gap-3 sm:gap-5">
        <RouterLink
          :to="ROUTES.RESTRICTED_PROJECTS"
          class="inline-flex shrink-0 items-center gap-2"
          data-gs="restricted-logo"
        >
          <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-6.5 w-auto dark:hidden" />
          <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-6.5 w-auto dark:block" />
        </RouterLink>

        <span
          class="gs-triad-amber hidden items-center gap-1.5 px-2.5 py-0.5 text-xs sm:inline-flex"
          data-gs="restricted-seal-badge"
        >
          <GainosOpticalIcon name="shield" :size="14" />
          <span>{{ t('restricted.badge') }}</span>
        </span>

        <!-- 顶栏简洁双标签（仅 canManageEmployees=true 渲染员工管理） -->
        <nav class="hidden items-center gap-1 md:flex" aria-label="Restricted navigation">
          <RouterLink
            :to="ROUTES.RESTRICTED_PROJECTS"
            data-gs="nav-restricted-projects"
            class="inline-flex h-8.5 items-center gap-2 rounded-lg px-3 text-[13px] transition-colors"
            :class="
              isProjectsActive
                ? 'bg-surface-active font-semibold text-brand-ink'
                : 'font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
            "
          >
            <GainosOpticalIcon name="quotes" :size="18" />
            <span>{{ t('nav.items.restrictedProjects') }}</span>
          </RouterLink>

          <RouterLink
            v-if="canManageEmployees"
            :to="ROUTES.RESTRICTED_EMPLOYEES"
            data-gs="nav-restricted-employees"
            class="inline-flex h-8.5 items-center gap-2 rounded-lg px-3 text-[13px] transition-colors"
            :class="
              isEmployeesActive
                ? 'bg-surface-active font-semibold text-brand-ink'
                : 'font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
            "
          >
            <GainosOpticalIcon name="contacts" :size="18" />
            <span>{{ t('nav.items.restrictedEmployees') }}</span>
          </RouterLink>
        </nav>
      </div>

      <!-- 右侧：极净无框透明语言 / 主题 / 账号菜单（仅改密与登出） -->
      <div class="flex shrink-0 items-center gap-1">
        <button
          type="button"
          class="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
          :aria-label="t('common.switchLocale')"
          data-gs="restricted-toggle-locale"
          @click="toggleLocale"
        >
          <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
          <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
        </button>

        <button
          type="button"
          class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
          :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
          data-gs="restricted-toggle-theme"
          @click="toggleTheme"
        >
          <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
          <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
        </button>

        <DropdownMenuRoot>
          <DropdownMenuTrigger as-child>
            <button
              type="button"
              class="inline-flex h-8 items-center gap-1.5 rounded-full pl-1 pr-2 text-xs font-medium text-ink-primary transition-colors hover:bg-surface-hover"
              :aria-label="t('shell.topbar.accountMenuAria')"
              data-gs="restricted-account-trigger"
            >
              <span
                class="flex h-6.5 w-6.5 items-center justify-center rounded-full bg-cta text-[11px] font-semibold text-cta-ink"
              >
                {{ userInitial }}
              </span>
              <span class="hidden max-w-[140px] truncate sm:inline">{{ userEmail }}</span>
              <ChevronDown class="h-3.5 w-3.5 text-ink-muted" :stroke-width="1.6" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent
              align="end"
              :side-offset="6"
              class="gs-elev-2 z-[60] min-w-[188px] rounded-xl p-1.5"
            >
              <div v-if="userEmail" class="px-2.5 py-1.5 text-xs text-ink-muted">
                <p class="truncate font-medium text-ink-primary">{{ userEmail }}</p>
              </div>
              <DropdownMenuSeparator class="my-1 h-px bg-border-subtle" />
              <DropdownMenuItem
                class="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-ink-primary outline-none data-[highlighted]:bg-surface-hover"
                data-gs="restricted-menu-account"
                @select="router.push('/restricted/account')"
              >
                <UserCog class="h-4 w-4 text-ink-secondary" :stroke-width="1.6" />
                <span>{{ t('shell.topbar.accountSettings') }}</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                class="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-cinnabar-accent outline-none data-[highlighted]:bg-cinnabar-bg"
                data-gs="restricted-menu-logout"
                @select="handleLogout"
              >
                <LogOut class="h-4 w-4" :stroke-width="1.6" />
                <span>{{ t('shell.topbar.logout') }}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenuRoot>
      </div>
    </header>

    <!-- 移动端快捷双标签栏 -->
    <nav
      class="flex items-center gap-1.5 border-b border-border-subtle bg-shell px-4 py-2 md:hidden"
      aria-label="Restricted mobile navigation"
    >
      <RouterLink
        :to="ROUTES.RESTRICTED_PROJECTS"
        class="inline-flex h-8.5 flex-1 items-center justify-center gap-1.5 rounded-lg border text-xs font-medium"
        :class="
          isProjectsActive
            ? 'border-brand-border bg-surface-active font-semibold text-brand-ink'
            : 'border-border-subtle bg-surface text-ink-secondary'
        "
      >
        <GainosOpticalIcon name="quotes" :size="16" />
        <span>{{ t('nav.items.restrictedProjects') }}</span>
      </RouterLink>

      <RouterLink
        v-if="canManageEmployees"
        :to="ROUTES.RESTRICTED_EMPLOYEES"
        class="inline-flex h-8.5 flex-1 items-center justify-center gap-1.5 rounded-lg border text-xs font-medium"
        :class="
          isEmployeesActive
            ? 'border-brand-border bg-surface-active font-semibold text-brand-ink'
            : 'border-border-subtle bg-surface text-ink-secondary'
        "
      >
        <GainosOpticalIcon name="contacts" :size="16" />
        <span>{{ t('nav.items.restrictedEmployees') }}</span>
      </RouterLink>
    </nav>

    <!-- 主内容区（max-w: 1120px 居中） -->
    <main class="mx-auto w-full max-w-[1120px] flex-1 space-y-5 px-4 py-5 sm:px-6">
      <div v-if="probeFailed" role="status" class="gs-panel-brass p-3">
        {{ t('common.probeFailed') }}
        <button type="button" class="underline" @click="probeSession(true)">{{ t('common.retry') }}</button>
      </div>
      <!-- 热升级横幅 -->
      <div
        v-if="upgradeAvailable"
        role="status"
        class="gs-panel-pine flex flex-wrap items-center justify-between gap-3 px-4 py-3"
        data-gs="restricted-upgrade-banner"
      >
        <div class="flex items-start gap-2.5 text-[13px]">
          <Sparkles class="mt-0.5 h-4 w-4 shrink-0 text-pine-accent" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('restricted.upgradeBannerTitle') }}</p>
            <p class="mt-0.5 opacity-90">{{ t('restricted.upgradeBannerDesc') }}</p>
          </div>
        </div>
        <button
          type="button"
          class="gs-pressable inline-flex h-8.5 items-center gap-1.5 rounded-lg bg-cta px-3.5 text-xs font-medium text-cta-ink shadow-cta hover:bg-cta-hover"
          data-gs="restricted-enter-workbench"
          @click="enterFullWorkbench"
        >
          <span>{{ t('restricted.upgradeBannerAction') }}</span>
          <ArrowRight class="h-3.5 w-3.5" :stroke-width="1.75" />
        </button>
      </div>

      <!-- disputed 降级横幅 -->
      <div
        v-else-if="disputedDowngraded"
        role="alert"
        class="gs-panel-brass flex items-start gap-2.5 px-4 py-3 text-[13px]"
        data-gs="restricted-disputed-banner"
      >
        <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
        <div>
          <p class="font-semibold">{{ t('restricted.disputedTitle') }}</p>
          <p class="mt-0.5 opacity-90">{{ t('restricted.disputedDesc') }}</p>
        </div>
        <button type="button" class="ml-auto shrink-0 underline" @click="disputedDowngraded = false">
          {{ t('common.close') }}
        </button>
      </div>

      <!-- 默认身份先行模式说明条 -->
      <div
        v-else
        class="gs-warm-tray flex items-start gap-2.5 px-4 py-3 text-[13px]"
        data-gs="restricted-info-banner"
      >
        <Info class="mt-0.5 h-4 w-4 shrink-0 text-brand-primary" :stroke-width="1.75" />
        <div>
          <p class="font-semibold text-ink-primary">{{ t('restricted.bannerTitle') }}</p>
          <p class="mt-0.5 text-ink-secondary">{{ t('restricted.bannerDesc') }}</p>
        </div>
      </div>

      <RouterView :key="sessionStore.sessionGeneration" />
    </main>
  </div>
</template>
