<script setup lang="ts">
import LoginCloudSeaCanvas from './LoginCloudSeaCanvas.vue';
import { loginCloudBrush } from '@/assets/generated';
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
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import { loginAndFetchSession } from '@/api/domains/auth';
import { ApiError } from '@/api/http';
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

const frozen = ref(false);

function onFormFocus(event: FocusEvent) {
  frozen.value = event.target instanceof HTMLInputElement;
}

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
  <div class="login-scroll @container relative flex min-h-svh flex-col">
    <LoginCloudSeaCanvas
      :label="t('auth.login.canvasAriaLabel')"
      :frozen="frozen"
      @explore="frozen = false"
    />
    <div class="column relative mx-auto flex w-full max-w-[500px] flex-1 flex-col px-5 pt-3 pb-6">
      <header class="flex items-center justify-between gap-2">
        <RouterLink :to="ROUTES.LOGIN" class="w-[clamp(122px,10.55vw,168px)]" data-gs="login-brand-logo">
          <img
            class="w-full"
            :src="isDark ? '/logo-wordmark-dark.svg' : '/logo-wordmark.svg'"
            :alt="t('common.brand')"
            width="136"
            height="36"
          />
        </RouterLink>
        <div class="tools flex items-center text-sm whitespace-nowrap">
          <button
            type="button"
            class="inline-flex items-center gap-1.5 px-2"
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
            class="inline-flex"
            :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
            data-gs="login-toggle-theme"
            @click="toggleTheme"
          >
            <Sun v-if="isDark" class="size-[18px]" :stroke-width="1.7" />
            <Moon v-else class="size-[18px]" :stroke-width="1.7" />
          </button>
          <RouterLink
            :to="ROUTES.REGISTER"
            class="hidden sm:inline-flex"
            :title="t('auth.login.headerRegisterLink')"
            :aria-label="t('auth.login.headerRegisterLink')"
            data-gs="login-header-register"
          >
            <UserRoundPlus class="size-[18px]" :stroke-width="1.7" />
          </RouterLink>
        </div>
      </header>
      <main class="mt-6 wrap-anywhere">
        <div class="greeting mb-6">
          <h1 class="flex min-h-[clamp(65px,5.66vw,73px)] items-center">
            <img
              class="-ml-1 w-[clamp(196px,17vw,220px)]"
              v-if="uiPrefs.locale === 'zh-CN' && !isDark"
              :src="loginCloudBrush"
              :alt="t('auth.login.welcomeBack')"
              width="720"
              height="240"
            />
            <span v-else>{{ t('auth.login.welcomeBack') }}</span>
          </h1>
          <p class="mt-2 text-base xl:text-lg">{{ t('auth.login.workspaceSubtitle') }}</p>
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
          v-if="errorKind === 'invalid' || errorKind === 'network'"
          role="alert"
          class="gs-panel-cinnabar mb-5 flex items-start gap-2.5 px-3.5 py-2.5 text-sm leading-[1.45]"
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
          class="gs-panel-brass mb-5 space-y-2 px-3.5 py-3 text-sm leading-[1.45]"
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

        <form
          class="fields grid gap-[clamp(18px,min(1.64vw,2.65vh),28px)] text-base xl:text-lg"
          @focusin="onFormFocus"
          @focusout="frozen = false"
          @input="frozen = true"
          novalidate
          @submit.prevent="handleSubmit"
        >
          <!-- 企业邮箱 -->
          <div class="space-y-2">
            <label for="login-email" class="block font-semibold">
              {{ t('auth.login.emailLabel') }}
            </label>
            <div class="relative">
              <Mail
                class="field-icon pointer-events-none absolute top-1/2 left-[clamp(15px,1.22vw,20px)] size-5 -translate-y-1/2"
                aria-hidden="true"
                :stroke-width="1.7"
              />
              <UiInput
                id="login-email"
                v-model="email"
                type="email"
                autocomplete="username"
                inputmode="email"
                :placeholder="t('auth.login.workEmailHint')"
                :invalid="fieldError === 'email'"
                data-gs="login-email"
                class="field rounded-[10px] text-base"
                :aria-describedby="fieldError === 'email' ? 'email-error' : undefined"
              />
            </div>
            <p
              id="email-error"
              role="alert"
              v-if="fieldError === 'email'"
              class="text-xs text-cinnabar-accent"
            >
              {{ errorDetail }}
            </p>
          </div>

          <!-- 密码输入 + 眼睛切换 + 忘记密码 -->
          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <label for="login-password" class="block font-semibold">
                {{ t('auth.login.passwordLabel') }}
              </label>
              <RouterLink
                :to="ROUTES.RESET_PASSWORD"
                class="forgot text-sm font-medium xl:text-base hover:underline"
                data-gs="login-forgot-password"
              >
                {{ t('auth.login.forgotPassword') }}
              </RouterLink>
            </div>
            <div class="relative">
              <LockKeyhole
                class="field-icon pointer-events-none absolute top-1/2 left-[clamp(15px,1.22vw,20px)] size-5 -translate-y-1/2"
                aria-hidden="true"
                :stroke-width="1.7"
              />
              <UiInput
                id="login-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="current-password"
                :placeholder="t('auth.login.passwordPlaceholder')"
                :invalid="fieldError === 'password'"
                data-gs="login-password"
                class="field rounded-[10px] pr-12 text-base"
                :aria-describedby="fieldError === 'password' ? 'password-error' : undefined"
              />
              <button
                type="button"
                class="eye absolute cursor-pointer top-1/2 right-1 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-md"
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
              {{ errorDetail }}
            </p>
          </div>

          <div class="pt-1.5">
            <UiButton
              type="submit"
              variant="primary"
              size="md"
              :loading="submitting"
              :disabled="rateLimited"
              data-gs="login-submit"
              class="submit group relative w-full gap-3 overflow-hidden rounded-[10px] text-lg font-semibold disabled:opacity-100 xl:text-xl"
            >
              <svg
                v-if="!submitting"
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
              <span>{{ submitting ? t('auth.login.submitting') : t('auth.login.submit') }}</span>
              <ArrowRight
                v-if="!submitting"
                class="size-5 motion-safe:transition-transform motion-safe:group-hover:translate-x-1"
                :stroke-width="1.8"
              />
            </UiButton>
          </div>
        </form>

        <nav
          class="links mt-[clamp(18px,1.65vw,26px)] flex items-center gap-2 text-sm font-medium 2xl:text-base"
          :aria-label="t('auth.login.accountLinks')"
        >
          <RouterLink :to="ROUTES.ACTIVATE_OWNER" data-gs="login-link-activate-owner">
            {{ t('auth.login.ownerLink') }}
          </RouterLink>
          <RouterLink :to="ROUTES.ACTIVATE_EMPLOYEE" data-gs="login-link-activate-employee">
            {{ t('auth.login.employeeLink') }}
          </RouterLink>
          <RouterLink :to="ROUTES.REGISTER" data-gs="login-link-register">
            {{ t('auth.login.registerLink') }}
          </RouterLink>
        </nav>
      </main>
      <footer class="mt-auto pt-7 text-xs leading-relaxed">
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
  --rule: #817662;
  --gold: #b88840;
  --control-height: clamp(48px, min(4.1vw, 6.6vh), 64px);
  background: var(--paper);
  color: var(--ink);
}
[data-theme='dark'] .login-scroll {
  --paper: #1d1815;
  --ink: #fff6e7;
  --muted: #dfd0bf;
  --jade: #90e6da;
  --field: rgb(45 39 34 / 94%);
  --rule: #b9aa96;
  --gold: #dfb679;
}

.tools,
.greeting p,
.field::placeholder,
.eye,
.field-icon,
footer {
  color: var(--muted);
}
.tools :is(button, a) {
  min-width: 36px;
  min-height: 38px;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  cursor: pointer;
}
.tools .active {
  color: var(--ink);
  font-weight: 650;
}
.tools :is(button, a):hover,
.eye:hover {
  background: var(--gs-bg-surface-hover);
  color: var(--jade);
}
.greeting h1 {
  font:
    600 clamp(32px, 2.95vw, 46px)/1.25 Georgia,
    'Songti SC',
    'Noto Serif CJK SC',
    serif;
  letter-spacing: -0.025em;
}
.field,
.submit {
  height: var(--control-height);
}
.field {
  padding-left: clamp(46px, 3.6vw, 58px);
  border-color: var(--rule);
  background: var(--field);
  color: var(--ink);
}
.field:is(:hover, :focus) {
  border-color: var(--jade);
}
.field[aria-invalid='true'] {
  border-color: var(--gs-cinnabar-accent);
}
.field:focus {
  outline: 2px solid var(--jade);
  outline-offset: -2px;
  box-shadow: none;
}
.forgot,
.links {
  color: var(--jade);
}
.links a {
  display: flex;
  align-items: center;
  min-height: 36px;
  overflow-wrap: normal;
}
.links a:not(:last-child) {
  flex: auto;
  gap: 8px;
}
.links a:not(:last-child)::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--gold);
  opacity: 0.46;
}
.links a:hover {
  text-decoration: underline;
}
@container (min-width: 1024px) {
  .column {
    width: clamp(338px, 26.8vw, 456px);
    padding: clamp(34px, calc(35vh - 175px), min(12.8vh, 152px)) 0 clamp(24px, 5vh, 64px);
    margin-right: max(4vw, calc(20.05% - clamp(169px, 13.4vw, 228px)));
  }
  main {
    margin-top: clamp(26px, calc(10.4vh - 40px), 82px);
  }
  .greeting {
    margin-bottom: clamp(24px, min(2.52vw, 4vh), 44px);
  }
}
</style>
