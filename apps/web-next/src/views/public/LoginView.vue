<script setup lang="ts">
import LoginCloudSeaCanvas from './LoginCloudSeaCanvas.vue';
import { loginCloudBrush, loginCloudFoot } from '@/assets/generated';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  Info,
  LockKeyhole,
  Mail,
  Moon,
  ShieldAlert,
  Sun,
  UserRoundPlus,
} from '@lucide/vue';
import { computed, nextTick, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import { loginAndFetchSession } from '@/api/domains/auth';
import { ApiError } from '@/api/http';
import { UiButton, UiInput } from '@/components/ui';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES, resolvePostLoginTarget, sanitizeNextPath, type RouteSession } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { useUiPrefsStore } from '@/stores/uiPrefs';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const sessionStore = useSessionStore();
const uiPrefs = useUiPrefsStore();

// The shared 5667 preview proxies a server that sets Secure cookies. Never
// Only loopback HTTP can keep the preview's Secure session. Never forward
// credentials, query values or fragments when switching to the HTTPS site.
const needsSecurePreview = location.port === '5667' && location.protocol === 'http:' &&
  !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
const previewHost = import.meta.env.VITE_PREVIEW_TAILNET_HOST?.trim() ?? '';
const secureLogin = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i.test(previewHost)
  ? `https://${previewHost}:5667/login` : '';

const frozen = ref(false);

function onFormFocus(event: FocusEvent) {
  frozen.value = event.target instanceof HTMLInputElement;
}

function onFormFocusOut(event: FocusEvent) {
  if (!(event.relatedTarget instanceof HTMLInputElement)) frozen.value = false;
}

const loginSchema = z.object({
  // Existing accounts were accepted by tenant/auth.helpers.ts. Keep the
  // sign-in format aligned with that service, including older email domains.
  email: z.string().check(z.maxLength(254), z.regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)),
  password: z.string().check(z.minLength(1)),
});

const initialEmail = typeof route.query.email === 'string' ? route.query.email.trim() : '';
const email = ref(initialEmail);
const password = ref('');
const showPassword = ref(false);
const submitting = ref(false);

type LoginErrorKind =
  | 'invalid'
  | 'session'
  | 'unavailable'
  | 'missing'
  | 'disabled'
  | 'employment_review'
  | 'workspace_disabled'
  | 'rate_limited'
  | 'network'
  | null;

const errorKind = ref<LoginErrorKind>(null);
const nextPath = computed(() => sanitizeNextPath(typeof route.query.next === 'string' ? route.query.next : null));
const recoveryLink = computed(() => ({
  path: ROUTES.RESET_PASSWORD,
  query: nextPath.value ? { next: nextPath.value } : {},
}));
const capsLock = ref(false);
function reportCapsLock(event: KeyboardEvent) {
  capsLock.value = event.getModifierState?.('CapsLock') ?? false;
}
const loginAlert = computed(() => {
  switch (errorKind.value) {
    case 'network': return t('common.networkError');
    case 'session': return t('auth.login.errors.sessionUnavailable');
    case 'missing': return t('auth.login.errors.missing');
    case 'unavailable': return t('auth.login.errors.unavailable');
    case 'invalid': return t('auth.login.errors.invalidCredentials');
    default: return '';
  }
});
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

async function handleSubmit(event: SubmitEvent) {
  if (needsSecurePreview || submitting.value || rateLimited.value) return;

  errorKind.value = null;
  fieldError.value = null;

  // Autofill may update the visible control without emitting an input event.
  if (!(event.currentTarget instanceof HTMLFormElement)) return;
  const form = event.currentTarget;
  const fields = new FormData(form);
  const trimmedEmail = String(fields.get('email') ?? '').trim().toLowerCase();
  const parsed = loginSchema.safeParse({
    email: trimmedEmail,
    password: fields.get('password'),
  });

  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const pathKey = firstIssue?.path?.[0];
    if (pathKey === 'email') {
      fieldError.value = 'email';
    } else {
      fieldError.value = 'password';
    }
    await nextTick();
    form.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus();
    return;
  }

  submitting.value = true;
  try {
    // 强制两段式定壳：POST /api/auth/login -> GET /api/auth/session
    const generation = sessionStore.sessionGeneration;
    const session = await loginAndFetchSession({
      email: trimmedEmail,
      password: parsed.data.password,
    }, undefined, () => generation === sessionStore.sessionGeneration);

    if (generation !== sessionStore.sessionGeneration) return;
    const resolvedEmail = session.user.email ?? trimmedEmail;
    sessionStore.setSession({
      userId: session.user.id,
      email: resolvedEmail,
      displayName: resolvedEmail.split('@')[0] || resolvedEmail,
      workspaceId: session.workspace.id,
      workspaceName: session.workspaces?.find((ws) => ws.id === session.workspace.id)?.name ?? null,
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

    const target = resolvePostLoginTarget(nextPath.value, routeSession);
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
      } else if (err.code === 'LOGIN_SESSION_UNAVAILABLE') {
        errorKind.value = 'session';
      } else if (err.code === 'AUTH_FAILED') {
        errorKind.value = 'invalid';
      } else if (err.code === 'VALIDATION_ERROR') {
        errorKind.value = 'missing';
      } else if (err.isNetwork) {
        errorKind.value = 'network';
      } else {
        errorKind.value = 'unavailable';
      }
    } else {
      errorKind.value = 'unavailable';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="login-scroll @container relative flex min-h-svh flex-col [--control-height:44px]
      lg:h-svh lg:max-h-svh lg:overflow-hidden lg:p-0 lg:[--stage:min(100vw,160svh)]
      lg:[--control-height:clamp(38px,var(--stage)*0.0325,46px)]">
    <LoginCloudSeaCanvas
      :label="t('auth.login.canvasAriaLabel')"
      :frozen="frozen || submitting"
      @explore="frozen = false"
    />
    <div class="gs-route-panel gilded-card relative isolate flex flex-col overflow-hidden rounded-[20px]">
      <img
        class="mountains pointer-events-none absolute bottom-0 -left-[5%] z-0 w-[110%] max-w-none opacity-85 dark:opacity-[0.28]"
        :src="loginCloudFoot"
        alt=""
        width="960"
        height="320"
      />
      <div
        class="gild pointer-events-none absolute inset-[9px] rounded-[14px] border border-(--gild) text-(--fret)"
        aria-hidden="true"
      >
        <svg
          v-for="corner in [
            '-top-px -left-px',
            '-top-px -right-px rotate-90',
            '-bottom-px -right-px rotate-180',
            '-bottom-px -left-px -rotate-90',
          ]"
          :key="corner"
          class="absolute w-8 lg:w-[clamp(32px,var(--stage)*0.0275,44px)]"
          :class="corner"
          viewBox="0 0 42 42"
          fill="none"
          stroke="currentColor"
          stroke-width="1.15"
        >
          <path d="M1 41V17h9V1h31M1 17h16V1M5 12V5h7M10 10h12v-4h11M10 10v12H6v11" />
          <path d="M18 18c1 6 4 8 9 8-4-2-4-6-9-8Z" fill="currentColor" stroke="none" />
        </svg>
      </div>
      <header class="relative z-1 flex items-center justify-between gap-2 pr-3">
        <RouterLink :to="ROUTES.LOGIN" class="flex min-h-11 min-w-0 w-[clamp(92px,28vw,122px)] shrink lg:w-[clamp(96px,var(--stage)*0.095,126px)] items-center" data-gs="login-brand-logo">
          <img
            class="w-full"
            :src="isDark ? '/logo-wordmark-dark.svg' : '/logo-wordmark.svg'"
            :alt="t('common.brand')"
            width="136"
            height="36"
          />
        </RouterLink>
        <div class="tools flex shrink-0 items-center text-sm lg:text-[clamp(12px,var(--stage)*0.01,14px)] whitespace-nowrap *:min-h-11 *:min-w-11 lg:*:min-h-9 lg:*:min-w-9 *:cursor-pointer *:items-center *:justify-center *:rounded-sm">
          <button
            type="button"
            class="gs-motion-press inline-flex items-center gap-1.5 px-2 max-sm:gap-1 max-sm:px-1 max-sm:text-xs"
            :aria-label="t('common.switchLocale')"
            data-gs="login-toggle-locale"
            @click="toggleLocale"
          >
            <span :class="{ active: uiPrefs.locale === 'zh-CN' }">中文</span>
            <span aria-hidden="true">/</span>
            <span :class="{ active: uiPrefs.locale === 'en-US' }">EN</span>
          </button>
          <button
            type="button"
            class="gs-motion-press inline-flex"
            :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
            data-gs="login-toggle-theme"
            @click="toggleTheme"
          >
            <Sun v-if="isDark" class="size-[18px]" :stroke-width="1.7" />
            <Moon v-else class="size-[18px]" :stroke-width="1.7" />
          </button>
          <RouterLink
            v-if="!needsSecurePreview"
            :to="ROUTES.REGISTER"
            class="gs-motion-press inline-flex"
            :title="t('auth.login.headerRegisterLink')"
            :aria-label="t('auth.login.headerRegisterLink')"
            data-gs="login-header-register"
          >
            <UserRoundPlus class="size-[18px]" :stroke-width="1.7" />
          </RouterLink>
        </div>
      </header>
      <main class="relative z-1 mt-[22px] wrap-anywhere
        lg:-mx-1 lg:mt-0 lg:flex lg:min-h-0 lg:flex-auto lg:flex-col lg:overflow-y-auto lg:px-1
        lg:[&>[role]]:mb-2 lg:[&>[role]]:py-1.5 lg:[&>[role]]:px-2 lg:[&>[role]]:text-xs">
        <div
          class="greeting mb-6 text-center lg:my-auto lg:py-1"
          :class="{ 'lg:[@media(max-height:740px)]:sr-only': errorKind || (reasonBanner && fieldError) }"
        >
          <h1 class="flex min-h-[60px] items-center justify-center gap-3 tracking-tight lg:min-h-[clamp(42px,var(--stage)*0.044,66px)] lg:gap-[clamp(9px,var(--stage)*0.0135,22px)]">
            <i aria-hidden="true"></i>
            <img
              class="w-[178px] max-w-[68%] lg:w-[clamp(136px,var(--stage)*0.142,208px)]"
              v-if="uiPrefs.locale === 'zh-CN'"
              :src="loginCloudBrush"
              :alt="t('auth.login.welcomeBack')"
              width="720"
              height="240"
            />
            <span v-else class="max-w-[84%] flex-none">{{ t('auth.login.welcomeBack') }}</span>
            <i class="-scale-x-100" aria-hidden="true"></i>
          </h1>
          <p class="mt-2 text-base leading-[1.6] tracking-[0.045em] lg:mt-[clamp(4px,var(--stage)*0.005,8px)] lg:text-[clamp(12px,var(--stage)*0.0102,14.5px)]">{{ t('auth.login.workspaceSubtitle') }}</p>
        </div>
        <!-- ?reason=session_expired / logged_out 温和横幅 -->
        <div
          v-if="reasonBanner === 'session_expired'"
          role="status"
          class="gs-panel-maritime mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-sm leading-[1.45]"
          data-gs="login-session-expired-banner"
        >
          <Info class="mt-0.5 h-4 w-4 shrink-0 text-maritime-accent" :stroke-width="1.75" />
          <span>{{ t('auth.login.sessionExpiredBanner') }}</span>
        </div>

        <div
          v-else-if="reasonBanner === 'logged_out'"
          role="status"
          class="gs-panel-pine mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-sm leading-[1.45]"
          data-gs="login-logged-out-banner"
        >
          <Check class="mt-0.5 h-4 w-4 shrink-0 text-pine-accent" :stroke-width="1.75" />
          <span>{{ t('auth.login.loggedOutBanner') }}</span>
        </div>

        <!-- 接口异常精细反馈卡（零抖动） -->
        <div
          v-if="loginAlert"
          role="alert"
          class="gs-panel-cinnabar mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-sm leading-[1.45]"
          data-gs="login-error-alert"
        >
          <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
          <span>{{ loginAlert }}</span>
        </div>

        <div
          v-else-if="errorKind === 'disabled'"
          role="alert"
          class="gs-panel-brass mb-5 space-y-2 px-3.5 py-3 text-sm leading-[1.45] lg:space-y-1"
          data-gs="login-disabled-alert"
        >
          <div class="flex items-start gap-2.5">
            <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
            <div>
              <p class="font-semibold">{{ t('auth.login.errors.accountDisabledTitle') }}</p>
              <p class="mt-0.5 opacity-90">{{ t('auth.login.errors.accountDisabledDesc') }}</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-3 pl-6 text-xs font-medium lg:justify-center lg:gap-2 lg:pl-0">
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
          class="gs-panel-brass mb-5 flex items-start gap-2.5 px-3.5 py-3 text-sm leading-[1.45]"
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
          class="gs-panel-cinnabar mb-5 flex items-start gap-2.5 px-3.5 py-3 text-sm leading-[1.45]"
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
          class="gs-panel-brass mb-5 flex items-start gap-2.5 px-3.5 py-3 text-sm leading-[1.45]"
          data-gs="login-rate-limited-alert"
        >
          <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('auth.login.errors.rateLimitedTitle') }}</p>
            <p class="mt-0.5 opacity-90">{{ t('auth.login.errors.rateLimitedDesc') }}</p>
          </div>
        </div>

        <section v-if="needsSecurePreview" data-gs="login-local-preview" aria-labelledby="preview-login-title"
          class="my-auto flex shrink-0 flex-col gap-4 text-sm leading-relaxed">
          <div class="gs-panel-brass space-y-2 rounded-md p-4">
            <h2 id="preview-login-title" class="text-base font-semibold">{{ t('auth.login.previewTitle') }}</h2>
            <p>{{ t('auth.login.previewHelp') }}</p>
          </div>
          <a v-if="secureLogin" :href="secureLogin" rel="noreferrer" referrerpolicy="no-referrer" data-gs="login-open-secure"
            class="gs-motion-press inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-cta px-3 py-2 text-center font-semibold text-cta-ink hover:bg-cta-hover">
            {{ t('auth.login.previewAction') }}
            <ArrowRight aria-hidden="true" class="size-4 shrink-0" />
          </a>
          <p v-else class="text-sm leading-relaxed text-ink-secondary">{{ t('auth.login.previewOutside') }}</p>
        </section>
        <form
          v-else
          method="post"
          class="fields grid shrink-0 gap-4 text-base lg:gap-[clamp(12px,var(--stage)*0.015,32px)] lg:text-[clamp(13px,var(--stage)*0.0108,14.5px)] lg:leading-normal"
          @focusin="onFormFocus"
          @focusout="onFormFocusOut"
          @input="frozen = true"
          novalidate
          @submit.prevent="handleSubmit"
        >
          <!-- 企业邮箱 -->
          <div class="space-y-2 lg:space-y-[clamp(4px,var(--stage)*0.005,8px)]">
            <label for="login-email" class="block font-semibold lg:tracking-wider">
              {{ t('auth.login.emailLabel') }}
            </label>
            <div class="relative">
              <Mail
                class="field-icon pointer-events-none absolute top-1/2 left-3.5 size-5 lg:size-[clamp(16px,var(--stage)*0.013,19px)] -translate-y-1/2"
                aria-hidden="true"
                :stroke-width="1.7"
              />
              <UiInput
                id="login-email"
                name="email"
                v-model="email"
                type="email"
                autocomplete="username"
                inputmode="email"
                autocapitalize="none"
                :spellcheck="false"
                :maxlength="254"
                required
                :readonly="submitting"
                :placeholder="t('auth.login.workEmailHint')"
                :invalid="fieldError === 'email'"
                data-gs="login-email"
                class="field rounded-md text-base lg:text-[length:inherit]"
                :aria-describedby="fieldError === 'email' ? 'email-error' : undefined"
              />
            </div>
            <p
              id="email-error"
              role="alert"
              v-if="fieldError === 'email'"
              class="text-xs text-cinnabar-accent"
            >
              {{ t('auth.login.validation.emailRequired') }}
            </p>
          </div>

          <!-- 密码输入 + 眼睛切换 + 忘记密码 -->
          <div class="space-y-2 lg:space-y-[clamp(4px,var(--stage)*0.005,8px)]">
            <div class="flex items-center justify-between gap-2">
              <label for="login-password" class="block font-semibold lg:tracking-wider">
                {{ t('auth.login.passwordLabel') }}
              </label>
              <RouterLink
                :to="recoveryLink"
                class="forgot -my-2.5 inline-flex min-h-11 items-center text-sm font-medium hover:underline lg:my-0 lg:min-h-0 lg:text-[length:inherit]"
                data-gs="login-forgot-password"
              >
                {{ t('auth.login.forgotPassword') }}
              </RouterLink>
            </div>
            <div class="relative">
              <LockKeyhole
                class="field-icon pointer-events-none absolute top-1/2 left-3.5 size-5 lg:size-[clamp(16px,var(--stage)*0.013,19px)] -translate-y-1/2"
                aria-hidden="true"
                :stroke-width="1.7"
              />
              <UiInput
                id="login-password"
                name="password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="current-password"
                required
                :readonly="submitting"
                @keydown="reportCapsLock"
                @keyup="reportCapsLock"
                @blur="capsLock = false"
                :placeholder="t('auth.login.passwordPlaceholder')"
                :invalid="fieldError === 'password'"
                data-gs="login-password"
                class="field rounded-md pr-12 text-base lg:text-[length:inherit]"
                :aria-describedby="fieldError === 'password' ? 'password-error' : undefined"
              />
              <button
                type="button"
                class="gs-motion-press eye absolute cursor-pointer top-1/2 right-1 inline-flex size-11 -translate-y-1/2 items-center justify-center rounded-md lg:h-[calc(var(--control-height)-6px)] lg:w-9"
                :aria-label="showPassword ? t('auth.login.hidePassword') : t('auth.login.showPassword')"
                data-gs="login-toggle-password"
                @click="showPassword = !showPassword"
              >
                <EyeOff v-if="showPassword" class="size-5" :stroke-width="1.6" />
                <Eye v-else class="size-5" :stroke-width="1.6" />
              </button>
            </div>
            <p
              id="password-error"
              role="alert"
              v-if="fieldError === 'password'"
              class="text-xs text-cinnabar-accent"
            >
              {{ t('auth.login.validation.passwordRequired') }}
            </p>
            <p v-if="capsLock" role="status" class="text-xs text-brass-ink">
              {{ t('auth.login.validation.capsLock') }}
            </p>
          </div>

          <div class="pt-2 lg:pt-1">
            <UiButton
              type="submit"
              variant="primary"
              size="md"
              :loading="submitting"
              :disabled="rateLimited"
              data-gs="login-submit"
              :class="{ 'disabled:opacity-100': submitting && !rateLimited, 'rate-limited': rateLimited }"
              class="submit group relative h-(--control-height) w-full lg:[&:lang(zh)]:tracking-[0.12em] gap-3 overflow-hidden rounded-md text-lg font-semibold lg:text-[clamp(14px,var(--stage)*0.0125,16.5px)]"
            >
              <svg
                v-if="!submitting && !rateLimited"
                class="tide pointer-events-none absolute -bottom-[11%] left-0 h-full w-[27%] -scale-x-100 text-orange-100 opacity-50"
                aria-hidden="true"
                viewBox="0 0 120 55"
                preserveAspectRatio="none"
                fill="none"
                stroke="currentColor"
                stroke-width=".8"
              >
                <path
                  v-for="n in 9"
                  :key="n"
                  :transform="`translate(${(n - 1) * 2} ${(n - 1) * 3.9})`"
                  d="M0 35 C25 45 30 23 52 27 S74 -2 110 1 S120 8 126 -10"
                />
              </svg>
              <LockKeyhole v-if="rateLimited" class="size-4" aria-hidden="true" />
              <span>{{ submitting ? t('auth.login.submitting') : t('auth.login.submit') }}</span>
              <ArrowRight
                v-if="!submitting && !rateLimited"
                class="size-5 motion-safe:transition-transform motion-safe:group-hover:translate-x-1"
                :stroke-width="1.8"
              />
            </UiButton>
          </div>
        </form>

        <nav
          v-if="!needsSecurePreview"
          class="links mt-3.5 flex shrink-0 items-center justify-center gap-1.5 text-center text-sm font-medium
            lg:my-auto lg:gap-[clamp(6px,var(--stage)*0.007,12px)] lg:text-[clamp(12px,var(--stage)*0.01,14px)]
            [&_a]:flex [&_a]:min-h-11 [&_a]:items-center lg:[&_a]:min-h-[clamp(32px,var(--stage)*0.03,44px)] [&_a:hover]:underline"
          :aria-label="t('auth.login.accountLinks')"
        >
          <RouterLink :to="ROUTES.ACTIVATE_OWNER" class="gs-motion-press" data-gs="login-link-activate-owner">
            {{ t('auth.login.ownerLink') }}
          </RouterLink>
          <span aria-hidden="true">·</span>
          <RouterLink :to="ROUTES.ACTIVATE_EMPLOYEE" class="gs-motion-press" data-gs="login-link-activate-employee">
            {{ t('auth.login.employeeLink') }}
          </RouterLink>
          <span class="mx-[0.25em] h-[1em] w-px flex-none bg-(--muted) opacity-50" aria-hidden="true"></span>
          <RouterLink :to="ROUTES.REGISTER" class="gs-motion-press" data-gs="login-link-register">
            {{ t('auth.login.registerLink') }}
          </RouterLink>
        </nav>
      </main>
      <footer class="relative z-1 mt-auto pt-2 text-center text-xs leading-relaxed lg:shrink-0 lg:pt-1 lg:text-[clamp(11px,var(--stage)*0.009,13px)]">
        © {{ new Date().getFullYear() }} {{ t('common.brand') }} · {{ t('auth.login.footerIsolation') }}
      </footer>
    </div>
  </div>
</template>

<style scoped>
.login-scroll {
  --paper: #fff6e9;
  --ink: #193a3d;
  --muted: #465c59;
  --jade: #005f5a;
  --field: rgb(255 255 253 / 90%);
  --rule: #928a79;
  --gold: #b9893c;
  --surface: linear-gradient(112deg, rgb(255 254 249 / 97%), rgb(255 250 241 / 95%));
  --gild: rgb(194 147 82 / 30%);
  --fret: rgb(177 133 57 / 73%);
  background: var(--paper);
  color: var(--ink);
}
:where(.dark, [data-theme='dark']) .login-scroll {
  --paper: #1d1815;
  --ink: #fff6e7;
  --muted: #dfd0bf;
  --jade: #90e6da;
  --field: rgb(45 39 34 / 94%);
  --rule: #b9aa96;
  --gold: #dfb679;
  --surface: rgb(25 21 18 / 92%);
  --gild: rgb(224 180 108 / 32%);
  --fret: rgb(224 180 108 / 42%);
}

.gilded-card {
  width: min(510px, 100% - 24px);
  margin: -24px auto 12px;
  padding: 28px clamp(18px, 6vw, 52px) clamp(60px, 15vw, 84px);
  background: var(--surface);
  box-shadow:
    0 18px 48px rgb(118 86 39 / 9%),
    0 3px 10px rgb(135 84 29 / 8%),
    0 0 0 1px rgb(194 152 74 / 44%);
}
.tools, .greeting p, .field::placeholder, .eye, .field-icon, footer { color: var(--muted); }
.tools .active {
  color: var(--ink);
  font-weight: 650;
}
.tools :is(button, a):hover, .eye:hover {
  background: var(--gs-bg-surface-hover);
  color: var(--jade);
}
.eye:focus-visible {
  outline: 2px solid var(--jade);
  outline-offset: -2px;
  box-shadow: none;
}
.submit.rate-limited:disabled {
  background: var(--paper);
  border-color: var(--rule);
  color: var(--muted);
  box-shadow: none;
  opacity: 1;
}
.greeting h1 {
  font: 600 clamp(24px, var(--stage, 1200px) * 0.024, 36px)/1.25 Georgia, 'Songti SC', 'Noto Serif CJK SC', serif;
}
:where(.dark, [data-theme='dark']) .greeting img {
  filter: invert(0.92) hue-rotate(180deg) saturate(4) brightness(1.03) sepia(0.12);
}
.greeting i {
  position: relative;
  width: clamp(22px, var(--stage, 900px) * 0.026, 42px);
  height: 1px;
  background: linear-gradient(to right, transparent, var(--gold));
}
.greeting i::after {
  content: '';
  position: absolute;
  top: 50%;
  right: 0;
  width: 6px;
  height: 6px;
  background: var(--gold);
  transform: translateY(-50%) rotate(45deg);
}
.field {
  height: var(--control-height);
  padding-left: clamp(40px, var(--stage, 1400px) * 0.033, 48px);
  border-color: var(--rule);
  background: var(--field);
  color: var(--ink);
}
.field:is(:hover, :focus) { border-color: var(--jade); }
.field[aria-invalid='true'] { border-color: var(--gs-cinnabar-accent); }
.field:focus {
  outline: 2px solid var(--jade);
  outline-offset: -2px;
  box-shadow: none;
}
.forgot, .links { color: var(--jade); }
.links a {
  overflow-wrap: normal;
  text-wrap: balance;
}
@container (min-width: 1024px) {
  .gilded-card {
    --card-height: min(83.5svh, var(--stage) * 0.522);
    width: clamp(340px, var(--stage) * 0.345, 488px);
    height: var(--card-height);
    min-height: max(var(--card-height), min(78svh, var(--stage) * 0.55));
    max-height: calc(100svh - 32px);
    margin: auto clamp(24px, 4.6vw, 72px) auto auto;
    padding: clamp(22px, var(--stage) * 0.028, 42px) clamp(22px, var(--stage) * 0.032, 52px)
      clamp(46px, var(--stage) * 0.056, 78px);
  }
  .gilded-card:has([role='alert'], [role='status']) {
    height: auto;
  }
}
</style>
