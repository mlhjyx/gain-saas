<script setup lang="ts">
import {
  AlertTriangle,
  Building2,
  Copy,
  Eye,
  EyeOff,
  Globe,
  Layers,
  Loader2,
  LogOut,
  Moon,
  ShieldAlert,
  ShieldCheck,
  Sun,
  X,
} from '@lucide/vue';
import { defineAsyncComponent, computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import {
  getOpsSession,
  OpsApiError,
  opsLogin,
  opsLogout,
  type OpsUserView,
} from '@/api/domains/ops';
import { toast, UiBadge, UiButton } from '@/components/ui';
import { i18n, loadLocaleMessages } from '@/i18n';
import { ROUTES } from '@/router/navigation';
import { useUiPrefsStore, type SupportedLocale } from '@/stores/uiPrefs';
import { copyText } from '@/utils/clipboard';
const OpsDispatchReviewPane = defineAsyncComponent(() => import('./OpsDispatchReviewPane.vue'));
const OpsQuarantinePane = defineAsyncComponent(() => import('./OpsQuarantinePane.vue'));
const OpsWorkspacesPane = defineAsyncComponent(() => import('./OpsWorkspacesPane.vue'));

/**
 * 壳 ③ 物理独立内部运营域（/ops/login & /ops/dispatch-review）：
 * - 严禁引用任何租户业务组件、租户 Store（session/realtime/bgTasks）或租户 API；
 * - 唯一 API 通道为 `@/api/domains/ops`（独立走 saas_ops_session Cookie）；
 * - 任意子面板 401 均由本壳局部接管，绝不污染租户壳 ② `sessionStore`。
 */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const uiPrefs = useUiPrefsStore();
const isDark = computed(() => uiPrefs.theme === 'dark');

type OpsTabKey = 'dispatch' | 'quarantine' | 'workspaces';

const loadedOpsLocales = new Set<SupportedLocale>();

async function ensureOpsDeskLocale(locale: SupportedLocale): Promise<void> {
  if (loadedOpsLocales.has(locale)) return;
  const messages =
    locale === 'en-US'
      ? (await import('@/i18n/modules/ops-en')).opsEn
      : (await import('@/i18n/modules/ops-zh')).opsZh;
  i18n.global.mergeLocaleMessage(locale, messages);
  loadedOpsLocales.add(locale);
}

function normalizeTab(raw: unknown): OpsTabKey {
  if (raw === 'quarantine' || raw === 'workspaces' || raw === 'dispatch') return raw;
  return 'dispatch';
}

const opsUser = ref<OpsUserView | null>(null);
const checkingSession = ref(true);
const localeReady = ref(false);

// ── 登录表单状态 ──
const email = ref('');
const password = ref('');
const showPassword = ref(false);
const loginBusy = ref(false);
const loginError = ref('');

// ── 运营台工作区页签与共享工作空间 UUID 上下文 ──
const activeTab = ref<OpsTabKey>(normalizeTab(route.query.tab));
const selectedWorkspaceId = ref(
  typeof route.query.workspaceId === 'string' ? route.query.workspaceId.trim() : '',
);

const emailSchema = z.email();
const uuidSchema = z.uuid();

watch(
  () => [route.query.tab, route.query.workspaceId] as const,
  ([rawTab, rawWid]) => {
    const nextTab = normalizeTab(rawTab);
    if (nextTab !== activeTab.value) activeTab.value = nextTab;
    const nextWid = typeof rawWid === 'string' ? rawWid.trim() : '';
    if (nextWid !== selectedWorkspaceId.value) selectedWorkspaceId.value = nextWid;
  },
);

function syncUrlQuery(tab: OpsTabKey, wid: string) {
  if (route.path === ROUTES.OPS_LOGIN) return;
  const nextQuery: Record<string, string> = {};
  if (tab !== 'dispatch') nextQuery.tab = tab;
  const trimmedWid = wid.trim();
  if (trimmedWid) nextQuery.workspaceId = trimmedWid;
  const curTab = typeof route.query.tab === 'string' ? route.query.tab : '';
  const curWid = typeof route.query.workspaceId === 'string' ? route.query.workspaceId : '';
  if ((nextQuery.tab ?? '') === curTab && (nextQuery.workspaceId ?? '') === curWid) return;
  void router.replace({ path: ROUTES.OPS_DISPATCH_REVIEW, query: nextQuery });
}

function switchTab(nextTab: OpsTabKey) {
  activeTab.value = nextTab;
  syncUrlQuery(nextTab, selectedWorkspaceId.value);
}

function updateWorkspaceContext(wid: string) {
  const trimmed = wid.trim();
  selectedWorkspaceId.value = trimmed;
  syncUrlQuery(activeTab.value, trimmed);
}

function handleSelectWorkspaceFromList(payload: { workspaceId: string; targetTab?: 'dispatch' | 'quarantine' }) {
  selectedWorkspaceId.value = payload.workspaceId.trim();
  const nextTab = payload.targetTab ?? activeTab.value;
  activeTab.value = nextTab;
  syncUrlQuery(nextTab, selectedWorkspaceId.value);
}

function clearWorkspaceContext() {
  selectedWorkspaceId.value = '';
  syncUrlQuery(activeTab.value, '');
}

async function copyWorkspaceContext() {
  if (!selectedWorkspaceId.value) return;
  const ok = await copyText(selectedWorkspaceId.value);
  if (ok) toast.success(t('opsDesk.contextBar.copied'));
  else toast.error(t('opsDesk.common.copyFailed'));
}

async function showOpsLogin() {
  opsUser.value = null;
  if (!route.path.startsWith(ROUTES.OPS_ROOT + '/') || route.path === ROUTES.OPS_LOGIN) return;
  await router.replace({
    path: ROUTES.OPS_LOGIN,
    query: route.fullPath ? { next: route.fullPath } : undefined,
  });
}

async function hydrateOpsSession() {
  checkingSession.value = true;
  try {
    const res = await getOpsSession();
    if (res?.user?.email) {
      opsUser.value = res.user;
      if (route.path === ROUTES.OPS_LOGIN) {
        await router.replace({
          path: ROUTES.OPS_DISPATCH_REVIEW,
          query: route.query,
        });
      }
    } else {
      await showOpsLogin();
    }
  } catch (err) {
    if (err instanceof OpsApiError && (err.status === 401 || err.code === 'OPS_AUTH_REQUIRED')) {
      await showOpsLogin();
    } else {
      opsUser.value = null;
    }
  } finally {
    checkingSession.value = false;
  }
}

onMounted(async () => {
  await ensureOpsDeskLocale(uiPrefs.locale);
  localeReady.value = true;
  await hydrateOpsSession();
});

async function handleOpsLogin() {
  if (loginBusy.value) return;
  loginError.value = '';

  const trimmedEmail = email.value.trim();
  if (!emailSchema.safeParse(trimmedEmail).success) {
    loginError.value = t('ops.login.validationEmail');
    return;
  }
  if (!password.value) {
    loginError.value = t('ops.login.validationPassword');
    return;
  }

  loginBusy.value = true;
  try {
    const res = await opsLogin({ email: trimmedEmail, password: password.value });
    opsUser.value = res?.user ?? { id: '', email: trimmedEmail };
    password.value = '';
    await router.replace(ROUTES.OPS_DISPATCH_REVIEW);
  } catch (err) {
    if (err instanceof OpsApiError) {
      if (err.status === 429) {
        loginError.value = t('ops.login.rateLimited');
      } else if (err.status === 401 || err.code === 'OPS_BAD_CREDENTIALS') {
        loginError.value = t('ops.login.badCredentials');
      } else if (err.isNetwork) {
        loginError.value = t('common.networkError');
      } else {
        loginError.value = err.message || t('common.unknownError');
      }
    } else {
      loginError.value = t('common.networkError');
    }
  } finally {
    loginBusy.value = false;
  }
}

async function handleOpsLogout() {
  try {
    await opsLogout();
  } catch {
    // 忽略异常强制退出
  } finally {
    opsUser.value = null;
    selectedWorkspaceId.value = '';
    activeTab.value = 'dispatch';
    await router.replace(ROUTES.OPS_LOGIN);
  }
}

async function handleSessionExpired() {
  if (!opsUser.value) return;
  opsUser.value = null;
  loginError.value = t('ops.dispatchReview.sessionExpired');
  await router.replace(ROUTES.OPS_LOGIN);
}

async function toggleLocale() {
  const next: SupportedLocale = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  uiPrefs.setLocale(next, false);
  await Promise.all([loadLocaleMessages(next), ensureOpsDeskLocale(next)]);
}

function toggleTheme() {
  uiPrefs.setTheme(isDark.value ? 'light' : 'dark', false);
}

const isWorkspaceView = computed(() => Boolean(opsUser.value) && route.path !== ROUTES.OPS_LOGIN);
const hasValidWorkspaceContext = computed(() =>
  uuidSchema.safeParse(selectedWorkspaceId.value.trim()).success,
);
</script>

<template>
  <div class="gs-cotton-shell gs-blueprint-grid flex min-h-screen flex-col" data-gs="ops-shell">
    <!-- 独立暖瓷玻璃顶栏（零租户侧栏，物理隔离） -->
    <header class="gs-glass sticky top-0 z-30 flex min-h-[56px] flex-wrap items-center justify-between gap-3 border-x-0 border-t-0 px-4 py-2 sm:px-6">
      <div class="flex items-center gap-3">
        <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-7 w-auto dark:hidden" />
        <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-7 w-auto dark:block" />
        <span class="gs-badge gs-badge-cinnabar hidden sm:inline-flex" data-gs="ops-isolation-badge">
          <ShieldCheck class="size-3.5" :stroke-width="1.75" />
          <span>{{ t('ops.badge') }}</span>
        </span>
      </div>

      <!-- 已登录后：3 大工作区独立顶栏导航 -->
      <nav
        v-if="isWorkspaceView && localeReady"
        class="order-3 flex w-full items-center gap-1 rounded-sm border border-border-subtle bg-surface-subtle p-1 md:order-2 md:w-auto"
        data-gs="ops-nav-tabs"
      >
        <button
          type="button"
          data-gs="ops-tab-dispatch"
          class="inline-flex h-7.5 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xs px-3 text-xs font-medium transition-colors md:flex-none"
          :class="activeTab === 'dispatch' ? 'bg-surface font-semibold text-ink-primary shadow-warm-sm' : 'text-ink-secondary hover:text-ink-primary'"
          @click="switchTab('dispatch')"
        >
          <ShieldCheck class="size-3.5" :stroke-width="1.7" />
          <span>{{ t('opsDesk.tabs.dispatch') }}</span>
        </button>

        <button
          type="button"
          data-gs="ops-tab-quarantine"
          class="inline-flex h-7.5 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xs px-3 text-xs font-medium transition-colors md:flex-none"
          :class="activeTab === 'quarantine' ? 'bg-surface font-semibold text-ink-primary shadow-warm-sm' : 'text-ink-secondary hover:text-ink-primary'"
          @click="switchTab('quarantine')"
        >
          <Layers class="size-3.5" :stroke-width="1.7" />
          <span>{{ t('opsDesk.tabs.quarantine') }}</span>
        </button>

        <button
          type="button"
          data-gs="ops-tab-workspaces"
          class="inline-flex h-7.5 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xs px-3 text-xs font-medium transition-colors md:flex-none"
          :class="activeTab === 'workspaces' ? 'bg-surface font-semibold text-ink-primary shadow-warm-sm' : 'text-ink-secondary hover:text-ink-primary'"
          @click="switchTab('workspaces')"
        >
          <Building2 class="size-3.5" :stroke-width="1.7" />
          <span>{{ t('opsDesk.tabs.workspaces') }}</span>
        </button>
      </nav>

      <div class="order-2 flex items-center gap-1.5 md:order-3">
        <span v-if="opsUser" class="gs-badge gs-badge-neutral hidden font-mono lg:inline-flex">
          {{ opsUser.email }}
        </span>

        <button
          type="button"
          class="inline-flex h-8 cursor-pointer items-center gap-1 rounded-sm border border-border-subtle bg-surface px-2.5 text-xs font-medium text-ink-secondary hover:border-border-strong hover:text-ink-primary"
          @click="toggleLocale"
        >
          <Globe class="size-3.5" :stroke-width="1.6" />
          <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
        </button>

        <button
          type="button"
          class="inline-flex size-8 cursor-pointer items-center justify-center rounded-sm border border-border-subtle bg-surface text-ink-secondary hover:border-border-strong hover:text-ink-primary"
          @click="toggleTheme"
        >
          <Sun v-if="isDark" class="size-4" :stroke-width="1.6" />
          <Moon v-else class="size-4" :stroke-width="1.6" />
        </button>

        <button
          v-if="opsUser"
          type="button"
          data-gs="ops-logout-btn"
          class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-sm border border-cinnabar-border bg-cinnabar-bg px-3 text-xs font-medium text-cinnabar-ink hover:opacity-90"
          @click="handleOpsLogout"
        >
          <LogOut class="size-3.5" :stroke-width="1.7" />
          <span>{{ t('ops.dispatchReview.logout') }}</span>
        </button>
      </div>
    </header>

    <!-- 校验中 -->
    <main v-if="checkingSession || !localeReady" class="flex flex-1 items-center justify-center p-6">
      <div class="flex items-center gap-2 text-sm text-ink-secondary">
        <Loader2 class="size-4 animate-spin text-brand-primary" :stroke-width="1.75" />
        <span>{{ t('common.loading') }}</span>
      </div>
    </main>

    <!-- /ops/login：高辨识度物理隔离登录页 -->
    <main
      v-else-if="!isWorkspaceView"
      class="mx-auto my-auto w-full max-w-[440px] px-4 py-10"
      data-gs="ops-login-view"
    >
      <section class="gs-card p-6 sm:p-7">
        <div class="mb-3 inline-flex items-center gap-1.5 rounded-xs border border-cinnabar-border bg-cinnabar-bg px-2.5 py-1 text-[11px] font-semibold text-cinnabar-ink">
          <ShieldCheck class="size-3.5" :stroke-width="1.8" />
          <span>{{ t('ops.badge') }}</span>
        </div>

        <h1 class="font-display text-xl font-semibold tracking-[-0.02em] text-ink-primary">
          {{ t('ops.login.title') }}
        </h1>
        <p class="mt-1.5 text-xs leading-[1.55] text-ink-secondary">
          {{ t('ops.login.subtitle') }}
        </p>

        <div class="gs-panel-brass mt-4 flex items-start gap-2 px-3 py-2 text-xs">
          <AlertTriangle class="mt-0.5 size-3.5 shrink-0 text-brass-accent" :stroke-width="1.75" />
          <span>{{ t('ops.isolationNotice') }}</span>
        </div>

        <form class="mt-5 space-y-4" novalidate @submit.prevent="handleOpsLogin">
          <div v-if="loginError" role="alert" class="gs-panel-cinnabar flex items-start gap-2 px-3 py-2.5 text-xs">
            <ShieldAlert class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
            <span>{{ loginError }}</span>
          </div>

          <div class="space-y-1.5">
            <label for="ops-email" class="block text-xs font-medium text-ink-primary">
              {{ t('ops.login.emailLabel') }}
            </label>
            <input
              id="ops-email"
              v-model="email"
              type="email"
              autocomplete="username"
              :placeholder="t('ops.login.emailPlaceholder')"
              data-gs="ops-email"
              class="h-10 w-full rounded-sm border border-border-default bg-surface px-3.5 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none focus-visible:shadow-[0_0_0_3.5px_var(--gs-focus-ring-halo)]"
            />
          </div>

          <div class="space-y-1.5">
            <label for="ops-password" class="block text-xs font-medium text-ink-primary">
              {{ t('ops.login.passwordLabel') }}
            </label>
            <div class="relative">
              <input
                id="ops-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="current-password"
                :placeholder="t('ops.login.passwordPlaceholder')"
                data-gs="ops-password"
                class="h-10 w-full rounded-sm border border-border-default bg-surface pl-3.5 pr-10 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none focus-visible:shadow-[0_0_0_3.5px_var(--gs-focus-ring-halo)]"
              />
              <button
                type="button"
                class="absolute top-1/2 right-1.5 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-ink-muted hover:text-ink-primary"
                @click="showPassword = !showPassword"
              >
                <EyeOff v-if="showPassword" class="size-4" :stroke-width="1.6" />
                <Eye v-else class="size-4" :stroke-width="1.6" />
              </button>
            </div>
          </div>

          <UiButton
            type="submit"
            size="md"
            :loading="loginBusy"
            class="w-full"
            data-gs="ops-login-submit"
          >
            <span>{{ loginBusy ? t('ops.login.submitting') : t('ops.login.submit') }}</span>
          </UiButton>
        </form>
      </section>
    </main>

    <!-- /ops/dispatch-review：物理独立内部运营工作台（3 大业务面板） -->
    <main v-else class="mx-auto w-full max-w-[1220px] flex-1 space-y-5 px-4 py-6 sm:px-6" data-gs="ops-dispatch-view">
      <!-- 共享单工作空间 UUID 上下文快捷条 -->
      <div
        class="gs-card flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
        data-gs="ops-workspace-context-bar"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span class="font-medium text-ink-secondary">{{ t('opsDesk.contextBar.label') }}:</span>
          <template v-if="selectedWorkspaceId">
            <UiBadge :tone="hasValidWorkspaceContext ? 'info' : 'warning'" class="font-mono">
              {{ selectedWorkspaceId }}
            </UiBadge>
            <button
              type="button"
              class="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
              :title="t('opsDesk.contextBar.copyId')"
              @click="copyWorkspaceContext"
            >
              <Copy class="size-3.5" :stroke-width="1.65" />
            </button>
            <button
              type="button"
              class="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-ink-muted hover:bg-surface-hover hover:text-cinnabar-accent"
              :title="t('opsDesk.contextBar.clear')"
              @click="clearWorkspaceContext"
            >
              <X class="size-3.5" :stroke-width="1.75" />
            </button>
          </template>
          <span v-else class="text-ink-muted">{{ t('opsDesk.contextBar.empty') }}</span>
        </div>

        <div v-if="hasValidWorkspaceContext" class="flex items-center gap-1.5">
          <UiButton
            v-if="activeTab !== 'dispatch'"
            variant="outline"
            size="xs"
            @click="switchTab('dispatch')"
          >
            {{ t('opsDesk.contextBar.goDispatch') }}
          </UiButton>
          <UiButton
            v-if="activeTab !== 'quarantine'"
            variant="outline"
            size="xs"
            @click="switchTab('quarantine')"
          >
            {{ t('opsDesk.contextBar.goQuarantine') }}
          </UiButton>
        </div>
      </div>

      <!-- 3 大运营面板 -->
      <OpsDispatchReviewPane
        v-if="activeTab === 'dispatch'"
        :workspace-id="selectedWorkspaceId"
        @update:workspace-id="updateWorkspaceContext"
        @session-expired="handleSessionExpired"
      />

      <OpsQuarantinePane
        v-else-if="activeTab === 'quarantine'"
        :workspace-id="selectedWorkspaceId"
        @update:workspace-id="updateWorkspaceContext"
        @session-expired="handleSessionExpired"
      />

      <OpsWorkspacesPane
        v-else
        :selected-workspace-id="selectedWorkspaceId"
        @select-workspace="handleSelectWorkspaceFromList"
        @session-expired="handleSessionExpired"
      />
    </main>
  </div>
</template>
