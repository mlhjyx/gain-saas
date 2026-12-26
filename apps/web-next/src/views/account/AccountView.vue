<script setup lang="ts">
import {
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  Moon,
  ShieldAlert,
  Sun,
  UserCog,
} from '@lucide/vue';
import { useQueryClient } from '@tanstack/vue-query';
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { changePassword, logout } from '@/api/domains/auth';
import { ApiError } from '@/api/http';
import { GainosOpticalIcon } from '@/assets/brand';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES } from '@/router/navigation';
import { useRealtimeStore } from '@/stores/realtime';
import { useSessionStore } from '@/stores/session';
import { useUiPrefsStore, type SupportedLocale, type ThemeMode } from '@/stores/uiPrefs';

const { t } = useI18n();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const realtimeStore = useRealtimeStore();
const uiPrefs = useUiPrefsStore();

const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const showCurrent = ref(false);
const showNew = ref(false);
const showConfirm = ref(false);
const updatingPassword = ref(false);
const passwordError = ref('');
const passwordSuccess = ref(false);
const loggingOut = ref(false);

const lengthOk = computed(() => newPassword.value.length >= 10 && newPassword.value.length <= 128);
const alnumOk = computed(() => /[A-Za-z]/.test(newPassword.value) && /\d/.test(newPassword.value));
const matchOk = computed(() => newPassword.value.length > 0 && newPassword.value === confirmPassword.value);
const canSubmitPassword = computed(
  () => currentPassword.value.length > 0 && lengthOk.value && alnumOk.value && matchOk.value,
);

const userEmail = computed(() => sessionStore.snapshot?.email ?? '—');
const roleLabel = computed(() =>
  sessionStore.isAdmin ? t('shell.sidebar.roleAdmin') : t('shell.sidebar.roleMember'),
);
const modeLabel = computed(() =>
  sessionStore.isIdentityOnly ? t('account.modeRestricted') : t('account.modeWorkbench'),
);

async function handlePasswordSubmit() {
  if (updatingPassword.value) return;
  passwordError.value = '';
  passwordSuccess.value = false;

  if (!lengthOk.value) {
    passwordError.value = t('account.passwordErrors.lengthRule');
    return;
  }
  if (!alnumOk.value) {
    passwordError.value = t('account.passwordErrors.alnumRule');
    return;
  }
  if (!matchOk.value) {
    passwordError.value = t('account.passwordErrors.mismatch');
    return;
  }

  updatingPassword.value = true;
  try {
    // /api/auth/password 在 http.ts 401 豁免名单内：错误密码仅原地提示，绝不踢登出
    await changePassword({
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
    });
    currentPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    passwordSuccess.value = true;
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.code === 'AUTH_FAILED') {
        passwordError.value = t('account.passwordErrors.wrongCurrent');
      } else if (err.code === 'VALIDATION_ERROR') {
        passwordError.value = t('account.passwordErrors.invalidNew');
      } else {
        passwordError.value = err.message || t('common.unknownError');
      }
    } else {
      passwordError.value = t('common.networkError');
    }
  } finally {
    updatingPassword.value = false;
  }
}

async function selectLocale(next: SupportedLocale) {
  if (uiPrefs.locale === next) return;
  uiPrefs.setLocale(next);
  await loadLocaleMessages(next);
}

function selectTheme(next: ThemeMode) {
  uiPrefs.setTheme(next);
}

async function handleLogout() {
  if (loggingOut.value) return;
  loggingOut.value = true;
  try {
    await logout(sessionStore.snapshot?.userId);
  } catch {
    // 忽略网络错误，确保安全清理本地状态
  } finally {
    sessionStore.clearSession();
    realtimeStore.reset();
    queryClient.clear();
    loggingOut.value = false;
    await router.replace(`${ROUTES.LOGIN}?reason=logged_out`);
  }
}
</script>

<template>
  <div class="mx-auto w-full max-w-[960px] space-y-6 px-5 py-6 sm:px-8 sm:py-8" data-gs="account-page">
    <header class="flex items-center gap-3.5">
      <div class="inline-flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-brand-border bg-brand-tint/85">
        <GainosOpticalIcon name="vault" :size="22" />
      </div>
      <div>
        <h1 class="font-display text-[22px] font-semibold tracking-[-0.02em] text-ink-primary">
          {{ t('account.title') }}
        </h1>
        <p class="mt-0.5 text-[13px] text-ink-secondary">
          {{ t('account.subtitle') }}
        </p>
      </div>
    </header>

    <!-- 身份信息暖杏托盘概览 -->
    <section class="gs-warm-tray p-5 sm:p-6" data-gs="account-profile-card">
      <div class="flex items-center gap-2 border-b border-border-tray-warm pb-3">
        <UserCog class="h-4 w-4 text-brand-primary" :stroke-width="1.75" />
        <h2 class="text-[15px] font-semibold text-ink-primary">
          {{ t('account.profileCardTitle') }}
        </h2>
      </div>

      <dl class="mt-4 grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <div class="rounded-lg border border-border-subtle bg-surface px-3.5 py-3">
          <dt class="text-xs text-ink-muted">{{ t('account.emailLabel') }}</dt>
          <dd class="mt-1 truncate text-[13px] font-semibold text-ink-primary">{{ userEmail }}</dd>
        </div>
        <div class="rounded-lg border border-border-subtle bg-surface px-3.5 py-3">
          <dt class="text-xs text-ink-muted">{{ t('account.roleLabel') }}</dt>
          <dd class="mt-1.5">
            <span class="gs-triad-mint">{{ roleLabel }}</span>
          </dd>
        </div>
        <div class="rounded-lg border border-border-subtle bg-surface px-3.5 py-3">
          <dt class="text-xs text-ink-muted">{{ t('account.workspaceModeLabel') }}</dt>
          <dd class="mt-1.5">
            <span
              :class="sessionStore.isIdentityOnly ? 'gs-triad-amber' : 'gs-triad-slate'"
            >
              {{ modeLabel }}
            </span>
          </dd>
        </div>
      </dl>
    </section>

    <div class="grid grid-cols-1 gap-5 lg:grid-cols-12">
      <!-- 修改密码（401 豁免原地提示） -->
      <section class="gs-card p-5 lg:col-span-7" data-gs="account-password-card">
        <div class="flex items-center gap-2 border-b border-border-subtle pb-3">
          <KeyRound class="h-4 w-4 text-brand-primary" :stroke-width="1.75" />
          <h2 class="text-[15px] font-semibold text-ink-primary">
            {{ t('account.passwordCardTitle') }}
          </h2>
        </div>
        <p class="mt-2.5 text-xs leading-[1.55] text-ink-secondary">
          {{ t('account.passwordCardDesc') }}
        </p>

        <form class="mt-4 space-y-3.5" novalidate @submit.prevent="handlePasswordSubmit">
          <div
            v-if="passwordError"
            role="alert"
            class="gs-panel-cinnabar flex items-start gap-2 px-3 py-2.5 text-xs"
            data-gs="account-password-error"
          >
            <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
            <span>{{ passwordError }}</span>
          </div>

          <div
            v-if="passwordSuccess"
            role="status"
            class="gs-panel-pine flex items-start gap-2 px-3 py-2.5 text-xs"
            data-gs="account-password-success"
          >
            <CheckCircle2 class="mt-0.5 h-4 w-4 shrink-0 text-pine-accent" :stroke-width="1.75" />
            <span>{{ t('account.passwordUpdated') }}</span>
          </div>

          <div class="space-y-1">
            <label for="acc-cur-pw" class="block text-xs font-medium text-ink-primary">
              {{ t('account.currentPasswordLabel') }}
            </label>
            <div class="relative">
              <input
                id="acc-cur-pw"
                v-model="currentPassword"
                :type="showCurrent ? 'text' : 'password'"
                autocomplete="current-password"
                :placeholder="t('account.currentPasswordPlaceholder')"
                data-gs="account-current-password"
                class="h-9 w-full rounded-[6px] border border-border-default bg-surface pl-3 pr-9 text-sm text-ink-primary placeholder:text-ink-muted"
              />
              <button
                type="button"
                class="absolute top-1/2 right-1.5 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-ink-muted hover:text-ink-primary"
                @click="showCurrent = !showCurrent"
              >
                <EyeOff v-if="showCurrent" class="h-3.5 w-3.5" :stroke-width="1.6" />
                <Eye v-else class="h-3.5 w-3.5" :stroke-width="1.6" />
              </button>
            </div>
          </div>

          <div class="space-y-1">
            <label for="acc-new-pw" class="block text-xs font-medium text-ink-primary">
              {{ t('account.newPasswordLabel') }}
            </label>
            <div class="relative">
              <input
                id="acc-new-pw"
                v-model="newPassword"
                :type="showNew ? 'text' : 'password'"
                autocomplete="new-password"
                :placeholder="t('account.newPasswordPlaceholder')"
                data-gs="account-new-password"
                class="h-9 w-full rounded-[6px] border border-border-default bg-surface pl-3 pr-9 text-sm text-ink-primary placeholder:text-ink-muted"
              />
              <button
                type="button"
                class="absolute top-1/2 right-1.5 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-ink-muted hover:text-ink-primary"
                @click="showNew = !showNew"
              >
                <EyeOff v-if="showNew" class="h-3.5 w-3.5" :stroke-width="1.6" />
                <Eye v-else class="h-3.5 w-3.5" :stroke-width="1.6" />
              </button>
            </div>
          </div>

          <div class="space-y-1">
            <label for="acc-confirm-pw" class="block text-xs font-medium text-ink-primary">
              {{ t('account.confirmPasswordLabel') }}
            </label>
            <div class="relative">
              <input
                id="acc-confirm-pw"
                v-model="confirmPassword"
                :type="showConfirm ? 'text' : 'password'"
                autocomplete="new-password"
                :placeholder="t('account.confirmPasswordPlaceholder')"
                data-gs="account-confirm-password"
                class="h-9 w-full rounded-[6px] border border-border-default bg-surface pl-3 pr-9 text-sm text-ink-primary placeholder:text-ink-muted"
              />
              <button
                type="button"
                class="absolute top-1/2 right-1.5 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-ink-muted hover:text-ink-primary"
                @click="showConfirm = !showConfirm"
              >
                <EyeOff v-if="showConfirm" class="h-3.5 w-3.5" :stroke-width="1.6" />
                <Eye v-else class="h-3.5 w-3.5" :stroke-width="1.6" />
              </button>
            </div>
          </div>

          <ul class="gs-tray space-y-1 p-3 text-xs">
            <li class="flex items-center gap-2" :class="lengthOk ? 'font-medium text-pine-accent' : 'text-ink-muted'">
              <Check class="h-3.5 w-3.5" :stroke-width="2" />
              <span>{{ t('activate.step3.ruleLength') }}</span>
            </li>
            <li class="flex items-center gap-2" :class="alnumOk ? 'font-medium text-pine-accent' : 'text-ink-muted'">
              <Check class="h-3.5 w-3.5" :stroke-width="2" />
              <span>{{ t('activate.step3.ruleAlnum') }}</span>
            </li>
            <li class="flex items-center gap-2" :class="matchOk ? 'font-medium text-pine-accent' : 'text-ink-muted'">
              <Check class="h-3.5 w-3.5" :stroke-width="2" />
              <span>{{ t('activate.step3.ruleMatch') }}</span>
            </li>
          </ul>

          <button
            type="submit"
            :disabled="updatingPassword || !canSubmitPassword"
            data-gs="account-submit-password"
            class="gs-pressable inline-flex h-9 items-center gap-2 rounded-sm bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta transition-colors hover:bg-cta-hover disabled:cursor-not-allowed disabled:opacity-55"
          >
            <Loader2 v-if="updatingPassword" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
            <span>{{ updatingPassword ? t('account.submittingPassword') : t('account.submitPassword') }}</span>
          </button>
        </form>
      </section>

      <!-- 右列：语言主题偏好 + 登出安全 -->
      <div class="space-y-5 lg:col-span-5">
        <section class="gs-card p-5" data-gs="account-prefs-card">
          <h2 class="border-b border-border-subtle pb-3 text-[15px] font-semibold text-ink-primary">
            {{ t('account.prefsCardTitle') }}
          </h2>
          <p class="mt-2.5 text-xs leading-[1.55] text-ink-secondary">
            {{ t('account.prefsCardDesc') }}
          </p>

          <div class="mt-4 space-y-4">
            <div class="space-y-1.5">
              <span class="flex items-center gap-1.5 text-xs font-medium text-ink-primary">
                <Globe class="h-3.5 w-3.5 text-ink-secondary" :stroke-width="1.6" />
                <span>{{ t('account.languageLabel') }}</span>
              </span>
              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  class="h-9 rounded-[6px] border text-xs font-medium transition-colors"
                  :class="
                    uiPrefs.locale === 'zh-CN'
                      ? 'border-brand-border bg-surface-active text-brand-ink font-semibold'
                      : 'border-border-default bg-surface text-ink-secondary hover:bg-surface-hover'
                  "
                  data-gs="account-locale-zh"
                  @click="selectLocale('zh-CN')"
                >
                  {{ t('common.localeFullZh') }}
                </button>
                <button
                  type="button"
                  class="h-9 rounded-[6px] border text-xs font-medium transition-colors"
                  :class="
                    uiPrefs.locale === 'en-US'
                      ? 'border-brand-border bg-surface-active text-brand-ink font-semibold'
                      : 'border-border-default bg-surface text-ink-secondary hover:bg-surface-hover'
                  "
                  data-gs="account-locale-en"
                  @click="selectLocale('en-US')"
                >
                  {{ t('common.localeFullEn') }}
                </button>
              </div>
            </div>

            <div class="space-y-1.5">
              <span class="block text-xs font-medium text-ink-primary">
                {{ t('account.themeLabel') }}
              </span>
              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  class="inline-flex h-9 items-center justify-center gap-1.5 rounded-[6px] border text-xs font-medium transition-colors"
                  :class="
                    uiPrefs.theme === 'light'
                      ? 'border-brand-border bg-surface-active text-brand-ink font-semibold'
                      : 'border-border-default bg-surface text-ink-secondary hover:bg-surface-hover'
                  "
                  data-gs="account-theme-light"
                  @click="selectTheme('light')"
                >
                  <Sun class="h-3.5 w-3.5" :stroke-width="1.65" />
                  <span>{{ t('common.themeLight') }}</span>
                </button>
                <button
                  type="button"
                  class="inline-flex h-9 items-center justify-center gap-1.5 rounded-[6px] border text-xs font-medium transition-colors"
                  :class="
                    uiPrefs.theme === 'dark'
                      ? 'border-brand-border bg-surface-active text-brand-ink font-semibold'
                      : 'border-border-default bg-surface text-ink-secondary hover:bg-surface-hover'
                  "
                  data-gs="account-theme-dark"
                  @click="selectTheme('dark')"
                >
                  <Moon class="h-3.5 w-3.5" :stroke-width="1.65" />
                  <span>{{ t('common.themeDark') }}</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <section class="gs-card p-5" data-gs="account-session-card">
          <h2 class="border-b border-border-subtle pb-3 text-[15px] font-semibold text-ink-primary">
            {{ t('account.sessionCardTitle') }}
          </h2>
          <p class="mt-2.5 text-xs leading-[1.55] text-ink-secondary">
            {{ t('account.sessionCardDesc') }}
          </p>
          <button
            type="button"
            :disabled="loggingOut"
            data-gs="account-logout-btn"
            class="mt-4 inline-flex h-9 w-full items-center justify-center gap-2 rounded-[6px] border border-cinnabar-border bg-cinnabar-bg px-4 text-sm font-medium text-cinnabar-ink transition-colors hover:opacity-90 disabled:opacity-55"
            @click="handleLogout"
          >
            <Loader2 v-if="loggingOut" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
            <LogOut v-else class="h-4 w-4" :stroke-width="1.7" />
            <span>{{ loggingOut ? t('account.loggingOut') : t('account.logoutBtn') }}</span>
          </button>
        </section>
      </div>
    </div>
  </div>
</template>
