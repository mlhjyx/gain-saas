<script setup lang="ts">
import AuthGlobe from './AuthGlobe.vue';
import { ArrowLeft, Globe, Moon, Sun } from '@lucide/vue';
import { computed } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { GainosOpticalIcon } from '@/assets/brand';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES, routeBuilders } from '@/router/navigation';
import { useUiPrefsStore } from '@/stores/uiPrefs';

// 静态指引页：严格零 POST / 零网络请求，防止账号枚举与未授权重置。
const { t } = useI18n();
const route = useRoute();
const backToLogin = computed(() => routeBuilders.loginWithNext(
  typeof route.query.next === 'string' ? route.query.next : null,
));
const uiPrefs = useUiPrefsStore();
const isDark = computed(() => uiPrefs.theme === 'dark');

async function toggleLocale() {
  const next = uiPrefs.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  uiPrefs.setLocale(next);
  await loadLocaleMessages(next);
}

function toggleTheme() {
  uiPrefs.setTheme(isDark.value ? 'light' : 'dark');
}
</script>

<template>
  <div class="flex min-h-screen flex-col bg-canvas text-ink-primary">
    <header class="flex min-h-[60px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2 sm:px-8">
      <RouterLink :to="backToLogin" class="inline-flex items-center">
        <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-7.5 w-auto dark:hidden" />
        <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-7.5 w-auto dark:block" />
      </RouterLink>

      <div class="flex items-center gap-1.5">
        <button
          type="button"
          class="gs-motion-press inline-flex h-8 items-center gap-1 rounded-lg border border-border-subtle bg-surface px-2.5 text-xs font-medium text-ink-secondary hover:border-border-strong hover:text-ink-primary"
          :aria-label="t('common.switchLocale')"
          data-gs="reset-toggle-locale"
          @click="toggleLocale"
        >
          <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
          <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
        </button>
        <button
          type="button"
          class="gs-motion-press inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border-subtle bg-surface text-ink-secondary hover:border-border-strong hover:text-ink-primary"
          :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
          data-gs="reset-toggle-theme"
          @click="toggleTheme"
        >
          <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
          <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
        </button>
      </div>
    </header>
    <div class="grid flex-1 lg:grid-cols-2">
    <main class="gs-route-panel mx-auto my-auto w-full max-w-[496px] px-6 py-10 sm:px-10">
      <section data-gs="reset-password-card">
        <div class="flex items-start gap-3.5">
          <span
            class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border-tray-warm bg-tray-warm"
          >
            <GainosOpticalIcon name="vault" :size="24" />
          </span>
          <div>
            <h1 class="font-display text-2xl font-semibold tracking-[-0.025em] text-ink-primary">
              {{ t('resetPassword.title') }}
            </h1>
            <p class="mt-1.5 text-sm leading-[1.6] text-ink-secondary">
              {{ t('resetPassword.subtitle') }}
            </p>
          </div>
        </div>

        <div class="mt-6 space-y-3">
          <div class="gs-warm-tray flex items-start gap-3.5 p-4">
            <span
              class="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-surface"
            >
              <GainosOpticalIcon name="contacts" :size="20" />
            </span>
            <div>
              <h2 class="text-sm font-semibold text-ink-primary">
                {{ t('resetPassword.employeeCardTitle') }}
              </h2>
              <p class="mt-1 text-[13px] leading-[1.55] text-ink-secondary">
                {{ t('resetPassword.employeeCardDesc') }}
              </p>
            </div>
          </div>

          <div class="gs-warm-tray flex items-start gap-3.5 p-4">
            <span
              class="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-surface"
            >
              <GainosOpticalIcon name="buyers" :size="20" />
            </span>
            <div>
              <h2 class="text-sm font-semibold text-ink-primary">
                {{ t('resetPassword.adminCardTitle') }}
              </h2>
              <p class="mt-1 text-[13px] leading-[1.55] text-ink-secondary">
                {{ t('resetPassword.adminCardDesc') }}
              </p>
            </div>
          </div>
        </div>

        <div class="gs-panel-pine mt-5 flex items-start gap-2.5 px-3.5 py-2.5 text-xs leading-[1.5]">
          <GainosOpticalIcon name="shield" :size="16" class="mt-0.5 shrink-0" />
          <span>{{ t('resetPassword.securityNote') }}</span>
        </div>

        <div class="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-5">
          <RouterLink
            :to="backToLogin"
            class="gs-pressable inline-flex h-10 items-center gap-1.5 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta hover:bg-cta-hover"
            data-gs="reset-back-login"
          >
            <ArrowLeft class="h-4 w-4" :stroke-width="1.75" />
            <span>{{ t('resetPassword.backToLogin') }}</span>
          </RouterLink>

          <RouterLink
            :to="ROUTES.ACTIVATE_EMPLOYEE"
            class="text-xs font-medium text-brand-primary hover:text-brand-hover hover:underline"
            data-gs="reset-go-activate"
          >
            {{ t('resetPassword.goActivateEmployee') }}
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
