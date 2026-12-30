<script setup lang="ts">
import LoginPrismBackdrop from './LoginPrismBackdrop.vue';
import { GainBrandMark } from '@/components/visual';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  Globe,
  Info,
  LockKeyhole,
  Mail,
  Moon,
  ShieldAlert,
  Sun,
  Send,
  ShieldCheck,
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

const currentYear = new Date().getFullYear();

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
  <div class="login relative isolate flex min-h-svh flex-col justify-between overflow-x-clip bg-(--gs-bg) text-(--gs-ink)">
    <LoginPrismBackdrop />
    <header class="flex h-16 shrink-0 items-center justify-between gap-1 px-4 sm:px-8 lg:px-10">
      <RouterLink :to="ROUTES.LOGIN" class="flex min-h-11 min-w-11 items-center gap-2 sm:gap-2.5" data-gs="login-brand-logo">
        <GainBrandMark :size="28" />
        <strong class="text-lg tracking-tight sm:text-[21px]">{{ t('common.brand') }}</strong>
        <span class="hidden border-l border-(--gs-border) pl-4 text-[13px] text-(--secondary) sm:ml-2 sm:inline-flex">
          {{ t('common.brandTagline') }}
        </span>
      </RouterLink>
      <div class="flex items-center gap-1.5 whitespace-nowrap text-xs sm:gap-3 sm:text-[13px]">
        <button
          type="button"
          class="flex min-h-11 cursor-pointer items-center gap-1 text-(--secondary) sm:gap-2.5"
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
          class="grid size-11 cursor-pointer place-items-center rounded-full hover:bg-surface-subtle"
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
          class="flex min-h-11 items-center justify-center"
          :aria-label="t('auth.login.headerRegisterLink')"
          data-gs="login-header-register"
        >
          <span class="flex h-11 items-center gap-1 rounded-full border border-(--gs-border) bg-surface px-2 font-medium hover:bg-surface-subtle sm:h-[34px] sm:gap-2 sm:px-4">
            {{ t('auth.login.registerLink') }}
            <ArrowRight class="size-3.5" aria-hidden="true" />
          </span>
        </RouterLink>
      </div>
    </header>

    <main class="flex flex-1 flex-col items-center justify-center px-4 py-6 sm:py-10">
      <article class="card w-full max-w-[420px] rounded-[20px] border border-(--gs-border-subtle) bg-surface px-5 pt-7 pb-4 wrap-anywhere sm:px-[37px] sm:pt-[35px]">
        <div class="mb-7 flex flex-col items-center text-center">
          <GainBrandMark :size="36" />
          <h1 class="mt-3.5 text-[26px] leading-9 font-semibold tracking-tight">{{ t('auth.login.welcomeBack') }}</h1>
          <p class="mt-1 text-sm leading-[22px] text-(--secondary)">{{ t('auth.login.workspaceSubtitle') }}</p>
        </div>

        <!-- ?reason=session_expired / logged_out 温和横幅 -->
        <div
          v-if="reasonBanner === 'session_expired'"
          role="status"
          class="notice mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-sm leading-[1.45]"
          data-gs="login-session-expired-banner"
        >
          <Info class="mt-0.5 h-4 w-4 shrink-0" :stroke-width="1.75" />
          <span>{{ t('auth.login.sessionExpiredBanner') }}</span>
        </div>

        <div
          v-else-if="reasonBanner === 'logged_out'"
          role="status"
          class="notice mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-sm leading-[1.45]"
          data-gs="login-logged-out-banner"
        >
          <Check class="mt-0.5 h-4 w-4 shrink-0" :stroke-width="1.75" />
          <span>{{ t('auth.login.loggedOutBanner') }}</span>
        </div>

        <!-- 接口异常精细反馈卡（零抖动） -->
        <div
          v-if="loginAlert"
          role="alert"
          class="notice mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-sm leading-[1.45]"
          data-gs="login-error-alert"
        >
          <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0" :stroke-width="1.75" />
          <span>{{ loginAlert }}</span>
        </div>

        <div
          v-else-if="errorKind === 'disabled'"
          role="alert"
          class="notice mb-5 space-y-2 px-3.5 py-3 text-sm leading-[1.45] lg:space-y-1"
          data-gs="login-disabled-alert"
        >
          <div class="flex items-start gap-2.5">
            <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" :stroke-width="1.75" />
            <div>
              <p class="font-semibold">{{ t('auth.login.errors.accountDisabledTitle') }}</p>
              <p class="mt-0.5">{{ t('auth.login.errors.accountDisabledDesc') }}</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-3 pl-6 text-xs font-medium lg:justify-center lg:gap-2 lg:pl-0">
            <RouterLink :to="ROUTES.ACTIVATE_EMPLOYEE" class="inline-flex min-h-11 items-center underline">
              {{ t('auth.login.activateEmployee') }}
            </RouterLink>
            <RouterLink :to="ROUTES.ACTIVATE_OWNER" class="inline-flex min-h-11 items-center underline">
              {{ t('auth.login.activateOwner') }}
            </RouterLink>
          </div>
        </div>

        <div
          v-else-if="errorKind === 'employment_review'"
          role="alert"
          class="notice mb-5 flex items-start gap-2.5 px-3.5 py-3 text-sm leading-[1.45]"
          data-gs="login-employment-review-alert"
        >
          <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('auth.login.errors.employmentReviewTitle') }}</p>
            <p class="mt-0.5">{{ t('auth.login.errors.employmentReviewDesc') }}</p>
          </div>
        </div>

        <div
          v-else-if="errorKind === 'workspace_disabled'"
          role="alert"
          class="notice mb-5 flex items-start gap-2.5 px-3.5 py-3 text-sm leading-[1.45]"
          data-gs="login-workspace-disabled-alert"
        >
          <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('auth.login.errors.workspaceDisabledTitle') }}</p>
            <p class="mt-0.5">{{ t('auth.login.errors.workspaceDisabledDesc') }}</p>
          </div>
        </div>

        <!-- 429 静态提示：严禁假倒计时，修改邮箱自动解除限流 -->
        <div
          v-else-if="errorKind === 'rate_limited'"
          role="alert"
          class="notice mb-5 flex items-start gap-2.5 px-3.5 py-3 text-sm leading-[1.45]"
          data-gs="login-rate-limited-alert"
        >
          <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" :stroke-width="1.75" />
          <div>
            <p class="font-semibold">{{ t('auth.login.errors.rateLimitedTitle') }}</p>
            <p class="mt-0.5">{{ t('auth.login.errors.rateLimitedDesc') }}</p>
          </div>
        </div>

        <section v-if="needsSecurePreview" data-gs="login-local-preview" aria-labelledby="preview-login-title"
          class="my-auto flex shrink-0 flex-col gap-4 text-sm leading-relaxed">
          <div class="notice space-y-2 rounded-md p-4">
            <h2 id="preview-login-title" class="text-base font-semibold">{{ t('auth.login.previewTitle') }}</h2>
            <p>{{ t('auth.login.previewHelp') }}</p>
          </div>
          <a v-if="secureLogin" :href="secureLogin" rel="noreferrer" referrerpolicy="no-referrer" data-gs="login-open-secure"
            class="gs-motion-press inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-[#2563eb] px-3 py-2 text-center font-semibold text-white hover:bg-cta-hover">
            {{ t('auth.login.previewAction') }}
            <ArrowRight aria-hidden="true" class="size-4 shrink-0" />
          </a>
          <p v-else class="text-sm leading-relaxed text-ink-secondary">{{ t('auth.login.previewOutside') }}</p>
        </section>
        <form
          v-else
          method="post"
          class="grid gap-5 text-[13px] leading-5"
          novalidate
          @submit.prevent="handleSubmit"
        >
          <!-- 企业邮箱 -->
          <div class="space-y-2">
            <label for="login-email" class="block font-medium">
              {{ t('auth.login.emailLabel') }}
            </label>
            <div class="relative">
              <Mail
                class="pointer-events-none absolute top-1/2 left-3.5 size-[18px] -translate-y-1/2 text-(--secondary)"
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
                class="field h-11 rounded-[9px] pl-10 placeholder:text-(--quiet)"
                :aria-describedby="fieldError === 'email' ? 'email-error' : undefined"
              />
            </div>
            <p
              id="email-error"
              role="alert"
              v-if="fieldError === 'email'"
              class="text-xs text-(--error)"
            >
              {{ t('auth.login.validation.emailRequired') }}
            </p>
          </div>

          <!-- 密码输入 + 眼睛切换 + 忘记密码 -->
          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <label for="login-password" class="block font-medium">
                {{ t('auth.login.passwordLabel') }}
              </label>
              <RouterLink
                :to="recoveryLink"
                class="-my-3 inline-flex min-h-11 items-center text-(--link) hover:underline"
                data-gs="login-forgot-password"
              >
                {{ t('auth.login.forgotPassword') }}
              </RouterLink>
            </div>
            <div class="relative">
              <LockKeyhole
                class="pointer-events-none absolute top-1/2 left-3.5 size-[18px] -translate-y-1/2 text-(--secondary)"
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
                class="field h-11 rounded-[9px] pr-12 pl-10 placeholder:text-(--quiet)"
                :aria-describedby="fieldError === 'password' ? 'password-error' : undefined"
              />
              <button
                type="button"
                class="absolute top-0 right-0 grid size-11 cursor-pointer place-items-center rounded-md text-(--secondary)"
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
              class="text-xs text-(--error)"
            >
              {{ t('auth.login.validation.passwordRequired') }}
            </p>
            <p v-if="capsLock" role="status" class="text-xs text-(--secondary)">
              {{ t('auth.login.validation.capsLock') }}
            </p>
          </div>

          <div class="pt-1">
            <UiButton
              type="submit"
              variant="primary"
              size="md"
              :loading="submitting"
              :disabled="rateLimited"
              data-gs="login-submit"
              :class="{ 'rate-limited': rateLimited }"
              class="submit group h-11 w-full gap-2.5 rounded-[9px] text-[15px] disabled:opacity-100"
            >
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
          class="mt-6 flex flex-wrap items-center justify-center gap-x-2 border-t border-(--gs-border-subtle) pt-2.5 text-[13px] text-(--secondary) sm:gap-x-3 [&_a]:inline-flex [&_a]:min-h-11 [&_a]:min-w-11 [&_a]:justify-center [&_a]:items-center [&_a:hover]:underline"
          :aria-label="t('auth.login.accountLinks')"
        >
          <RouterLink :to="ROUTES.ACTIVATE_OWNER" class="gs-motion-press" data-gs="login-link-activate-owner">
            {{ t('auth.login.ownerLink') }}
          </RouterLink>
          <span aria-hidden="true">·</span>
          <RouterLink :to="ROUTES.ACTIVATE_EMPLOYEE" class="gs-motion-press" data-gs="login-link-activate-employee">
            {{ t('auth.login.employeeLink') }}
          </RouterLink>
          <span class="mx-[0.25em] h-[1em] w-px flex-none bg-(--gs-border-strong) opacity-50" aria-hidden="true"></span>
          <RouterLink :to="ROUTES.REGISTER" class="text-(--link)" data-gs="login-link-register">
            {{ t('auth.login.registerLink') }}
          </RouterLink>
        </nav>
      </article>

      <ul class="mt-7 flex max-w-full flex-wrap justify-center gap-x-5 gap-y-2 text-[13px] text-(--quiet) sm:mt-[38px] [&_svg]:size-4">
        <li class="flex items-center gap-2"><Globe aria-hidden="true" />{{ t('auth.login.highlights.sourcing') }}</li>
        <li aria-hidden="true" class="hidden size-[3px] self-center rounded-full bg-(--gs-border-strong) lg:block"></li>
        <li class="flex items-center gap-2"><ShieldCheck aria-hidden="true" />{{ t('auth.login.highlights.verification') }}</li>
        <li aria-hidden="true" class="hidden size-[3px] self-center rounded-full bg-(--gs-border-strong) lg:block"></li>
        <li class="flex items-center gap-2"><Send aria-hidden="true" />{{ t('auth.login.highlights.outreach') }}</li>
      </ul>
    </main>
    <footer class="px-4 pt-3 pb-6 text-center text-xs leading-5 text-(--secondary)">
      © {{ currentYear }} {{ t('common.brand') }} · {{ t('auth.login.footerIsolation') }}
    </footer>
  </div>
</template>

<style scoped>
.login {
  --secondary: #526176;
  --quiet: #607087;
  --link: #2259ce;
  --error: #a12828;
}

:where(.dark, [data-theme='dark']) .login {
  --secondary: #bbc5d6;
  --quiet: #9aa6ba;
  --link: #93bcff;
  --error: #ffa9a9;
}

.active {
  color: var(--gs-ink);
  font-weight: 600;
}

.card {
  box-shadow: 0 1px 2px #18181b0a, 0 18px 48px -16px #18181b17;
}

.notice {
  border-radius: 10px;
  background: var(--gs-surface-subtle);
}

.notice[role='alert'] {
  color: var(--error);
  background: color-mix(in srgb, var(--error) 6%, var(--gs-surface));
}

.field:not([aria-invalid='true']) {
  border-color: var(--gs-border);
  box-shadow: 0 1px 2px #18181b06;
}

.submit {
  background: #2563eb;
  color: white;
  box-shadow: inset 0 1px 1px #ffffff45, 0 2px 4px #2563eb26;
}

.submit:enabled:hover {
  background: #1d4ed8;
}

.submit.rate-limited {
  background: #526176;
  box-shadow: none;
}

.login :is(a, button, input):focus-visible {
  outline: 2px solid var(--link);
  outline-offset: 2px;
}
</style>
