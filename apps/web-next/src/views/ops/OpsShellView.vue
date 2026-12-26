<script setup lang="ts">
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  LogOut,
  Moon,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sun,
} from '@lucide/vue';
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES } from '@/router/navigation';
import { useUiPrefsStore } from '@/stores/uiPrefs';

/**
 * 壳 ③ 物理独立内部运营域（/ops/login & /ops/dispatch-review）：
 * - 严禁引用任何租户业务组件、租户 Store（session/realtime/bgTasks）或租户 API；
 * - 独立走 saas_ops_session Cookie（/api/ops/auth/* 与 /api/ops/workspaces/:wid/dispatch-reviews）。
 */
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const uiPrefs = useUiPrefsStore();
const isDark = computed(() => uiPrefs.theme === 'dark');

interface OpsUser {
  id: string;
  email: string;
}

interface DispatchReviewRow {
  taskRunId: string;
  reason: string | null;
  claimedBy: string | null;
  memberLeft: boolean;
  canAbandon: boolean;
  run: {
    taskId: string;
    dispatchState: string | null;
    checkCount: number;
    misses: number;
    dispatchError: string | null;
    dispatchVersion: number;
  };
}

const opsUser = ref<OpsUser | null>(null);
const checkingSession = ref(true);

// ── 登录状态 ──
const email = ref('');
const password = ref('');
const showPassword = ref(false);
const loginBusy = ref(false);
const loginError = ref('');

// ── Dispatch Review 查询状态 ──
const workspaceId = ref(
  typeof route.query.workspaceId === 'string' ? route.query.workspaceId.trim() : '',
);
const reviewView = ref<'open' | 'abandoned'>('open');
const querying = ref(false);
const queryError = ref('');
const hasQueried = ref(false);
const rows = ref<DispatchReviewRow[]>([]);

const emailSchema = z.email();
const uuidSchema = z.uuid();

async function opsFetch<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: T | null }> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text().catch(() => '');
  let body: T | null = null;
  if (text) {
    try {
      body = JSON.parse(text) as T;
    } catch {
      body = null;
    }
  }
  return { ok: res.ok, status: res.status, body };
}

async function hydrateOpsSession() {
  checkingSession.value = true;
  try {
    const res = await opsFetch<{ data?: { user?: OpsUser } }>('/api/ops/auth/session');
    if (res.ok && res.body?.data?.user) {
      opsUser.value = res.body.data.user;
      if (route.path === ROUTES.OPS_LOGIN) {
        await router.replace(ROUTES.OPS_DISPATCH_REVIEW);
      }
    } else {
      opsUser.value = null;
    }
  } catch {
    opsUser.value = null;
  } finally {
    checkingSession.value = false;
  }
}

onMounted(() => {
  void hydrateOpsSession();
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
    const res = await opsFetch<{ data?: { user?: OpsUser }; error?: { code?: string; message?: string } }>(
      '/api/ops/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email: trimmedEmail, password: password.value }),
      },
    );

    if (!res.ok) {
      if (res.status === 429) {
        loginError.value = t('ops.login.rateLimited');
      } else if (res.status === 401 || res.body?.error?.code === 'OPS_BAD_CREDENTIALS') {
        loginError.value = t('ops.login.badCredentials');
      } else {
        loginError.value = res.body?.error?.message || t('common.unknownError');
      }
      return;
    }

    opsUser.value = res.body?.data?.user ?? { id: '', email: trimmedEmail };
    password.value = '';
    await router.replace(ROUTES.OPS_DISPATCH_REVIEW);
  } catch {
    loginError.value = t('common.networkError');
  } finally {
    loginBusy.value = false;
  }
}

async function handleOpsLogout() {
  try {
    await opsFetch('/api/ops/auth/logout', { method: 'POST', body: '{}' });
  } catch {
    // 忽略异常强制退出
  } finally {
    opsUser.value = null;
    rows.value = [];
    hasQueried.value = false;
    await router.replace(ROUTES.OPS_LOGIN);
  }
}

async function loadDispatchReviews() {
  if (querying.value) return;
  queryError.value = '';
  const wid = workspaceId.value.trim();
  if (!uuidSchema.safeParse(wid).success) {
    queryError.value = t('ops.dispatchReview.validationUuid');
    return;
  }

  querying.value = true;
  try {
    const res = await opsFetch<{ data?: DispatchReviewRow[]; error?: { message?: string } }>(
      `/api/ops/workspaces/${encodeURIComponent(wid)}/dispatch-reviews?view=${encodeURIComponent(reviewView.value)}`,
    );
    if (res.status === 401) {
      opsUser.value = null;
      loginError.value = t('ops.dispatchReview.sessionExpired');
      await router.replace(ROUTES.OPS_LOGIN);
      return;
    }
    if (!res.ok) {
      queryError.value = res.body?.error?.message || t('ops.dispatchReview.loadError');
      return;
    }
    rows.value = Array.isArray(res.body?.data) ? res.body.data : [];
    hasQueried.value = true;
  } catch {
    queryError.value = t('common.networkError');
  } finally {
    querying.value = false;
  }
}

async function toggleLocale() {
  const next = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  uiPrefs.setLocale(next);
  await loadLocaleMessages(next);
}

function toggleTheme() {
  uiPrefs.setTheme(isDark.value ? 'light' : 'dark');
}

const isDispatchView = computed(() => Boolean(opsUser.value) && route.path !== ROUTES.OPS_LOGIN);
</script>

<template>
  <div class="gs-cotton-shell gs-blueprint-grid flex min-h-screen flex-col" data-gs="ops-shell">
    <!-- 独立暖瓷玻璃顶栏 -->
    <header class="gs-glass flex h-[54px] items-center justify-between gap-3 border-x-0 border-t-0 px-4 sm:px-6">
      <div class="flex items-center gap-3">
        <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-7 w-auto dark:hidden" />
        <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-7 w-auto dark:block" />
        <span class="gs-badge gs-badge-cinnabar hidden sm:inline-flex" data-gs="ops-isolation-badge">
          <ShieldCheck class="h-3.5 w-3.5" :stroke-width="1.75" />
          <span>{{ t('ops.badge') }}</span>
        </span>
      </div>

      <div class="flex items-center gap-1.5">
        <button
          type="button"
          class="inline-flex h-8 items-center gap-1 rounded-[6px] border border-border-subtle bg-surface px-2.5 text-xs font-medium text-ink-secondary hover:border-border-strong hover:text-ink-primary"
          @click="toggleLocale"
        >
          <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
          <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
        </button>

        <button
          type="button"
          class="inline-flex h-8 w-8 items-center justify-center rounded-[6px] border border-border-subtle bg-surface text-ink-secondary hover:border-border-strong hover:text-ink-primary"
          @click="toggleTheme"
        >
          <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
          <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
        </button>

        <button
          v-if="opsUser"
          type="button"
          data-gs="ops-logout-btn"
          class="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-cinnabar-border bg-cinnabar-bg px-3 text-xs font-medium text-cinnabar-ink hover:opacity-90"
          @click="handleOpsLogout"
        >
          <LogOut class="h-3.5 w-3.5" :stroke-width="1.7" />
          <span>{{ t('ops.dispatchReview.logout') }}</span>
        </button>
      </div>
    </header>

    <!-- 校验中 -->
    <main v-if="checkingSession" class="flex flex-1 items-center justify-center p-6">
      <div class="flex items-center gap-2 text-sm text-ink-secondary">
        <Loader2 class="h-4 w-4 animate-spin text-brand-primary" :stroke-width="1.75" />
        <span>{{ t('common.loading') }}</span>
      </div>
    </main>

    <!-- /ops/login：独立运营登录卡 -->
    <main
      v-else-if="!isDispatchView"
      class="mx-auto my-auto w-full max-w-[420px] px-4 py-10"
      data-gs="ops-login-view"
    >
      <section class="gs-card p-6 sm:p-7">
        <h1 class="font-display text-xl font-semibold tracking-[-0.02em] text-ink-primary">
          {{ t('ops.login.title') }}
        </h1>
        <p class="mt-1.5 text-xs leading-[1.55] text-ink-secondary">
          {{ t('ops.login.subtitle') }}
        </p>

        <div class="gs-panel-brass mt-4 flex items-start gap-2 px-3 py-2 text-xs">
          <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-brass-accent" :stroke-width="1.75" />
          <span>{{ t('ops.isolationNotice') }}</span>
        </div>

        <form class="mt-5 space-y-4" novalidate @submit.prevent="handleOpsLogin">
          <div v-if="loginError" role="alert" class="gs-panel-cinnabar flex items-start gap-2 px-3 py-2.5 text-xs">
            <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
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
              class="h-10 w-full rounded-[6px] border border-border-default bg-surface px-3.5 text-sm text-ink-primary placeholder:text-ink-muted"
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
                class="h-10 w-full rounded-[6px] border border-border-default bg-surface pl-3.5 pr-10 text-sm text-ink-primary placeholder:text-ink-muted"
              />
              <button
                type="button"
                class="absolute top-1/2 right-1.5 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-ink-muted hover:text-ink-primary"
                @click="showPassword = !showPassword"
              >
                <EyeOff v-if="showPassword" class="h-4 w-4" :stroke-width="1.6" />
                <Eye v-else class="h-4 w-4" :stroke-width="1.6" />
              </button>
            </div>
          </div>

          <button
            type="submit"
            :disabled="loginBusy"
            data-gs="ops-login-submit"
            class="gs-pressable inline-flex h-10 w-full items-center justify-center gap-2 rounded-sm bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta hover:bg-cta-hover disabled:opacity-55"
          >
            <Loader2 v-if="loginBusy" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
            <span>{{ loginBusy ? t('ops.login.submitting') : t('ops.login.submit') }}</span>
          </button>
        </form>
      </section>
    </main>

    <!-- /ops/dispatch-review：派发状态复核工作台 -->
    <main v-else class="mx-auto w-full max-w-[1080px] flex-1 space-y-5 px-4 py-6 sm:px-6" data-gs="ops-dispatch-view">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 class="font-display text-xl font-semibold tracking-[-0.015em] text-ink-primary">
            {{ t('ops.dispatchReview.title') }}
          </h1>
          <p class="mt-1 text-xs text-ink-secondary">
            {{ t('ops.dispatchReview.subtitle') }}
          </p>
        </div>
        <span v-if="opsUser" class="gs-badge gs-badge-neutral font-mono">
          {{ t('ops.dispatchReview.sessionUser') }}: {{ opsUser.email }}
        </span>
      </div>

      <!-- 查询工具栏 -->
      <form class="gs-card flex flex-col gap-3 p-4 sm:flex-row sm:items-end" @submit.prevent="loadDispatchReviews">
        <div class="flex-1 space-y-1">
          <label for="ops-wid" class="block text-xs font-medium text-ink-primary">
            {{ t('ops.dispatchReview.workspaceIdLabel') }}
          </label>
          <input
            id="ops-wid"
            v-model="workspaceId"
            type="text"
            :placeholder="t('ops.dispatchReview.workspaceIdPlaceholder')"
            data-gs="ops-workspace-id-input"
            class="h-9 w-full rounded-[6px] border border-border-default bg-surface px-3 font-mono text-xs text-ink-primary placeholder:font-sans placeholder:text-ink-muted"
          />
        </div>

        <div class="flex items-center gap-1 rounded-[6px] border border-border-subtle bg-surface-subtle p-1">
          <button
            type="button"
            class="h-7 rounded-[4px] px-2.5 text-xs font-medium transition-colors"
            :class="reviewView === 'open' ? 'bg-surface text-ink-primary shadow-[var(--gs-shadow-1)]' : 'text-ink-secondary'"
            @click="reviewView = 'open'"
          >
            {{ t('ops.dispatchReview.viewOpen') }}
          </button>
          <button
            type="button"
            class="h-7 rounded-[4px] px-2.5 text-xs font-medium transition-colors"
            :class="reviewView === 'abandoned' ? 'bg-surface text-ink-primary shadow-[var(--gs-shadow-1)]' : 'text-ink-secondary'"
            @click="reviewView = 'abandoned'"
          >
            {{ t('ops.dispatchReview.viewAbandoned') }}
          </button>
        </div>

        <button
          type="submit"
          :disabled="querying"
          data-gs="ops-dispatch-query-btn"
          class="gs-pressable inline-flex h-9 items-center justify-center gap-1.5 rounded-sm bg-cta px-4 text-xs font-medium text-cta-ink shadow-cta hover:bg-cta-hover disabled:opacity-55"
        >
          <Loader2 v-if="querying" class="h-3.5 w-3.5 animate-spin" :stroke-width="1.75" />
          <Search v-else class="h-3.5 w-3.5" :stroke-width="1.75" />
          <span>{{ querying ? t('ops.dispatchReview.querying') : t('ops.dispatchReview.queryBtn') }}</span>
        </button>
      </form>

      <div v-if="queryError" role="alert" class="gs-panel-cinnabar flex items-start gap-2 px-4 py-3 text-xs">
        <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
        <span>{{ queryError }}</span>
      </div>

      <!-- 初始空态 -->
      <div v-if="!hasQueried" class="gs-card px-6 py-12 text-center">
        <p class="text-sm font-semibold text-ink-primary">{{ t('ops.dispatchReview.emptyIdleTitle') }}</p>
        <p class="mt-1 text-xs text-ink-secondary">{{ t('ops.dispatchReview.emptyIdleDesc') }}</p>
      </div>

      <!-- 无记录空态 -->
      <div v-else-if="rows.length === 0" class="gs-card px-6 py-12 text-center">
        <p class="text-sm font-semibold text-ink-primary">{{ t('ops.dispatchReview.emptyListTitle') }}</p>
        <p class="mt-1 text-xs text-ink-secondary">{{ t('ops.dispatchReview.emptyListDesc') }}</p>
        <button
          type="button"
          class="mt-4 inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-border-default bg-surface px-3 text-xs font-medium text-ink-primary hover:bg-surface-hover"
          @click="loadDispatchReviews"
        >
          <RefreshCw class="h-3.5 w-3.5" :stroke-width="1.65" />
          <span>{{ t('common.refresh') }}</span>
        </button>
      </div>

      <!-- 派发复核记录表 -->
      <div v-else class="gs-table-shell overflow-x-auto">
        <table class="w-full min-w-[680px] border-collapse text-left">
          <thead class="gs-table-head">
            <tr>
              <th class="px-4 py-2.5">{{ t('ops.dispatchReview.colRunId') }}</th>
              <th class="px-4 py-2.5">{{ t('ops.dispatchReview.colState') }}</th>
              <th class="px-4 py-2.5">{{ t('ops.dispatchReview.colChecks') }}</th>
              <th class="px-4 py-2.5">{{ t('ops.dispatchReview.colClaimed') }}</th>
              <th class="px-4 py-2.5">{{ t('ops.dispatchReview.colError') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.taskRunId" class="gs-table-row">
              <td class="gs-tabular px-4 py-3 font-mono text-xs text-ink-primary">
                {{ row.taskRunId }}
              </td>
              <td class="px-4 py-3">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="gs-badge gs-badge-brass font-mono">{{ row.run.dispatchState || 'REVIEW' }}</span>
                  <span v-if="row.reason" class="text-xs text-ink-secondary">{{ row.reason }}</span>
                  <span v-if="row.memberLeft" class="gs-badge gs-badge-cinnabar text-[11px]">
                    {{ t('ops.dispatchReview.memberLeftTag') }}
                  </span>
                  <span v-if="row.canAbandon" class="gs-badge gs-badge-maritime text-[11px]">
                    {{ t('ops.dispatchReview.canAbandonTag') }}
                  </span>
                </div>
              </td>
              <td class="gs-tabular px-4 py-3 font-mono text-xs text-ink-secondary">
                {{ row.run.checkCount }} / {{ row.run.misses }}
              </td>
              <td class="px-4 py-3 text-xs">
                <span :class="row.claimedBy ? 'gs-badge gs-badge-pine' : 'gs-badge gs-badge-neutral'">
                  {{ row.claimedBy ? t('ops.dispatchReview.claimedBy') : t('ops.dispatchReview.unclaimed') }}
                </span>
              </td>
              <td class="px-4 py-3 font-mono text-xs text-cinnabar-accent">
                {{ row.run.dispatchError || '—' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </main>
  </div>
</template>
