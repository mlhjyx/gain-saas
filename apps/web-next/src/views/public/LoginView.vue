<script setup lang="ts">
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  Info,
  Moon,
  ShieldAlert,
  Sun,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import { loginAndFetchSession } from '@/api/domains/auth';
import { ApiError } from '@/api/http';
import { loginHalftoneGlobeUrl } from '@/assets/generated';
import { UiButton, UiInput } from '@/components/ui';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES, resolvePostLoginTarget, type RouteSession } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { useUiPrefsStore } from '@/stores/uiPrefs';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const sessionStore = useSessionStore();
const uiPrefs = useUiPrefsStore();

const loginSchema = z.object({
  email: z.email(),
  password: z.string().check(z.minLength(1)),
});

const initialEmail = typeof route.query.email === 'string' ? route.query.email.trim() : '';
const email = ref(initialEmail);
const password = ref('');
const showPassword = ref(false);
const submitting = ref(false);

type LoginErrorKind =
  | 'invalid'
  | 'disabled'
  | 'employment_review'
  | 'workspace_disabled'
  | 'rate_limited'
  | 'network'
  | null;

const errorKind = ref<LoginErrorKind>(null);
const errorDetail = ref('');
const fieldError = ref<'email' | 'password' | null>(null);
const rateLimited = ref(false);

const reasonBanner = computed<'session_expired' | 'logged_out' | null>(() => {
  const reason = typeof route.query.reason === 'string' ? route.query.reason : '';
  if (reason === 'session_expired') return 'session_expired';
  if (reason === 'logged_out') return 'logged_out';
  return null;
});

const isDark = computed(() => uiPrefs.theme === 'dark');

watch(email, () => {
  if (rateLimited.value) {
    rateLimited.value = false;
    if (errorKind.value === 'rate_limited') {
      errorKind.value = null;
      errorDetail.value = '';
    }
  }
  if (fieldError.value === 'email') fieldError.value = null;
});

watch(password, () => {
  if (fieldError.value === 'password') fieldError.value = null;
});

async function toggleLocale() {
  const next = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  uiPrefs.setLocale(next);
  await loadLocaleMessages(next);
}

function toggleTheme() {
  uiPrefs.setTheme(isDark.value ? 'light' : 'dark');
}

async function handleSubmit() {
  if (submitting.value || rateLimited.value) return;

  errorKind.value = null;
  errorDetail.value = '';
  fieldError.value = null;

  const trimmedEmail = email.value.trim();
  const parsed = loginSchema.safeParse({
    email: trimmedEmail,
    password: password.value,
  });

  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const pathKey = firstIssue?.path?.[0];
    if (pathKey === 'email') {
      fieldError.value = 'email';
      errorDetail.value = t('auth.login.validation.emailRequired');
    } else {
      fieldError.value = 'password';
      errorDetail.value = t('auth.login.validation.passwordRequired');
    }
    return;
  }

  submitting.value = true;
  try {
    // 强制两段式定壳：POST /api/auth/login -> GET /api/auth/session
    const generation = sessionStore.sessionGeneration;
    const session = await loginAndFetchSession({
      email: trimmedEmail,
      password: password.value,
    }, undefined, () => generation === sessionStore.sessionGeneration);

    if (generation !== sessionStore.sessionGeneration) return;
    const resolvedEmail = session.user.email ?? trimmedEmail;
    sessionStore.setSession({
      userId: session.user.id,
      email: resolvedEmail,
      displayName: resolvedEmail.split('@')[0] || resolvedEmail,
      workspaceId: session.workspace.id,
      companyId: null,
      role: session.workspace.role === 'admin' ? 'admin' : 'member',
      identityOnly: session.workspace.identityOnly === true,
      position: session.workspace.position ?? null,
      canManageEmployees: session.workspace.canManageEmployees === true,
      purchaseMode: 'modern',
    });

    const routeSession: RouteSession = {
      user: { id: session.user.id, email: resolvedEmail },
      workspace: {
        id: session.workspace.id,
        role: session.workspace.role,
        identityOnly: session.workspace.identityOnly === true,
        position: session.workspace.position ?? null,
        canManageEmployees: session.workspace.canManageEmployees === true,
      },
    };

    const rawNext = typeof route.query.next === 'string' ? route.query.next : null;
    const target = resolvePostLoginTarget(rawNext, routeSession);
    await router.replace(target);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 429 || err.code === 'RATE_LIMITED') {
        rateLimited.value = true;
        errorKind.value = 'rate_limited';
      } else if (err.code === 'AUTH_DISABLED') {
        errorKind.value = 'disabled';
      } else if (err.code === 'EMPLOYMENT_REVIEW_REQUIRED') {
        errorKind.value = 'employment_review';
      } else if (err.code === 'WORKSPACE_DISABLED') {
        errorKind.value = 'workspace_disabled';
      } else if (err.status === 401 || err.code === 'AUTH_FAILED' || err.code === 'VALIDATION_ERROR') {
        errorKind.value = 'invalid';
      } else if (err.isNetwork) {
        errorKind.value = 'network';
      } else {
        errorKind.value = 'invalid';
        errorDetail.value = err.message;
      }
    } else {
      errorKind.value = 'network';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="flex min-h-screen w-full flex-col bg-canvas text-ink-primary">
    <!-- 顶部贯穿 60px 极细建筑顶栏 -->
    <header
      class="flex h-[60px] shrink-0 items-center justify-between gap-4 border-b border-border-subtle bg-canvas px-6 sm:px-8"
    >
      <RouterLink
        :to="ROUTES.LOGIN"
        class="inline-flex items-center focus-visible:rounded-sm"
        data-gs="login-brand-logo"
      >
        <img
          src="/logo-wordmark.svg"
          :alt="t('common.brand')"
          class="h-7 w-auto dark:hidden"
        />
        <img
          src="/logo-wordmark-dark.svg"
          :alt="t('common.brand')"
          class="hidden h-7 w-auto dark:block"
        />
      </RouterLink>

      <div class="flex items-center gap-1.5 sm:gap-2">
        <button
          type="button"
          class="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-ink-muted transition-colors duration-150 hover:bg-surface-hover hover:text-ink-primary"
          :aria-label="t('common.switchLocale')"
          data-gs="login-toggle-locale"
          @click="toggleLocale"
        >
          <span :class="uiPrefs.locale === 'zh-CN' ? 'font-semibold text-ink-primary' : 'text-ink-muted'">
            中文
          </span>
          <span class="text-border-strong" aria-hidden="true">/</span>
          <span :class="uiPrefs.locale === 'en-US' ? 'font-semibold text-ink-primary' : 'text-ink-muted'">
            EN
          </span>
        </button>

        <button
          type="button"
          class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition-colors duration-150 hover:bg-surface-hover hover:text-ink-primary"
          :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
          data-gs="login-toggle-theme"
          @click="toggleTheme"
        >
          <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
          <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
        </button>

        <span class="hidden h-3.5 w-px bg-border-default sm:block" aria-hidden="true" />

        <RouterLink
          :to="ROUTES.REGISTER"
          class="hidden h-8 items-center rounded-lg px-2.5 text-xs font-medium text-ink-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-ink-primary sm:inline-flex"
          data-gs="login-header-register"
        >
          {{ t('auth.login.headerRegisterLink') }}
        </RouterLink>
      </div>
    </header>

    <!-- 下方 44% / 56% 建筑 1px 暖灰竖线干净切分（390px 手机端自动隐藏右栏让位表单） -->
    <div class="flex flex-1 flex-col lg:grid lg:grid-cols-[44%_56%]">
      <!-- 左 44%：极净纯白 / 丝绒暖曜石无重卡表单区 -->
      <main
        class="relative flex flex-1 flex-col justify-between bg-canvas px-6 py-8 sm:px-12 lg:border-r lg:border-border-subtle"
      >
        <!-- 居中极净无重卡表单区（max-w: 376px） -->
        <div class="mx-auto my-auto w-full max-w-[376px] py-6">
        <div class="mb-7">
          <h1
            class="font-display text-[32px] font-semibold leading-[1.18] tracking-[-0.03em] text-ink-primary"
          >
            {{ t('auth.login.title') }}
          </h1>
          <p class="mt-2.5 text-sm leading-[1.58] text-ink-muted">
            {{ t('auth.login.subtitle') }}
          </p>
        </div>

        <!-- ?reason=session_expired / logged_out 温和横幅 -->
        <div
          v-if="reasonBanner === 'session_expired'"
          role="status"
          class="gs-panel-maritime mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-[13px] leading-[1.45]"
          data-gs="login-session-expired-banner"
        >
          <Info class="mt-0.5 h-4 w-4 shrink-0 text-maritime-accent" :stroke-width="1.75" />
          <span>{{ t('auth.login.sessionExpiredBanner') }}</span>
        </div>

        <div
          v-else-if="reasonBanner === 'logged_out'"
          role="status"
          class="gs-panel-pine mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-[13px] leading-[1.45]"
          data-gs="login-logged-out-banner"
        >
          <Check class="mt-0.5 h-4 w-4 shrink-0 text-pine-accent" :stroke-width="1.75" />
          <span>{{ t('auth.login.loggedOutBanner') }}</span>
        </div>

        <!-- 接口异常精细反馈卡（零抖动） -->
        <div
          v-if="errorKind === 'invalid' || errorKind === 'network'"
          role="alert"
          class="gs-panel-cinnabar mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-[13px] leading-[1.45]"
          data-gs="login-error-alert"
        >
          <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
          <span>
            {{
              errorKind === 'network'
                ? t('common.networkError')
                : errorDetail || t('auth.login.errors.invalidCredentials')
            }}
          </span>
        </div>

        <div
          v-else-if="errorKind === 'disabled'"
          role="alert"
          class="gs-panel-brass mb-5 space-y-2 px-3.5 py-3 text-[13px] leading-[1.45]"
          data-gs="login-disabled-alert"
        >
          <div class="flex items-start gap-2.5">
            <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
            <div>
              <p class="font-semibold">{{ t('auth.login.errors.accountDisabledTitle') }}</p>
              <p class="mt-0.5 opacity-90">{{ t('auth.login.errors.accountDisabledDesc') }}</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-3 pl-6 text-xs font-medium">
            <RouterLink :to="ROUTES.ACTIVATE_EMPLOYEE" class="underline hover:opacity-80">
              {{ t('auth.login.activateEmployee') }}
            </RouterLink>
            <RouterLink :to="ROUTES.ACTIVATE_OWNER" class="underline hover:opacity-80">
              {{ t('auth.login.activateOwner') }}
            </RouterLink>
          </div>
        </div>

        <div
          v-else-if="errorKind === 'employment_review'"
          role="alert"
          class="gs-panel-brass mb-5 flex items-start gap-2.5 px-3.5 py-3 text-[13px] leading-[1.45]"
          data-gs="login-employment-review-alert"
        >
          <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('auth.login.errors.employmentReviewTitle') }}</p>
            <p class="mt-0.5 opacity-90">{{ t('auth.login.errors.employmentReviewDesc') }}</p>
          </div>
        </div>

        <div
          v-else-if="errorKind === 'workspace_disabled'"
          role="alert"
          class="gs-panel-cinnabar mb-5 flex items-start gap-2.5 px-3.5 py-3 text-[13px] leading-[1.45]"
          data-gs="login-workspace-disabled-alert"
        >
          <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('auth.login.errors.workspaceDisabledTitle') }}</p>
            <p class="mt-0.5 opacity-90">{{ t('auth.login.errors.workspaceDisabledDesc') }}</p>
          </div>
        </div>

        <!-- 429 静态提示：严禁假倒计时，修改邮箱自动解除限流 -->
        <div
          v-else-if="errorKind === 'rate_limited'"
          role="alert"
          class="gs-panel-brass mb-5 flex items-start gap-2.5 px-3.5 py-3 text-[13px] leading-[1.45]"
          data-gs="login-rate-limited-alert"
        >
          <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('auth.login.errors.rateLimitedTitle') }}</p>
            <p class="mt-0.5 opacity-90">{{ t('auth.login.errors.rateLimitedDesc') }}</p>
          </div>
        </div>

        <form class="space-y-4" novalidate @submit.prevent="handleSubmit">
          <!-- 企业邮箱 -->
          <div class="space-y-1.5">
            <label for="login-email" class="block text-[13px] font-medium text-ink-primary">
              {{ t('auth.login.emailLabel') }}
            </label>
            <UiInput
              id="login-email"
              v-model="email"
              type="email"
              autocomplete="username"
              inputmode="email"
              :placeholder="t('auth.login.emailPlaceholder')"
              :invalid="fieldError === 'email'"
              data-gs="login-email"
              class="h-11 text-base sm:text-sm"
            />
            <p v-if="fieldError === 'email'" class="text-xs text-cinnabar-accent">
              {{ errorDetail }}
            </p>
          </div>

          <!-- 密码输入 + 眼睛切换 + 忘记密码 -->
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label for="login-password" class="block text-[13px] font-medium text-ink-primary">
                {{ t('auth.login.passwordLabel') }}
              </label>
              <RouterLink
                :to="ROUTES.RESET_PASSWORD"
                class="text-xs font-medium text-ink-muted transition-colors hover:text-ink-primary hover:underline"
                data-gs="login-forgot-password"
              >
                {{ t('auth.login.forgotPassword') }}
              </RouterLink>
            </div>
            <div class="relative">
              <UiInput
                id="login-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="current-password"
                :placeholder="t('auth.login.passwordPlaceholder')"
                :invalid="fieldError === 'password'"
                data-gs="login-password"
                class="h-11 pr-11 text-base sm:text-sm"
              />
              <button
                type="button"
                class="absolute top-1/2 right-2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink-primary"
                :aria-label="showPassword ? t('auth.login.hidePassword') : t('auth.login.showPassword')"
                data-gs="login-toggle-password"
                @click="showPassword = !showPassword"
              >
                <EyeOff v-if="showPassword" class="h-4 w-4" :stroke-width="1.6" />
                <Eye v-else class="h-4 w-4" :stroke-width="1.6" />
              </button>
            </div>
            <p v-if="fieldError === 'password'" class="text-xs text-cinnabar-accent">
              {{ errorDetail }}
            </p>
          </div>

          <!-- 炽橙主行动按钮（WCAG AA 5.18:1，深色自动切高亮度琥珀橙） -->
          <div class="pt-1.5">
            <UiButton
              type="submit"
              variant="primary"
              size="md"
              :loading="submitting"
              :disabled="rateLimited"
              data-gs="login-submit"
              class="group h-11 w-full rounded-[10px] text-[15px] font-semibold"
            >
              <span>{{ submitting ? t('auth.login.submitting') : t('auth.login.submit') }}</span>
              <ArrowRight
                v-if="!submitting"
                class="h-4 w-4 transition-transform duration-150 ease-out group-hover:translate-x-0.5 motion-reduce:transform-none"
                :stroke-width="1.8"
              />
            </UiButton>
          </div>
        </form>

        <!-- 极净无框底部激活与入驻引导 -->
        <div class="mt-7 space-y-2.5 border-t border-border-subtle pt-5 text-[13px]">
          <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span class="text-ink-muted">{{ t('auth.login.firstTimeDivider') }}</span>
            <div class="flex items-center gap-2 font-medium">
              <RouterLink
                :to="ROUTES.ACTIVATE_OWNER"
                class="text-brand-primary transition-colors hover:text-brand-hover hover:underline"
                data-gs="login-link-activate-owner"
              >
                {{ t('auth.login.activateOwner') }}
              </RouterLink>
              <span class="text-border-strong" aria-hidden="true">·</span>
              <RouterLink
                :to="ROUTES.ACTIVATE_EMPLOYEE"
                class="text-brand-primary transition-colors hover:text-brand-hover hover:underline"
                data-gs="login-link-activate-employee"
              >
                {{ t('auth.login.activateEmployee') }}
              </RouterLink>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span class="text-ink-muted">{{ t('auth.login.notOnboardedPrompt') }}</span>
            <RouterLink
              :to="ROUTES.REGISTER"
              class="group inline-flex items-center gap-1 font-medium text-ink-primary transition-colors hover:text-brand-primary"
              data-gs="login-link-register"
            >
              <span>{{ t('auth.login.applyRegister') }}</span>
              <ArrowRight
                class="h-3.5 w-3.5 transition-transform duration-150 ease-out group-hover:translate-x-0.5 motion-reduce:transform-none"
                :stroke-width="1.75"
              />
            </RouterLink>
          </div>
        </div>
      </div>

        <!-- 底部极简租户隔离注脚 -->
        <footer class="text-xs text-ink-muted">
          © {{ new Date().getFullYear() }} {{ t('common.brand') }} · {{ t('auth.login.footerIsolation') }}
        </footer>
      </main>

      <!-- 右 56%：风格 3 单色炽橙半调经纬地球建筑网格舞台（零假表格硬贴，390px 自动隐藏） -->
      <aside
        class="gs-halftone-stage relative hidden flex-col items-center justify-between overflow-hidden px-10 py-10 lg:flex"
        aria-hidden="true"
      >
        <div class="h-4 shrink-0" />

        <!-- 居中展示高清单色炽橙半调经纬地球（边缘与暖象牙网格无缝融合，暗色柔和反色护眼） -->
        <div class="relative flex w-full flex-1 items-center justify-center">
          <img
            :src="loginHalftoneGlobeUrl"
            alt=""
            data-halftone-globe
            class="gs-float-gentle pointer-events-none aspect-square w-[78%] max-w-[540px] object-contain select-none"
          />
        </div>

        <!-- 底部居中唯一一枚极净纯白悬浮状态胶囊 -->
        <div
          class="relative z-10 mt-2 inline-flex items-center gap-2.5 rounded-full border border-border-subtle bg-surface px-4.5 py-2 text-[13px] font-medium tracking-[-0.01em] text-ink-primary shadow-warm-md"
        >
          <span class="gs-dot gs-dot-pine" />
          <span>{{ t('auth.login.showcase.globalTradePill') }}</span>
        </div>
      </aside>
    </div>
  </div>
</template>
