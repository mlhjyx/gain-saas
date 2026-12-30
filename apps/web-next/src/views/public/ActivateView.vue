<script setup lang="ts">
import AuthGlobe from './AuthGlobe.vue';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Moon,
  RefreshCw,
  ShieldAlert,
  Sun,
} from '@lucide/vue';
import { useQuery } from '@tanstack/vue-query';
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import {
  completeEmployeeActivation,
  completeOwnerActivation,
  getEmployeeActivationPolicy,
  getOwnerActivationPolicy,
  sendEmployeeActivationCode,
  sendOwnerActivationCode,
  verifyEmployeeActivationCode,
  verifyOwnerActivationCode,
} from '@/api/domains/auth';
import { ApiError } from '@/api/http';
import { queryKeys, type ActivationKind } from '@/api/query-keys';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES, routeBuilders } from '@/router/navigation';
import { useUiPrefsStore } from '@/stores/uiPrefs';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const uiPrefs = useUiPrefsStore();
const isDark = computed(() => uiPrefs.theme === 'dark');

// 按路由严格区分 owner 与 employee（无 :token 参数）
const kind = computed<ActivationKind>(() =>
  route.path.includes('/activate/owner') ? 'owner' : 'employee',
);

const policyQuery = useQuery({
  queryKey: computed(() => queryKeys.auth.activationPolicy(kind.value)),
  queryFn: ({ signal }) =>
    kind.value === 'owner'
      ? getOwnerActivationPolicy(signal)
      : getEmployeeActivationPolicy(signal),
  staleTime: 0,
  gcTime: 0,
  retry: 1,
});

const verificationAvailable = computed(() => policyQuery.data.value?.verificationAvailable === true);

type StepNumber = 1 | 2 | 3 | 4; // 4 = 完成态（不自动登录）
const step = ref<StepNumber>(1);
const email = ref(typeof route.query.email === 'string' ? route.query.email.trim() : '');
const code = ref('');
// 43 位 ticket 严格仅驻留组件内存 ref，严禁写入 URL 或 localStorage
const ticket = ref<string | null>(null);
const newPassword = ref('');
const confirmPassword = ref('');
const showPassword = ref(false);
const showConfirmPassword = ref(false);
const busy = ref(false);
const errorMessage = ref('');

// 切换 owner/employee 激活路由时彻底重置状态与内存 ticket
watch(kind, () => {
  step.value = 1;
  code.value = '';
  ticket.value = null;
  newPassword.value = '';
  confirmPassword.value = '';
  errorMessage.value = '';
});

// 修改邮箱立即清空内存 ticket
watch(email, () => {
  ticket.value = null;
});

const emailSchema = z.email();
const passwordLengthOk = computed(
  () => newPassword.value.length >= 10 && newPassword.value.length <= 128,
);
const passwordAlnumOk = computed(
  () => /[A-Za-z]/.test(newPassword.value) && /\d/.test(newPassword.value),
);
const passwordMatchOk = computed(
  () => newPassword.value.length > 0 && newPassword.value === confirmPassword.value,
);
const canSubmitPassword = computed(
  () => passwordLengthOk.value && passwordAlnumOk.value && passwordMatchOk.value && Boolean(ticket.value),
);

function mapActivationError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403 || err.code === 'VERIFICATION_FAILED') {
      return t('activate.errors.verificationFailed');
    }
    if (err.status === 429 || err.code === 'RATE_LIMITED') {
      return t('activate.errors.rateLimited');
    }
    return err.message || t('common.unknownError');
  }
  return t('common.networkError');
}

async function handleSendCode() {
  if (busy.value) return;
  errorMessage.value = '';
  const trimmed = email.value.trim();
  if (!emailSchema.safeParse(trimmed).success) {
    errorMessage.value = t('activate.step1.validationEmail');
    return;
  }

  busy.value = true;
  try {
    if (kind.value === 'owner') {
      await sendOwnerActivationCode({ email: trimmed });
    } else {
      await sendEmployeeActivationCode({ email: trimmed });
    }
    email.value = trimmed;
    ticket.value = null;
    step.value = 2;
  } catch (err) {
    errorMessage.value = mapActivationError(err);
  } finally {
    busy.value = false;
  }
}

async function handleVerifyCode() {
  if (busy.value) return;
  errorMessage.value = '';
  const trimmedCode = code.value.trim();
  if (trimmedCode.length < 8) {
    errorMessage.value = t('activate.step2.validationCode');
    return;
  }

  busy.value = true;
  try {
    const res =
      kind.value === 'owner'
        ? await verifyOwnerActivationCode({ email: email.value.trim(), code: trimmedCode })
        : await verifyEmployeeActivationCode({ email: email.value.trim(), code: trimmedCode });
    ticket.value = res.ticket;
    step.value = 3;
  } catch (err) {
    errorMessage.value = mapActivationError(err);
  } finally {
    busy.value = false;
  }
}

async function handleComplete() {
  if (busy.value || !canSubmitPassword.value || !ticket.value) return;
  errorMessage.value = '';

  busy.value = true;
  try {
    const payload = {
      email: email.value.trim(),
      ticket: ticket.value,
      password: newPassword.value,
    };
    if (kind.value === 'owner') {
      await completeOwnerActivation(payload);
    } else {
      await completeEmployeeActivation(payload);
    }
    // 激活完成后清空内存凭据，严禁假登录，诚实引导携带 ?email= 跳 /login
    ticket.value = null;
    newPassword.value = '';
    confirmPassword.value = '';
    step.value = 4;
  } catch (err) {
    errorMessage.value = mapActivationError(err);
  } finally {
    busy.value = false;
  }
}

function goBackToStep1() {
  ticket.value = null;
  code.value = '';
  errorMessage.value = '';
  step.value = 1;
}

function goBackToStep2() {
  ticket.value = null;
  errorMessage.value = '';
  step.value = 2;
}

function proceedToLogin() {
  void router.push(routeBuilders.loginWithEmail(email.value));
}

async function toggleLocale() {
  const next = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  uiPrefs.setLocale(next);
  await loadLocaleMessages(next);
}

function toggleTheme() {
  uiPrefs.setTheme(isDark.value ? 'light' : 'dark');
}

const stepItems = computed(() => [
  { num: 1 as const, label: t('activate.steps.step1') },
  { num: 2 as const, label: t('activate.steps.step2') },
  { num: 3 as const, label: t('activate.steps.step3') },
]);
</script>

<template>
  <div class="flex min-h-screen flex-col bg-canvas text-ink-primary">
    <header class="flex min-h-[60px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2 sm:px-8">
      <RouterLink :to="ROUTES.LOGIN" class="inline-flex items-center">
        <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-7.5 w-auto dark:hidden" />
        <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-7.5 w-auto dark:block" />
      </RouterLink>

      <div class="flex items-center gap-1">
        <RouterLink
          :to="ROUTES.LOGIN"
          class="gs-motion-press inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
          data-gs="activate-back-login"
        >
          <ArrowLeft class="h-3.5 w-3.5" :stroke-width="1.6" />
          <span>{{ t('common.backToLogin') }}</span>
        </RouterLink>

        <button
          type="button"
          class="gs-motion-press inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
          :aria-label="t('common.switchLocale')"
          @click="toggleLocale"
        >
          <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
          <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
        </button>

        <button
          type="button"
          class="gs-motion-press inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
          :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
          @click="toggleTheme"
        >
          <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
          <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
        </button>
      </div>
    </header>
    <div class="grid flex-1 lg:grid-cols-2">
    <main class="gs-route-panel mx-auto my-auto w-full max-w-[496px] px-6 py-10 sm:px-10">
      <section :data-gs="`activate-card-${kind}`">
        <div class="mb-6 flex items-start gap-3.5">
          <div class="min-w-0">
            <h1 class="font-display text-[30px] font-bold leading-[1.2] tracking-[-0.03em] text-ink-primary">
              {{ kind === 'owner' ? t('activate.ownerTitle') : t('activate.employeeTitle') }}
            </h1>
            <p v-if="verificationAvailable" class="mt-1.5 text-sm leading-[1.55] text-ink-muted">
              {{ kind === 'owner' ? t('activate.ownerSubtitle') : t('activate.employeeSubtitle') }}
            </p>
          </div>
        </div>

        <!-- 策略加载态 -->
        <div v-if="policyQuery.isPending.value" class="space-y-3 py-4" data-gs="activate-policy-loading">
          <div class="h-8 w-full rounded-[6px] bg-surface-subtle" />
          <div class="h-10 w-full rounded-[6px] bg-surface-subtle" />
          <p class="text-xs text-ink-muted">{{ t('activate.policyLoading') }}</p>
        </div>

        <!-- 策略查询失败 -->
        <div v-else-if="policyQuery.isError.value" class="gs-panel-cinnabar space-y-3 p-4">
          <p class="text-sm">{{ t('activate.policyError') }}</p>
          <button
            type="button"
            class="gs-motion-press inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-cinnabar-border bg-surface px-3 text-xs font-medium text-cinnabar-ink"
            @click="policyQuery.refetch()"
          >
            <RefreshCw class="h-3.5 w-3.5" :stroke-width="1.75" />
            <span>{{ t('common.retry') }}</span>
          </button>
        </div>

        <!-- 策略降级：verificationAvailable === false -->
        <div v-else-if="!verificationAvailable" class="space-y-4" data-gs="activate-degraded">
          <div class="gs-panel-brass flex items-start gap-3 p-4">
            <AlertTriangle class="mt-0.5 h-5 w-5 shrink-0 text-brass-accent" :stroke-width="1.75" />
            <div>
              <h2 class="text-sm font-semibold">{{ t('activate.degradedTitle') }}</h2>
              <p class="mt-1 text-[13px] leading-[1.6]">
                {{ kind === 'owner' ? t('activate.ownerOffline') : t('activate.employeeOffline') }}
              </p>
            </div>
          </div>
          <RouterLink
            :to="ROUTES.LOGIN"
            class="gs-motion-press inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-border-default bg-surface px-4 text-sm font-medium text-ink-primary hover:bg-surface-hover"
          >
            <ArrowLeft class="h-4 w-4" :stroke-width="1.75" />
            <span>{{ t('common.backToLogin') }}</span>
          </RouterLink>
        </div>

        <!-- 正常 3 步状态机 -->
        <template v-else>
          <!-- 3 步步骤指示轨 -->
          <ol class="mb-6 grid grid-cols-3" :aria-label="kind === 'owner' ? t('activate.ownerTitle') : t('activate.employeeTitle')">
            <li
              v-for="item in stepItems"
              :key="item.num"
              :aria-current="step === item.num ? 'step' : undefined"
              class="relative flex flex-col items-center gap-1.5 text-center"
            >
              <span
                v-if="item.num < 3"
                class="absolute top-3.5 left-1/2 h-px w-full"
                :class="step > item.num ? 'bg-brand-vivid' : 'bg-border-default'"
              />
              <span
                class="gs-tabular relative inline-flex h-7 w-7 items-center justify-center rounded-full border text-xs font-semibold transition-colors"
                :class="
                  step > item.num
                    ? 'border-pine-border bg-pine-bg text-pine-accent'
                    : step === item.num
                      ? 'border-cta bg-cta text-cta-ink'
                      : 'border-border-default bg-surface text-ink-muted'
                "
              >
                <Check v-if="step > item.num" class="h-3.5 w-3.5" :stroke-width="2" />
                <span v-else>{{ item.num }}</span>
              </span>
              <span
                class="text-[11px] font-medium"
                :class="step >= item.num ? 'text-ink-primary' : 'text-ink-muted'"
              >
                {{ item.label }}
              </span>
            </li>
          </ol>

          <div
            v-if="errorMessage"
            role="alert"
            class="gs-panel-cinnabar mb-4 flex items-start gap-2.5 px-3.5 py-2.5 text-[13px]"
            data-gs="activate-error"
          >
            <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
            <span>{{ errorMessage }}</span>
          </div>

          <!-- Step 1：获取验证码 -->
          <form v-if="step === 1" class="space-y-4" novalidate @submit.prevent="handleSendCode">
            <div class="space-y-1.5">
              <label for="act-email" class="block text-[13px] font-medium text-ink-primary">
                {{ t('activate.step1.emailLabel') }}
              </label>
              <input
                id="act-email"
                v-model="email"
                type="email"
                inputmode="email"
                autocomplete="username"
                :placeholder="t('activate.step1.emailPlaceholder')"
                data-gs="activate-email"
                class="h-10 w-full rounded-[6px] border border-border-default bg-surface px-3.5 text-base text-ink-primary placeholder:text-ink-muted sm:text-sm"
              />
            </div>

            <p class="text-xs leading-[1.5] text-ink-muted">
              {{ t('activate.step1.hint') }}
            </p>

            <button
              type="submit"
              :disabled="busy"
              data-gs="activate-send-code"
              class="gs-pressable inline-flex h-11 w-full items-center justify-center gap-2 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta hover:bg-cta-hover disabled:opacity-55"
            >
              <Loader2 v-if="busy" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
              <span>{{ busy ? t('activate.step1.submitting') : t('activate.step1.submit') }}</span>
            </button>
          </form>

          <!-- Step 2：核对 8 位码换内存 ticket -->
          <form v-else-if="step === 2" class="space-y-4" novalidate @submit.prevent="handleVerifyCode">
            <div class="gs-panel-pine px-3.5 py-2.5 text-xs leading-[1.5]">
              {{ t('activate.step2.sentNotice', { email }) }}
            </div>

            <div class="space-y-1.5">
              <label for="act-code" class="block text-[13px] font-medium text-ink-primary">
                {{ t('activate.step2.codeLabel') }}
              </label>
              <input
                id="act-code"
                v-model="code"
                type="text"
                maxlength="16"
                autocomplete="one-time-code"
                :placeholder="t('activate.step2.codePlaceholder')"
                data-gs="activate-code"
                class="h-11 w-full rounded-[6px] border border-border-default bg-surface px-4 text-center font-mono text-lg font-semibold tracking-[0.18em] text-ink-primary placeholder:font-sans placeholder:text-sm placeholder:font-normal placeholder:tracking-normal placeholder:text-ink-muted"
              />
            </div>

            <button
              type="submit"
              :disabled="busy"
              data-gs="activate-verify-code"
              class="gs-pressable inline-flex h-11 w-full items-center justify-center gap-2 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta hover:bg-cta-hover disabled:opacity-55"
            >
              <Loader2 v-if="busy" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
              <span>{{ busy ? t('activate.step2.verifying') : t('activate.step2.verifyBtn') }}</span>
            </button>

            <div class="flex items-center justify-between pt-1 text-xs">
              <button
                type="button"
                class="gs-motion-press font-medium text-ink-secondary hover:text-ink-primary hover:underline"
                @click="goBackToStep1"
              >
                {{ t('activate.step2.changeEmail') }}
              </button>
              <button
                type="button"
                :disabled="busy"
                class="gs-motion-press font-medium text-brand-primary hover:text-brand-hover hover:underline disabled:opacity-55"
                @click="handleSendCode"
              >
                {{ t('activate.step2.resendBtn') }}
              </button>
            </div>
          </form>

          <!-- Step 3：设置 10–128 位含字母数字新密码 -->
          <form v-else-if="step === 3" class="space-y-4" novalidate @submit.prevent="handleComplete">
            <div class="space-y-1.5">
              <label for="act-password" class="block text-[13px] font-medium text-ink-primary">
                {{ t('activate.step3.passwordLabel') }}
              </label>
              <div class="relative">
                <input
                  id="act-password"
                  v-model="newPassword"
                  :type="showPassword ? 'text' : 'password'"
                  autocomplete="new-password"
                  :placeholder="t('activate.step3.passwordPlaceholder')"
                  data-gs="activate-new-password"
                  class="h-10 w-full rounded-[6px] border border-border-default bg-surface pl-3.5 pr-10 text-base text-ink-primary placeholder:text-ink-muted sm:text-sm"
                />
                <button
                  type="button"
                  class="gs-motion-press absolute top-1/2 right-1.5 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-[4px] text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
                  :aria-label="showPassword ? t('auth.login.hidePassword') : t('auth.login.showPassword')"
                  @click="showPassword = !showPassword"
                >
                  <EyeOff v-if="showPassword" class="h-4 w-4" :stroke-width="1.6" />
                  <Eye v-else class="h-4 w-4" :stroke-width="1.6" />
                </button>
              </div>
            </div>

            <div class="space-y-1.5">
              <label for="act-confirm" class="block text-[13px] font-medium text-ink-primary">
                {{ t('activate.step3.confirmLabel') }}
              </label>
              <div class="relative">
                <input
                  id="act-confirm"
                  v-model="confirmPassword"
                  :type="showConfirmPassword ? 'text' : 'password'"
                  autocomplete="new-password"
                  :placeholder="t('activate.step3.confirmPlaceholder')"
                  data-gs="activate-confirm-password"
                  class="h-10 w-full rounded-[6px] border border-border-default bg-surface pl-3.5 pr-10 text-base text-ink-primary placeholder:text-ink-muted sm:text-sm"
                />
                <button
                  type="button"
                  class="gs-motion-press absolute top-1/2 right-1.5 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-[4px] text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
                  :aria-label="showConfirmPassword ? t('auth.login.hidePassword') : t('auth.login.showPassword')"
                  @click="showConfirmPassword = !showConfirmPassword"
                >
                  <EyeOff v-if="showConfirmPassword" class="h-4 w-4" :stroke-width="1.6" />
                  <Eye v-else class="h-4 w-4" :stroke-width="1.6" />
                </button>
              </div>
            </div>

            <!-- 实时密码达标自检行 -->
            <ul class="gs-tray space-y-1.5 p-3 text-xs">
              <li
                class="flex items-center gap-2"
                :class="passwordLengthOk ? 'text-pine-accent font-medium' : 'text-ink-muted'"
              >
                <Check class="h-3.5 w-3.5 shrink-0" :stroke-width="2" />
                <span>{{ t('activate.step3.ruleLength') }}</span>
              </li>
              <li
                class="flex items-center gap-2"
                :class="passwordAlnumOk ? 'text-pine-accent font-medium' : 'text-ink-muted'"
              >
                <Check class="h-3.5 w-3.5 shrink-0" :stroke-width="2" />
                <span>{{ t('activate.step3.ruleAlnum') }}</span>
              </li>
              <li
                class="flex items-center gap-2"
                :class="passwordMatchOk ? 'text-pine-accent font-medium' : 'text-ink-muted'"
              >
                <Check class="h-3.5 w-3.5 shrink-0" :stroke-width="2" />
                <span>{{ t('activate.step3.ruleMatch') }}</span>
              </li>
            </ul>

            <button
              type="submit"
              :disabled="busy || !canSubmitPassword"
              data-gs="activate-complete"
              class="gs-pressable inline-flex h-11 w-full items-center justify-center gap-2 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta hover:bg-cta-hover disabled:cursor-not-allowed disabled:opacity-55"
            >
              <Loader2 v-if="busy" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
              <span>{{ busy ? t('activate.step3.submitting') : t('activate.step3.submit') }}</span>
            </button>

            <button
              type="button"
              class="block w-full text-center text-xs font-medium text-ink-secondary hover:text-ink-primary hover:underline"
              @click="goBackToStep2"
            >
              {{ t('activate.step3.backToCode') }}
            </button>
          </form>

          <!-- Step 4：完成态（诚实披露不自动登录，带 ?email= 跳 /login） -->
          <div v-else class="space-y-5" data-gs="activate-complete-card">
            <div class="gs-panel-pine flex items-start gap-3 p-4">
              <CheckCircle2 class="mt-0.5 h-5 w-5 shrink-0 text-pine-accent" :stroke-width="1.75" />
              <div>
                <h2 class="text-sm font-semibold">{{ t('activate.complete.title') }}</h2>
                <p class="mt-1 text-[13px] leading-[1.6]">{{ t('activate.complete.description') }}</p>
              </div>
            </div>

            <button
              type="button"
              data-gs="activate-go-login"
              class="gs-pressable inline-flex h-11 w-full items-center justify-center gap-2 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta hover:bg-cta-hover"
              @click="proceedToLogin"
            >
              <span>{{ t('activate.complete.goLogin') }}</span>
              <ArrowRight class="h-4 w-4" :stroke-width="1.75" />
            </button>
          </div>
        </template>

        <!-- 切换负责人 / 员工激活入口 -->
        <div v-if="step !== 4" class="mt-6 border-t border-border-subtle pt-4 text-center text-xs">
          <RouterLink
            :to="kind === 'owner' ? ROUTES.ACTIVATE_EMPLOYEE : ROUTES.ACTIVATE_OWNER"
            class="font-medium text-brand-primary hover:text-brand-hover hover:underline"
            data-gs="activate-switch-kind"
          >
            {{ kind === 'owner' ? t('activate.switchToEmployee') : t('activate.switchToOwner') }}
          </RouterLink>
        </div>
      </section>
    <footer class="mt-10 text-center text-xs text-ink-muted">
      © {{ new Date().getFullYear() }} {{ t('common.brand') }} · {{ t('auth.login.footerIsolation') }}
    </footer>
    </main>
    <AuthGlobe />
    </div>
  </div>
</template>
