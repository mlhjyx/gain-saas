<script setup lang="ts">
import {
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  ChevronRight,
  Languages,
  LogOut,
  Moon,
  ShieldAlert,
  ShieldCheck,
  Sun,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { changePassword, logout } from '@/api/domains/auth';
import { ApiError } from '@/api/http';
import { avatarUrl } from '@/views/account/avatarUrl';
import { EntityAvatar } from '@/assets/brand';
import { UiButton } from '@/components/ui';
import { GainIcon, IridescentBadge } from '@/components/visual';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { useUiPrefsStore, type SupportedLocale, type ThemeMode } from '@/stores/uiPrefs';

const { t } = useI18n();
// This page also runs in the restricted shell, where the settings bundle is unavailable.
const { t: profileText } = useI18n({
  useScope: 'local',
  messages: {
    'zh-CN': {
      profile: '工作资料', displayName: '显示名称', workspace: '所属企业',
      preferences: '偏好与安全', security: '登录与安全', localeError: '语言切换失败，请重试。',
    },
    'en-US': {
      profile: 'Work profile', displayName: 'Display name', workspace: 'Organization',
      preferences: 'Preferences and security', security: 'Sign-in and security', localeError: 'Could not switch languages. Please try again.',
    },
  },
});
const router = useRouter();
const sessionStore = useSessionStore();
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
const changingLocale = ref(false);
const localeError = ref(false);
type Panel = 'language' | 'theme' | 'password';
const expanded = ref<Panel | null>(null);

const lengthOk = computed(() => newPassword.value.length >= 10 && newPassword.value.length <= 128);
const alnumOk = computed(() => /[A-Za-z]/.test(newPassword.value) && /\d/.test(newPassword.value));
const matchOk = computed(() => newPassword.value.length > 0 && newPassword.value === confirmPassword.value);
const canSubmitPassword = computed(
  () => currentPassword.value.length > 0 && lengthOk.value && alnumOk.value && matchOk.value,
);

const userEmail = computed(() => sessionStore.snapshot?.email?.trim() || '—');
const displayName = computed(() => sessionStore.snapshot?.displayName?.trim() || userEmail.value);
const roleLabel = computed(() => {
  const session = sessionStore.snapshot;
  if (!session) return '—';
  const position = session.position?.toLowerCase();
  if (session.identityOnly && position === 'member') return t('shell.sidebar.roleMember');
  if (position && ['owner', 'admin', 'supervisor', 'sales'].includes(position)) {
    return t(`restricted.employees.positions.${position}`);
  }
  return t(session.role === 'admin' ? 'shell.sidebar.roleAdmin' : 'shell.sidebar.roleMember');
});
const profileRows = computed(() => [
  { label: profileText('displayName'), value: displayName.value },
  { label: profileText('workspace'), value: sessionStore.workspaceName || '—' },
  { label: t('account.roleLabel'), value: roleLabel.value },
  { label: t('account.emailLabel'), value: userEmail.value },
  { label: t('account.workspaceModeLabel'), value: t(sessionStore.isIdentityOnly ? 'account.modeRestricted' : 'account.modeWorkbench') },
]);
const preferences = computed(() => [
  {
    key: 'language', icon: Languages, label: t('account.languageLabel'),
    value: t(uiPrefs.locale === 'zh-CN' ? 'common.localeFullZh' : 'common.localeFullEn'),
  },
  {
    key: 'theme', icon: uiPrefs.theme === 'dark' ? Moon : Sun, label: t('account.themeLabel'),
    value: t(uiPrefs.theme === 'dark' ? 'common.themeDark' : 'common.themeLight'),
  },
  {
    key: 'password', icon: ShieldCheck, label: t('account.passwordCardTitle'), value: profileText('security'),
  },
] as const);

function resetPasswords() {
  currentPassword.value = '';
  newPassword.value = '';
  confirmPassword.value = '';
  showCurrent.value = showNew.value = showConfirm.value = false;
  passwordError.value = '';
  passwordSuccess.value = false;
}

function togglePanel(key: Panel) {
  if (updatingPassword.value || changingLocale.value) return;
  if (expanded.value === 'password') resetPasswords();
  localeError.value = false;
  expanded.value = expanded.value === key ? null : key;
}

watch(() => sessionStore.sessionGeneration, () => {
  resetPasswords();
  expanded.value = null;
});

async function handlePasswordSubmit() {
  if (updatingPassword.value || loggingOut.value || !currentPassword.value) return;
  const generation = sessionStore.sessionGeneration;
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
    const result = await changePassword({
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
    });
    if (generation !== sessionStore.sessionGeneration) return;
    if (result?.ok !== true) {
      passwordError.value = t('common.unknownError');
      return;
    }
    resetPasswords();
    passwordSuccess.value = true;
  } catch (err) {
    if (generation !== sessionStore.sessionGeneration) return;
    if (err instanceof ApiError) {
      if (err.code === 'AUTH_FAILED') {
        passwordError.value = t('account.passwordErrors.wrongCurrent');
      } else if (err.code === 'VALIDATION_ERROR') {
        passwordError.value = t('account.passwordErrors.invalidNew');
      } else {
        passwordError.value = err.userCopy?.title || t('common.unknownError');
      }
    } else {
      passwordError.value = t('common.networkError');
    }
  } finally {
    updatingPassword.value = false;
  }
}

async function selectLocale(next: SupportedLocale) {
  if (uiPrefs.locale === next || changingLocale.value) return;
  changingLocale.value = true;
  localeError.value = false;
  try {
    await loadLocaleMessages(next);
    uiPrefs.setLocale(next);
  } catch {
    localeError.value = true;
  } finally {
    changingLocale.value = false;
  }
}

function selectTheme(next: ThemeMode) {
  uiPrefs.setTheme(next);
}

async function handleLogout() {
  if (loggingOut.value || updatingPassword.value) return;
  loggingOut.value = true;
  const generation = sessionStore.sessionGeneration;
  try {
    await logout(sessionStore.snapshot?.userId, () => generation === sessionStore.sessionGeneration);
  } catch {
    // 忽略网络错误，确保安全清理本地状态
  } finally {
    loggingOut.value = false;
    if (generation === sessionStore.sessionGeneration) {
      sessionStore.clearSession();
      await router.replace(`${ROUTES.LOGIN}?reason=logged_out`);
    }
  }
}
</script>

<template>
  <div class="w-full min-w-0 bg-surface" data-gs="account-page">
    <header class="flex min-h-[50px] items-center gap-2 border-b border-border-subtle px-4 sm:px-6">
      <GainIcon name="customers" :size="17" class="text-ink-secondary" />
      <h1 class="text-base font-semibold tracking-tight text-ink-primary">{{ t('account.title') }}</h1>
    </header>

    <div class="mx-auto grid max-w-5xl min-w-0 items-start gap-5 px-4 py-6 sm:px-6 sm:py-8 lg:grid-cols-[minmax(15rem,0.8fr)_minmax(0,1.2fr)]">
    <section class="min-w-0 rounded-xl border border-border-subtle px-4 py-5 sm:px-5" data-gs="account-profile-card">
      <div class="flex items-center gap-3 border-b border-border-subtle pb-4">
        <EntityAvatar kind="person" :src="avatarUrl(sessionStore.snapshot)" size="lg" :name="displayName" aria-hidden="true" />
        <div class="min-w-0">
          <h2 class="text-xl font-semibold text-ink-primary [overflow-wrap:anywhere]">{{ displayName }}</h2>
          <p class="mt-1 text-[13px] leading-relaxed text-ink-secondary [overflow-wrap:anywhere]">
            {{ [sessionStore.workspaceName, roleLabel].filter(Boolean).join(' · ') }}
          </p>
        </div>
      </div>
      <h3 class="mt-4 text-sm font-semibold text-ink-primary">{{ profileText('profile') }}</h3>
      <dl class="mt-2 divide-y divide-border-subtle text-sm">
        <div v-for="row in profileRows" :key="row.label"
          class="grid grid-cols-[minmax(0,38%)_minmax(0,1fr)] items-start gap-3 py-2.5 [overflow-wrap:anywhere]">
          <dt class="text-ink-secondary">{{ row.label }}</dt>
          <dd class="text-right text-ink-primary">{{ row.value }}</dd>
        </div>
      </dl>
      <p v-if="sessionStore.isIdentityOnly" class="text-right text-xs text-ink-secondary">
        {{ t(sessionStore.canManageEmployees ? 'account.employeeAccess' : 'account.noEmployeeAccess') }}
      </p>
    </section>

    <div class="min-w-0 space-y-4">
    <section class="rounded-xl border border-border-subtle px-4 pt-4 sm:px-5" data-gs="account-prefs-card">
      <h2 class="mb-1 text-base font-semibold text-ink-primary">{{ profileText('preferences') }}</h2>
      <div v-for="pref in preferences" :key="pref.key" :data-gs="pref.key === 'password' ? 'account-password-card' : undefined"
        class="border-b border-border-subtle last:border-b-0">
        <button
          :id="`account-${pref.key}-toggle`"
          type="button"
          class="group flex min-h-[60px] w-full cursor-pointer items-center gap-3 rounded-sm py-3 text-left text-ink-primary hover:text-brand-primary focus-visible:outline-2 focus-visible:outline-focus-ring disabled:cursor-wait"
          :aria-expanded="expanded === pref.key"
          :aria-controls="`account-${pref.key}-panel`"
          :disabled="updatingPassword || changingLocale"
          @click="togglePanel(pref.key)"
        >
          <span class="inline-flex size-9 shrink-0 items-center justify-center rounded-md bg-surface-subtle text-ink-secondary group-hover:bg-surface-active group-hover:text-brand-ink">
            <component :is="pref.icon" :size="18" :stroke-width="1.7" aria-hidden="true" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="block text-sm font-semibold">{{ pref.label }}</span>
            <span class="mt-0.5 block text-xs leading-relaxed text-ink-secondary">{{ pref.value }}</span>
          </span>
          <ChevronRight :size="16" aria-hidden="true" class="shrink-0 text-ink-muted" :class="{ 'rotate-90': expanded === pref.key }" />
        </button>
        <div :id="`account-${pref.key}-panel`" :aria-labelledby="`account-${pref.key}-toggle`"
          role="region" v-show="expanded === pref.key" class="pb-5 sm:pl-12">
          <template v-if="pref.key !== 'password'">
            <div v-if="pref.key === 'language'" class="flex flex-wrap gap-2" :aria-busy="changingLocale">
              <UiButton v-for="locale in (['zh-CN', 'en-US'] as const)" :key="locale" variant="outline"
                :aria-pressed="uiPrefs.locale === locale" :disabled="changingLocale"
                :class="uiPrefs.locale === locale ? 'border-brand-border bg-surface-active text-brand-ink' : ''"
                :data-gs="locale === 'zh-CN' ? 'account-locale-zh' : 'account-locale-en'" @click="selectLocale(locale)">
                <Check v-if="uiPrefs.locale === locale" :size="14" aria-hidden="true" />
                <span :lang="locale">{{ t(locale === 'zh-CN' ? 'common.localeFullZh' : 'common.localeFullEn') }}</span>
              </UiButton>
            </div>
            <div v-else class="flex flex-wrap gap-2">
              <UiButton v-for="theme in (['light', 'dark'] as const)" :key="theme" variant="outline"
                :aria-pressed="uiPrefs.theme === theme"
                :class="uiPrefs.theme === theme ? 'border-brand-border bg-surface-active text-brand-ink' : ''"
                :data-gs="theme === 'light' ? 'account-theme-light' : 'account-theme-dark'" @click="selectTheme(theme)">
                <Check v-if="uiPrefs.theme === theme" :size="14" aria-hidden="true" />
                {{ t(theme === 'light' ? 'common.themeLight' : 'common.themeDark') }}
              </UiButton>
            </div>
            <p v-if="pref.key === 'language' && localeError" role="alert" class="mt-2 text-xs text-cinnabar-ink">
              {{ profileText('localeError') }}
            </p>
            <p class="mt-2 text-xs leading-relaxed text-ink-secondary">{{ t('account.prefsCardDesc') }}</p>
          </template>

          <template v-else-if="expanded === 'password'">
            <p class="mb-4 max-w-lg text-sm leading-relaxed text-ink-secondary">{{ t('account.passwordCardDesc') }}</p>
            <form class="max-w-lg" novalidate @submit.prevent="handlePasswordSubmit"
              @input="passwordError = ''; passwordSuccess = false">
              <fieldset class="min-w-0 space-y-4" :disabled="updatingPassword || loggingOut">
                <legend class="sr-only">{{ t('account.passwordCardTitle') }}</legend>
                  <div
                    v-if="passwordError"
                    role="alert"
                    class="gs-panel-cinnabar flex items-start gap-2 px-3 py-2.5 text-xs"
                    data-gs="account-password-error"
                  >
                    <ShieldAlert aria-hidden="true" class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
                    <span>{{ passwordError }}</span>
                  </div>

                  <div
                    v-if="passwordSuccess"
                    role="status"
                    class="gs-panel-pine flex items-start gap-2 px-3 py-2.5 text-xs"
                    data-gs="account-password-success"
                  >
                    <CheckCircle2 aria-hidden="true" class="mt-0.5 h-4 w-4 shrink-0 text-pine-accent" :stroke-width="1.75" />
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
                        required
                        class="h-10 w-full rounded-sm border border-border-control bg-surface pl-3 pr-11 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-2 focus-visible:outline-focus-ring"
                      />
                      <button
                        type="button"
                        class="absolute top-1/2 right-1.5 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-ink-muted hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-focus-ring"
                        aria-controls="acc-cur-pw"
                        :aria-label="t(showCurrent ? 'account.hideField' : 'account.showField', { field: t('account.currentPasswordLabel') })"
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
                        required
                        class="h-10 w-full rounded-sm border border-border-control bg-surface pl-3 pr-11 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-2 focus-visible:outline-focus-ring"
                      />
                      <button
                        type="button"
                        class="absolute top-1/2 right-1.5 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-ink-muted hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-focus-ring"
                        aria-controls="acc-new-pw"
                        :aria-label="t(showNew ? 'account.hideField' : 'account.showField', { field: t('account.newPasswordLabel') })"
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
                        required
                        class="h-10 w-full rounded-sm border border-border-control bg-surface pl-3 pr-11 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-2 focus-visible:outline-focus-ring"
                      />
                      <button
                        type="button"
                        class="absolute top-1/2 right-1.5 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-ink-muted hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-focus-ring"
                        aria-controls="acc-confirm-pw"
                        :aria-label="t(showConfirm ? 'account.hideField' : 'account.showField', { field: t('account.confirmPasswordLabel') })"
                        @click="showConfirm = !showConfirm"
                      >
                        <EyeOff v-if="showConfirm" class="h-3.5 w-3.5" :stroke-width="1.6" />
                        <Eye v-else class="h-3.5 w-3.5" :stroke-width="1.6" />
                      </button>
                    </div>
                  </div>

                  <ul class="space-y-1.5 py-1 text-xs">
                    <li class="flex items-center gap-2" :class="lengthOk ? 'font-medium text-pine-accent' : 'text-ink-muted'">
                      <Check class="h-3.5 w-3.5" aria-hidden="true" :stroke-width="2" />
                      <span>{{ t('activate.step3.ruleLength') }}</span>
                    </li>
                    <li class="flex items-center gap-2" :class="alnumOk ? 'font-medium text-pine-accent' : 'text-ink-muted'">
                      <Check class="h-3.5 w-3.5" aria-hidden="true" :stroke-width="2" />
                      <span>{{ t('activate.step3.ruleAlnum') }}</span>
                    </li>
                    <li class="flex items-center gap-2" :class="matchOk ? 'font-medium text-pine-accent' : 'text-ink-muted'">
                      <Check class="h-3.5 w-3.5" aria-hidden="true" :stroke-width="2" />
                      <span>{{ t('activate.step3.ruleMatch') }}</span>
                    </li>
                  </ul>

                <UiButton type="submit" class="max-w-full whitespace-normal" :disabled="!canSubmitPassword" :loading="updatingPassword"
                  data-gs="account-submit-password">
                  {{ t(updatingPassword ? 'account.submittingPassword' : 'account.submitPassword') }}
                </UiButton>
              </fieldset>
            </form>
          </template>
        </div>
      </div>
    </section>

    <section class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle px-4 py-4 sm:px-5" data-gs="account-session-card">
      <div class="flex min-w-0 flex-1 items-center gap-3">
        <IridescentBadge icon="shield" :size="32" variant="sky" />
      <p class="max-w-md text-xs leading-relaxed text-ink-secondary">{{ t('account.sessionCardDesc') }}</p>
      </div>
      <UiButton variant="ghost" class="text-cinnabar-ink hover:bg-cinnabar-bg hover:text-cinnabar-ink"
        :loading="loggingOut" :disabled="updatingPassword" data-gs="account-logout-btn" @click="handleLogout">
        <LogOut v-if="!loggingOut" :size="15" aria-hidden="true" />
        {{ t(loggingOut ? 'account.loggingOut' : 'account.logoutBtn') }}
      </UiButton>
    </section>
    </div>
    </div>
  </div>
</template>
