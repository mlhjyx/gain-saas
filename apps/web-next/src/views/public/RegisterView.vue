<script setup lang="ts">
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Globe,
  Moon,
  RefreshCw,
  ShieldAlert,
  Sun,
} from '@lucide/vue';
import { useQuery } from '@tanstack/vue-query';
import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui';
import { computed, onUnmounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import {
  getRegistrationPolicy,
  queryRegistrationProgress,
  sendRegistrationCode,
  submitRegistration,
  submitRegistrationSupplement,
  type RegistrationProgressResult,
} from '@/api/domains/auth';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { GainosOpticalIcon } from '@/assets/brand';
import { loginHalftoneGlobeUrl } from '@/assets/generated';
import { UiButton, UiInput } from '@/components/ui';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES } from '@/router/navigation';
import { useUiPrefsStore } from '@/stores/uiPrefs';
import { copyText } from '@/utils/clipboard';

const { t } = useI18n();
const uiPrefs = useUiPrefsStore();
const isDark = computed(() => uiPrefs.theme === 'dark');

type RegisterTab = 'apply' | 'progress' | 'supplement';
const activeTab = ref<RegisterTab>('apply');

function newUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// 进页策略门禁：GET /api/auth/registration-policy
const policyQuery = useQuery({
  queryKey: queryKeys.auth.registrationPolicy(),
  queryFn: ({ signal }) => getRegistrationPolicy(signal),
  staleTime: 60_000,
  retry: 1,
});

const policy = computed(() => policyQuery.data.value ?? null);
const inviteCodeRequired = computed(() => policy.value?.inviteCodeRequired === true);
const verificationAvailable = computed(() => policy.value?.verificationAvailable === true);

// ── Tab 1: 提交入驻申请 ──
const companyName = ref('');
const email = ref('');
const region = ref('');
const registrationNumber = ref('');
const inviteCode = ref('');
const applyRequestId = ref(newUuidV4());
const applySubmitting = ref(false);
const applyError = ref('');
const applyFieldError = ref<'companyName' | 'email' | 'inviteCode' | null>(null);
const receiptReference = ref<string | null>(null);
const copiedReference = ref(false);
const retryCountdown = ref(0);
let countdownTimer: ReturnType<typeof setInterval> | null = null;

function clearCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function startCountdown(seconds: number) {
  clearCountdown();
  retryCountdown.value = Math.max(1, Math.ceil(seconds));
  countdownTimer = setInterval(() => {
    if (retryCountdown.value <= 1) {
      retryCountdown.value = 0;
      clearCountdown();
    } else {
      retryCountdown.value -= 1;
    }
  }, 1000);
}

onUnmounted(clearCountdown);

// 表单任意字段变动自动换新 requestId（网络抖动重放则复用同一 requestId）
watch([companyName, email, region, registrationNumber, inviteCode], () => {
  applyRequestId.value = newUuidV4();
  applyFieldError.value = null;
});

const emailSchema = z.email();

async function handleApplySubmit() {
  if (applySubmitting.value || retryCountdown.value > 0 || !policy.value) return;
  applyError.value = '';
  applyFieldError.value = null;

  const trimmedCompany = companyName.value.trim();
  const trimmedEmail = email.value.trim();
  const trimmedInvite = inviteCode.value.trim();

  if (trimmedCompany.length < 2) {
    applyFieldError.value = 'companyName';
    applyError.value = t('register.apply.validation.companyNameRequired');
    return;
  }
  if (!emailSchema.safeParse(trimmedEmail).success) {
    applyFieldError.value = 'email';
    applyError.value = t('register.apply.validation.emailInvalid');
    return;
  }
  if (inviteCodeRequired.value && !trimmedInvite) {
    applyFieldError.value = 'inviteCode';
    applyError.value = t('register.apply.validation.inviteCodeRequired');
    return;
  }

  applySubmitting.value = true;
  try {
    const result = await submitRegistration({
      requestId: applyRequestId.value,
      companyName: trimmedCompany,
      email: trimmedEmail,
      ...(region.value.trim() ? { region: region.value.trim() } : {}),
      ...(registrationNumber.value.trim() ? { registrationNumber: registrationNumber.value.trim() } : {}),
      ...(inviteCodeRequired.value ? { inviteCode: trimmedInvite } : {}),
    });
    receiptReference.value = result.reference;
    progressRef.value = result.reference;
    progressEmail.value = trimmedEmail;
    suppRef.value = result.reference;
    suppEmail.value = trimmedEmail;
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 409 && err.code === 'IDEMPOTENCY_CONFLICT') {
        applyRequestId.value = newUuidV4();
        applyError.value = t('register.apply.errors.idempotencyConflict');
      } else if (err.status === 429) {
        if (err.retryAfterSeconds) {
          startCountdown(err.retryAfterSeconds);
          applyError.value = t('register.apply.errors.rateLimited', { seconds: err.retryAfterSeconds });
        } else {
          applyError.value = err.message || t('activate.errors.rateLimited');
        }
      } else {
        applyError.value = err.message || t('common.unknownError');
      }
    } else {
      applyError.value = t('common.networkError');
    }
  } finally {
    applySubmitting.value = false;
  }
}

async function copyReference() {
  if (!receiptReference.value) return;
  const ok = await copyText(receiptReference.value);
  if (ok) {
    copiedReference.value = true;
    setTimeout(() => {
      copiedReference.value = false;
    }, 2000);
  }
}

function resetApplyForm() {
  receiptReference.value = null;
  companyName.value = '';
  email.value = '';
  region.value = '';
  registrationNumber.value = '';
  inviteCode.value = '';
  applyRequestId.value = newUuidV4();
  applyError.value = '';
}

// ── Tab 2: 查进度 ──
const progressRef = ref('');
const progressEmail = ref('');
const progressCode = ref('');
const progressSendingCode = ref(false);
const progressCodeSent = ref(false);
const progressQuerying = ref(false);
const progressError = ref('');
const progressResult = ref<RegistrationProgressResult | null>(null);

async function handleSendProgressCode() {
  if (progressSendingCode.value) return;
  progressError.value = '';
  const refVal = progressRef.value.trim();
  const mailVal = progressEmail.value.trim();
  if (!refVal) {
    progressError.value = t('register.progress.validation.referenceRequired');
    return;
  }
  if (!emailSchema.safeParse(mailVal).success) {
    progressError.value = t('register.progress.validation.emailInvalid');
    return;
  }
  progressSendingCode.value = true;
  try {
    await sendRegistrationCode({ reference: refVal, email: mailVal, purpose: 'progress' });
    progressCodeSent.value = true;
  } catch (err) {
    progressError.value = err instanceof ApiError ? err.message : t('common.networkError');
  } finally {
    progressSendingCode.value = false;
  }
}

async function handleQueryProgress() {
  if (progressQuerying.value) return;
  progressError.value = '';
  const refVal = progressRef.value.trim();
  const mailVal = progressEmail.value.trim();
  const codeVal = progressCode.value.trim();
  if (!refVal) {
    progressError.value = t('register.progress.validation.referenceRequired');
    return;
  }
  if (!emailSchema.safeParse(mailVal).success) {
    progressError.value = t('register.progress.validation.emailInvalid');
    return;
  }
  if (!codeVal) {
    progressError.value = t('register.progress.validation.codeRequired');
    return;
  }

  progressQuerying.value = true;
  try {
    progressResult.value = await queryRegistrationProgress({
      reference: refVal,
      email: mailVal,
      code: codeVal,
    });
  } catch (err) {
    progressError.value = err instanceof ApiError ? err.message : t('common.networkError');
  } finally {
    progressQuerying.value = false;
  }
}

function jumpToSupplement() {
  suppRef.value = progressRef.value.trim();
  suppEmail.value = progressEmail.value.trim();
  activeTab.value = 'supplement';
}

// ── Tab 3: 补件 ──
const suppRef = ref('');
const suppEmail = ref('');
const suppCode = ref('');
const suppText = ref('');
const suppRequestId = ref(newUuidV4());
const suppSendingCode = ref(false);
const suppCodeSent = ref(false);
const suppSubmitting = ref(false);
const suppError = ref('');
const suppClosed = ref(false);
const suppResult = ref<RegistrationProgressResult | null>(null);

watch([suppRef, suppEmail, suppCode, suppText], () => {
  suppRequestId.value = newUuidV4();
});

async function handleSendSuppCode() {
  if (suppSendingCode.value || suppClosed.value) return;
  suppError.value = '';
  const refVal = suppRef.value.trim();
  const mailVal = suppEmail.value.trim();
  if (!refVal) {
    suppError.value = t('register.progress.validation.referenceRequired');
    return;
  }
  if (!emailSchema.safeParse(mailVal).success) {
    suppError.value = t('register.progress.validation.emailInvalid');
    return;
  }
  suppSendingCode.value = true;
  try {
    await sendRegistrationCode({ reference: refVal, email: mailVal, purpose: 'supplement' });
    suppCodeSent.value = true;
  } catch (err) {
    suppError.value = err instanceof ApiError ? err.message : t('common.networkError');
  } finally {
    suppSendingCode.value = false;
  }
}

async function handleSubmitSupplement() {
  if (suppSubmitting.value || suppClosed.value) return;
  suppError.value = '';
  const refVal = suppRef.value.trim();
  const mailVal = suppEmail.value.trim();
  const codeVal = suppCode.value.trim();
  const textVal = suppText.value.trim();
  if (!refVal) {
    suppError.value = t('register.progress.validation.referenceRequired');
    return;
  }
  if (!emailSchema.safeParse(mailVal).success) {
    suppError.value = t('register.progress.validation.emailInvalid');
    return;
  }
  if (!codeVal) {
    suppError.value = t('register.progress.validation.codeRequired');
    return;
  }
  if (!textVal || textVal.length > 2000) {
    suppError.value = t('register.supplement.validation.textRequired');
    return;
  }

  suppSubmitting.value = true;
  try {
    suppResult.value = await submitRegistrationSupplement({
      reference: refVal,
      email: mailVal,
      code: codeVal,
      requestId: suppRequestId.value,
      text: textVal,
    });
    suppText.value = '';
    suppRequestId.value = newUuidV4();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409 && err.code === 'APPLICATION_CLOSED') {
      suppClosed.value = true;
      suppError.value = t('register.supplement.closedError');
    } else if (err instanceof ApiError) {
      suppError.value = err.message || t('common.unknownError');
    } else {
      suppError.value = t('common.networkError');
    }
  } finally {
    suppSubmitting.value = false;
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

const roadmapSteps = computed(() => [
  {
    num: t('register.roadmap.steps.step1Num'),
    title: t('register.roadmap.steps.step1Title'),
    desc: t('register.roadmap.steps.step1Desc'),
  },
  {
    num: t('register.roadmap.steps.step2Num'),
    title: t('register.roadmap.steps.step2Title'),
    desc: t('register.roadmap.steps.step2Desc'),
  },
  {
    num: t('register.roadmap.steps.step3Num'),
    title: t('register.roadmap.steps.step3Title'),
    desc: t('register.roadmap.steps.step3Desc'),
  },
]);
</script>

<template>
  <div class="min-h-screen bg-canvas px-4 py-6 text-ink-primary sm:px-8">
    <div class="mx-auto flex w-full max-w-[1140px] flex-col gap-8">
      <!-- 极净无框顶栏 -->
      <header class="flex items-center justify-between gap-4">
        <RouterLink :to="ROUTES.LOGIN" class="inline-flex items-center">
          <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-7 w-auto dark:hidden" />
          <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-7 w-auto dark:block" />
        </RouterLink>

        <div class="flex items-center gap-1">
          <RouterLink
            :to="ROUTES.LOGIN"
            class="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
            data-gs="register-back-login"
          >
            <ArrowLeft class="h-3.5 w-3.5" :stroke-width="1.6" />
            <span>{{ t('common.backToLogin') }}</span>
          </RouterLink>

          <button
            type="button"
            class="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink-primary"
            :aria-label="t('common.switchLocale')"
            data-gs="register-toggle-locale"
            @click="toggleLocale"
          >
            <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
            <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
          </button>

          <button
            type="button"
            class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink-primary"
            :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
            data-gs="register-toggle-theme"
            @click="toggleTheme"
          >
            <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
            <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
          </button>
        </div>
      </header>

      <!-- 主双栏：左极净表单 + 右风格 3 暖象牙半调经纬透明路线舞台 -->
      <div class="grid grid-cols-1 gap-8 lg:grid-cols-12 lg:items-stretch">
        <!-- 左栏：无重边框舒展表单区 -->
        <main class="py-2 lg:col-span-7 lg:pr-4">
          <div class="mb-6">
            <h1 class="font-display text-[28px] font-semibold leading-[1.2] tracking-[-0.03em] text-ink-primary">
              {{ t('register.title') }}
            </h1>
            <p class="mt-2 text-sm leading-[1.55] text-ink-muted">
              {{ t('register.subtitle') }}
            </p>
          </div>

          <!-- 3-Tab 柔雾分段切换器（Reka UI Tabs 无障碍实现） -->
          <TabsRoot v-model="activeTab" class="w-full">
            <TabsList
              class="mb-6 grid w-full grid-cols-3 gap-1 rounded-[10px] bg-surface-subtle p-1"
              data-gs="register-tabs"
            >
              <TabsTrigger
                value="apply"
                data-gs="register-tab-apply"
                class="h-8.5 rounded-[7px] px-2 text-xs font-medium text-ink-secondary transition-all duration-150 data-[state=active]:bg-surface data-[state=active]:text-ink-primary data-[state=active]:shadow-level-1 sm:text-[13px]"
              >
                {{ t('register.tabs.apply') }}
              </TabsTrigger>
              <TabsTrigger
                value="progress"
                data-gs="register-tab-progress"
                class="h-8.5 rounded-[7px] px-2 text-xs font-medium text-ink-secondary transition-all duration-150 data-[state=active]:bg-surface data-[state=active]:text-ink-primary data-[state=active]:shadow-level-1 sm:text-[13px]"
              >
                {{ t('register.tabs.progress') }}
              </TabsTrigger>
              <TabsTrigger
                value="supplement"
                data-gs="register-tab-supplement"
                class="h-8.5 rounded-[7px] px-2 text-xs font-medium text-ink-secondary transition-all duration-150 data-[state=active]:bg-surface data-[state=active]:text-ink-primary data-[state=active]:shadow-level-1 sm:text-[13px]"
              >
                {{ t('register.tabs.supplement') }}
              </TabsTrigger>
            </TabsList>

            <!-- 策略加载骨架态 -->
            <div v-if="policyQuery.isPending.value" class="space-y-4 py-4" data-gs="register-policy-skeleton">
              <div class="h-4 w-36 rounded bg-surface-subtle" />
              <div class="h-10 w-full rounded-[10px] bg-surface-subtle" />
              <div class="h-4 w-44 rounded bg-surface-subtle" />
              <div class="h-10 w-full rounded-[10px] bg-surface-subtle" />
              <div class="h-10 w-40 rounded-[10px] bg-surface-subtle" />
              <p class="text-xs text-ink-muted">{{ t('register.policyLoading') }}</p>
            </div>

            <!-- 策略加载失败重试态 -->
            <div v-else-if="policyQuery.isError.value" class="gs-panel-cinnabar space-y-3 p-4">
              <div class="flex items-start gap-2.5 text-sm">
                <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
                <span>{{ t('register.policyError') }}</span>
              </div>
              <UiButton variant="outline" size="xs" @click="policyQuery.refetch()">
                <RefreshCw class="h-3.5 w-3.5" :stroke-width="1.75" />
                <span>{{ t('common.retry') }}</span>
              </UiButton>
            </div>

            <!-- Tab 1: 提交申请 -->
            <div v-else-if="activeTab === 'apply'">
              <!-- 202 受理回执卡 -->
              <div v-if="receiptReference" class="space-y-5" data-gs="register-receipt-card">
                <div class="gs-panel-pine flex items-start gap-3 p-4">
                  <CheckCircle2 class="mt-0.5 h-5 w-5 shrink-0 text-pine-accent" :stroke-width="1.75" />
                  <div>
                    <h2 class="text-sm font-semibold">{{ t('register.apply.receiptTitle') }}</h2>
                    <p class="mt-1 text-[13px] leading-[1.5]">{{ t('register.apply.receiptDesc') }}</p>
                  </div>
                </div>

                <div class="gs-tray p-5">
                  <p class="text-xs font-medium text-ink-muted">{{ t('register.apply.referenceLabel') }}</p>
                  <div class="mt-2 flex flex-wrap items-center justify-between gap-3">
                    <code class="gs-tabular font-mono text-[22px] font-semibold tracking-wide text-ink-primary">
                      {{ receiptReference }}
                    </code>
                    <UiButton
                      :variant="copiedReference ? 'emerald' : 'outline'"
                      size="xs"
                      data-gs="register-copy-reference"
                      @click="copyReference"
                    >
                      <Check v-if="copiedReference" class="h-3.5 w-3.5" :stroke-width="1.75" />
                      <Copy v-else class="h-3.5 w-3.5" :stroke-width="1.6" />
                      <span>{{ copiedReference ? t('common.copied') : t('register.apply.copyReference') }}</span>
                    </UiButton>
                  </div>
                </div>

                <p class="text-[13px] leading-[1.55] text-ink-secondary">
                  {{ t('register.apply.nextHint') }}
                </p>

                <div class="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
                  <RouterLink
                    :to="ROUTES.ACTIVATE_OWNER"
                    class="inline-flex h-10 items-center gap-1.5 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta transition-colors hover:bg-cta-hover"
                    data-gs="register-receipt-go-activate"
                  >
                    <span>{{ t('register.apply.goOwnerActivate') }}</span>
                    <ArrowRight class="h-4 w-4" :stroke-width="1.75" />
                  </RouterLink>
                  <button
                    type="button"
                    class="text-xs font-medium text-ink-secondary hover:text-ink-primary hover:underline"
                    @click="resetApplyForm"
                  >
                    {{ t('register.apply.submitAnother') }}
                  </button>
                </div>
              </div>

              <!-- 申请表单 -->
              <form v-else class="space-y-4" novalidate @submit.prevent="handleApplySubmit">
                <div
                  v-if="applyError"
                  role="alert"
                  class="gs-panel-cinnabar flex items-start gap-2.5 px-3.5 py-2.5 text-[13px]"
                  data-gs="register-apply-error"
                >
                  <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
                  <span class="gs-tabular">
                    {{
                      retryCountdown > 0
                        ? t('register.apply.errors.rateLimited', { seconds: retryCountdown })
                        : applyError
                    }}
                  </span>
                </div>

                <div class="space-y-1.5">
                  <label for="reg-company" class="block text-[13px] font-medium text-ink-primary">
                    {{ t('register.apply.companyNameLabel') }}
                    <span class="text-cinnabar-accent">*</span>
                  </label>
                  <UiInput
                    id="reg-company"
                    v-model="companyName"
                    type="text"
                    maxlength="160"
                    :placeholder="t('register.apply.companyNamePlaceholder')"
                    :invalid="applyFieldError === 'companyName'"
                    data-gs="register-company-name"
                    class="h-10.5 text-base sm:text-sm"
                  />
                </div>

                <div class="space-y-1.5">
                  <label for="reg-email" class="block text-[13px] font-medium text-ink-primary">
                    {{ t('register.apply.emailLabel') }}
                    <span class="text-cinnabar-accent">*</span>
                  </label>
                  <UiInput
                    id="reg-email"
                    v-model="email"
                    type="email"
                    inputmode="email"
                    :placeholder="t('register.apply.emailPlaceholder')"
                    :invalid="applyFieldError === 'email'"
                    data-gs="register-email"
                    class="h-10.5 text-base sm:text-sm"
                  />
                </div>

                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div class="space-y-1.5">
                    <label for="reg-region" class="flex items-center justify-between text-[13px] font-medium text-ink-primary">
                      <span>{{ t('register.apply.regionLabel') }}</span>
                      <span class="text-xs font-normal text-ink-muted">{{ t('common.optional') }}</span>
                    </label>
                    <UiInput
                      id="reg-region"
                      v-model="region"
                      type="text"
                      maxlength="80"
                      :placeholder="t('register.apply.regionPlaceholder')"
                      data-gs="register-region"
                      class="h-10.5 text-base sm:text-sm"
                    />
                  </div>

                  <div class="space-y-1.5">
                    <label for="reg-number" class="flex items-center justify-between text-[13px] font-medium text-ink-primary">
                      <span>{{ t('register.apply.regNumberLabel') }}</span>
                      <span class="text-xs font-normal text-ink-muted">{{ t('common.optional') }}</span>
                    </label>
                    <UiInput
                      id="reg-number"
                      v-model="registrationNumber"
                      type="text"
                      maxlength="80"
                      :placeholder="t('register.apply.regNumberPlaceholder')"
                      data-gs="register-reg-number"
                      class="h-10.5 text-base sm:text-sm"
                    />
                  </div>
                </div>

                <!-- 仅 inviteCodeRequired=true 时才展示并提交邀请码 -->
                <div v-if="inviteCodeRequired" class="space-y-1.5">
                  <label for="reg-invite" class="block text-[13px] font-medium text-ink-primary">
                    {{ t('register.apply.inviteCodeLabel') }}
                    <span class="text-cinnabar-accent">*</span>
                  </label>
                  <UiInput
                    id="reg-invite"
                    v-model="inviteCode"
                    type="text"
                    maxlength="64"
                    :placeholder="t('register.apply.inviteCodePlaceholder')"
                    :invalid="applyFieldError === 'inviteCode'"
                    data-gs="register-invite-code"
                    class="h-10.5 font-mono text-base placeholder:font-sans sm:text-sm"
                  />
                </div>

                <div class="pt-1.5">
                  <UiButton
                    type="submit"
                    variant="primary"
                    size="md"
                    :loading="applySubmitting"
                    :disabled="retryCountdown > 0"
                    data-gs="register-apply-submit"
                    class="h-11 w-full rounded-[10px] text-[15px]"
                  >
                    <span>
                      {{
                        applySubmitting
                          ? t('register.apply.submitting')
                          : retryCountdown > 0
                            ? t('register.apply.errors.rateLimited', { seconds: retryCountdown })
                            : t('register.apply.submit')
                      }}
                    </span>
                  </UiButton>
                </div>
              </form>
            </div>

            <!-- Tab 2 & Tab 3 通道关闭前置诚实降级卡（绝不放空表单撞 503） -->
            <div v-else-if="!verificationAvailable" class="space-y-4 py-2" data-gs="register-verification-degraded">
              <div class="gs-panel-brass flex items-start gap-3 p-4">
                <AlertTriangle class="mt-0.5 h-5 w-5 shrink-0 text-brass-accent" :stroke-width="1.75" />
                <div>
                  <h2 class="text-sm font-semibold">{{ t('register.degraded.title') }}</h2>
                  <p class="mt-1 text-[13px] leading-[1.6]">{{ t('register.degraded.description') }}</p>
                </div>
              </div>
              <UiButton variant="outline" size="sm" @click="activeTab = 'apply'">
                <ArrowLeft class="h-3.5 w-3.5" :stroke-width="1.6" />
                <span>{{ t('register.degraded.backToApply') }}</span>
              </UiButton>
            </div>

            <!-- Tab 2: 查进度 -->
            <div v-else-if="activeTab === 'progress'" class="space-y-4">
              <div v-if="progressError" role="alert" class="gs-panel-cinnabar flex items-start gap-2.5 px-3.5 py-2.5 text-[13px]">
                <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
                <span>{{ progressError }}</span>
              </div>

              <div v-if="progressCodeSent" role="status" class="gs-panel-pine px-3.5 py-2.5 text-[13px]">
                {{ t('register.progress.codeSentHint') }}
              </div>

              <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div class="space-y-1.5">
                  <label for="prog-ref" class="block text-[13px] font-medium text-ink-primary">
                    {{ t('register.progress.referenceLabel') }}
                  </label>
                  <UiInput
                    id="prog-ref"
                    v-model="progressRef"
                    type="text"
                    :placeholder="t('register.progress.referencePlaceholder')"
                    class="font-mono placeholder:font-sans"
                  />
                </div>
                <div class="space-y-1.5">
                  <label for="prog-email" class="block text-[13px] font-medium text-ink-primary">
                    {{ t('register.progress.emailLabel') }}
                  </label>
                  <UiInput
                    id="prog-email"
                    v-model="progressEmail"
                    type="email"
                    :placeholder="t('register.progress.emailPlaceholder')"
                  />
                </div>
              </div>

              <div class="space-y-1.5">
                <label for="prog-code" class="block text-[13px] font-medium text-ink-primary">
                  {{ t('register.progress.codeLabel') }}
                </label>
                <div class="flex gap-2">
                  <UiInput
                    id="prog-code"
                    v-model="progressCode"
                    type="text"
                    maxlength="16"
                    :placeholder="t('register.progress.codePlaceholder')"
                    class="flex-1 font-mono tracking-[0.14em] placeholder:font-sans placeholder:tracking-normal"
                  />
                  <UiButton
                    variant="outline"
                    size="md"
                    :loading="progressSendingCode"
                    class="shrink-0"
                    @click="handleSendProgressCode"
                  >
                    {{ progressSendingCode ? t('register.progress.sendingCode') : t('register.progress.sendCode') }}
                  </UiButton>
                </div>
              </div>

              <UiButton
                variant="primary"
                size="md"
                :loading="progressQuerying"
                class="h-11 w-full rounded-[10px]"
                @click="handleQueryProgress"
              >
                {{ progressQuerying ? t('register.progress.querying') : t('register.progress.queryBtn') }}
              </UiButton>

              <!-- 查询结果回执 -->
              <div v-if="progressResult" class="gs-tray space-y-2.5 p-4 text-[13px]" data-gs="register-progress-result">
                <div class="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
                  <span class="font-semibold text-ink-primary">{{ t('register.progress.resultTitle') }}</span>
                  <span class="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-maritime-ink">
                    <span class="gs-dot gs-dot-maritime" />
                    {{ progressResult.status }}
                  </span>
                </div>
                <div class="flex items-center justify-between text-xs text-ink-secondary">
                  <span>{{ t('register.progress.submittedAtLabel') }}</span>
                  <span class="gs-tabular font-mono">{{ progressResult.submittedAt }}</span>
                </div>
                <div class="flex items-center justify-between text-xs text-ink-secondary">
                  <span>{{ t('register.progress.supplementCountLabel') }}</span>
                  <span class="gs-tabular font-mono">{{ progressResult.supplementCount }}</span>
                </div>
                <div v-if="progressResult.supplementPrompt" class="gs-panel-brass mt-2 p-3 text-xs">
                  <p class="font-semibold">{{ t('register.progress.supplementPromptLabel') }}</p>
                  <p class="mt-1">{{ progressResult.supplementPrompt }}</p>
                </div>
                <button
                  type="button"
                  class="mt-1 inline-flex items-center gap-1 text-xs font-medium text-brand-primary hover:underline"
                  @click="jumpToSupplement"
                >
                  <span>{{ t('register.progress.goSupplement') }}</span>
                  <ArrowRight class="h-3.5 w-3.5" :stroke-width="1.75" />
                </button>
              </div>
            </div>

            <!-- Tab 3: 补件 -->
            <div v-else class="space-y-4">
              <div v-if="suppError" role="alert" class="gs-panel-cinnabar flex items-start gap-2.5 px-3.5 py-2.5 text-[13px]">
                <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
                <span>{{ suppError }}</span>
              </div>

              <div v-if="suppCodeSent" role="status" class="gs-panel-pine px-3.5 py-2.5 text-[13px]">
                {{ t('register.progress.codeSentHint') }}
              </div>

              <div v-if="suppResult" role="status" class="gs-panel-pine flex items-start gap-2.5 p-3.5 text-[13px]">
                <CheckCircle2 class="mt-0.5 h-4 w-4 shrink-0 text-pine-accent" :stroke-width="1.75" />
                <div>
                  <p class="font-semibold">{{ t('register.supplement.successTitle') }}</p>
                  <p class="mt-0.5 text-xs">{{ t('register.supplement.successDesc') }}</p>
                </div>
              </div>

              <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div class="space-y-1.5">
                  <label for="supp-ref" class="block text-[13px] font-medium text-ink-primary">
                    {{ t('register.supplement.referenceLabel') }}
                  </label>
                  <UiInput
                    id="supp-ref"
                    v-model="suppRef"
                    :disabled="suppClosed"
                    type="text"
                    :placeholder="t('register.supplement.referencePlaceholder')"
                    class="font-mono placeholder:font-sans"
                  />
                </div>
                <div class="space-y-1.5">
                  <label for="supp-email" class="block text-[13px] font-medium text-ink-primary">
                    {{ t('register.supplement.emailLabel') }}
                  </label>
                  <UiInput
                    id="supp-email"
                    v-model="suppEmail"
                    :disabled="suppClosed"
                    type="email"
                    :placeholder="t('register.supplement.emailPlaceholder')"
                  />
                </div>
              </div>

              <div class="space-y-1.5">
                <label for="supp-code" class="block text-[13px] font-medium text-ink-primary">
                  {{ t('register.supplement.codeLabel') }}
                </label>
                <div class="flex gap-2">
                  <UiInput
                    id="supp-code"
                    v-model="suppCode"
                    :disabled="suppClosed"
                    type="text"
                    maxlength="16"
                    :placeholder="t('register.supplement.codePlaceholder')"
                    class="flex-1 font-mono tracking-[0.14em] placeholder:font-sans placeholder:tracking-normal"
                  />
                  <UiButton
                    variant="outline"
                    size="md"
                    :loading="suppSendingCode"
                    :disabled="suppClosed"
                    class="shrink-0"
                    @click="handleSendSuppCode"
                  >
                    {{ suppSendingCode ? t('register.progress.sendingCode') : t('register.supplement.sendCode') }}
                  </UiButton>
                </div>
              </div>

              <div class="space-y-1.5">
                <div class="flex items-center justify-between text-[13px]">
                  <label for="supp-text" class="font-medium text-ink-primary">
                    {{ t('register.supplement.textLabel') }}
                  </label>
                  <span
                    class="gs-tabular font-mono text-xs"
                    :class="suppText.length > 2000 ? 'text-cinnabar-accent' : 'text-ink-muted'"
                  >
                    {{ t('register.supplement.charCount', { count: suppText.length }) }}
                  </span>
                </div>
                <textarea
                  id="supp-text"
                  v-model="suppText"
                  :disabled="suppClosed"
                  rows="5"
                  maxlength="2000"
                  :placeholder="t('register.supplement.textPlaceholder')"
                  class="w-full rounded-[10px] border border-border-default bg-surface px-3.5 py-2.5 text-sm leading-[1.55] text-ink-primary shadow-level-1 placeholder:text-ink-muted focus-visible:border-brand-primary focus-visible:outline-none disabled:opacity-60"
                />
              </div>

              <UiButton
                variant="primary"
                size="md"
                :loading="suppSubmitting"
                :disabled="suppClosed"
                class="h-11 w-full rounded-[10px]"
                @click="handleSubmitSupplement"
              >
                {{ suppSubmitting ? t('register.supplement.submitting') : t('register.supplement.submit') }}
              </UiButton>
            </div>
          </TabsRoot>
        </main>

        <!-- 右栏：风格 3 暖象牙半调经纬舞台 + 简洁 3 步入驻透明说明（零陶瓷拱门残留） -->
        <aside
          class="gs-halftone-stage relative flex flex-col justify-between overflow-hidden rounded-2xl border border-border-subtle p-6 sm:p-8 lg:col-span-5"
        >
          <!-- 低对比度单色炽橙半调经纬地球柔和背景纹理（融入右上与右下） -->
          <img
            :src="loginHalftoneGlobeUrl"
            alt=""
            aria-hidden="true"
            data-halftone-globe
            class="pointer-events-none absolute -right-24 -bottom-24 aspect-square w-[380px] object-contain opacity-35 select-none dark:opacity-25"
          />

          <div class="relative z-10 space-y-5">
            <!-- 建筑级眉标条 -->
            <div class="flex items-center justify-between gap-3 border-b border-border-subtle pb-4">
              <div class="flex items-center gap-2.5">
                <GainosOpticalIcon name="catalog" :size="22" />
                <div class="min-w-0">
                  <p class="font-mono text-[11px] font-semibold tracking-wider text-brand-ink">
                    {{ t('register.roadmap.eyebrow') }}
                  </p>
                  <p class="text-[11px] text-ink-secondary">
                    {{ t('register.roadmap.scaleTag') }}
                  </p>
                </div>
              </div>
              <GainosOpticalIcon name="shield" :size="20" />
            </div>

            <!-- 简洁 3 步入驻透明说明主卡 -->
            <div class="rounded-xl border border-border-subtle bg-surface/92 p-5 shadow-warm-sm backdrop-blur-xs sm:p-6">
              <h2 class="font-display text-lg font-semibold tracking-[-0.025em] text-ink-primary">
                {{ t('register.roadmap.title') }}
              </h2>
              <p class="mt-1.5 text-[13px] leading-[1.55] text-ink-secondary">
                {{ t('register.roadmap.subtitle') }}
              </p>

              <ol class="mt-5 divide-y divide-border-subtle">
                <li
                  v-for="step in roadmapSteps"
                  :key="step.num"
                  class="flex items-start gap-3.5 py-3.5 first:pt-0 last:pb-0"
                >
                  <span
                    class="gs-tabular mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-brand-tint font-mono text-[11px] font-semibold text-brand-ink"
                  >
                    {{ step.num }}
                  </span>
                  <div class="min-w-0">
                    <p class="text-[13px] font-semibold text-ink-primary">{{ step.title }}</p>
                    <p class="mt-0.5 text-xs leading-[1.55] text-ink-secondary">{{ step.desc }}</p>
                  </div>
                </li>
              </ol>
            </div>
          </div>

          <!-- 底部实业画册 10 分钟建档透明承诺 -->
          <div class="relative z-10 mt-6 rounded-xl border border-border-tray-warm bg-surface/90 p-4 backdrop-blur-xs">
            <div class="flex items-center gap-2 text-[13px] font-semibold text-ink-primary">
              <GainosOpticalIcon name="proof" :size="18" />
              <span>{{ t('register.roadmap.catalogPromiseTitle') }}</span>
            </div>
            <p class="mt-1.5 text-xs leading-[1.6] text-ink-secondary">
              {{ t('register.roadmap.catalogPromiseDesc') }}
            </p>
            <div class="mt-3 flex flex-wrap items-center gap-1.5">
              <span class="gs-triad-amber font-mono text-[11px]">PDF · P.14</span>
              <span class="gs-triad-mint font-mono text-[11px]">ISO 9001</span>
              <span class="gs-triad-slate font-mono text-[11px]">MOQ · HS</span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  </div>
</template>
