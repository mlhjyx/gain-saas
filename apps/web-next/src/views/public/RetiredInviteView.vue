<script setup lang="ts">
import AuthGlobe from './AuthGlobe.vue';
import { ArrowRight, Globe, Moon, Sun } from '@lucide/vue';
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { EmptyRestrictedSeal, GainosOpticalIcon } from '@/assets/brand';
import { loadLocaleMessages } from '@/i18n';
import { ROUTES } from '@/router/navigation';
import { useUiPrefsStore } from '@/stores/uiPrefs';

// 退役邀请链接（/accept-invite、/invite/*、/join/*）静态温和升级页：零 410 接口调用。
const { t } = useI18n();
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
      <RouterLink :to="ROUTES.LOGIN" class="inline-flex items-center">
        <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-7.5 w-auto dark:hidden" />
        <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-7.5 w-auto dark:block" />
      </RouterLink>

      <div class="flex items-center gap-1.5">
        <button
          type="button"
          class="inline-flex h-8 items-center gap-1 rounded-lg border border-border-subtle bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:border-border-strong hover:text-ink-primary"
          :aria-label="t('common.switchLocale')"
          data-gs="retired-toggle-locale"
          @click="toggleLocale"
        >
          <Globe class="h-3.5 w-3.5" :stroke-width="1.6" />
          <span>{{ uiPrefs.locale === 'zh-CN' ? t('common.localeShortEn') : t('common.localeShortZh') }}</span>
        </button>
        <button
          type="button"
          class="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border-subtle bg-surface text-ink-secondary transition-colors hover:border-border-strong hover:text-ink-primary"
          :aria-label="isDark ? t('common.switchToLight') : t('common.switchToDark')"
          data-gs="retired-toggle-theme"
          @click="toggleTheme"
        >
          <Sun v-if="isDark" class="h-4 w-4" :stroke-width="1.6" />
          <Moon v-else class="h-4 w-4" :stroke-width="1.6" />
        </button>
      </div>
    </header>
    <div class="grid flex-1 lg:grid-cols-2">
    <main class="mx-auto my-auto w-full max-w-[496px] px-6 py-10 sm:px-10">
      <section data-gs="retired-invite-card">
        <div class="flex justify-center pb-2">
          <EmptyRestrictedSeal :width="180" :height="114" :title="t('auth.retiredInviteUpgrade.title')" />
        </div>

        <h1 class="mt-2 text-center font-display text-2xl font-semibold tracking-[-0.025em] text-ink-primary">
          {{ t('auth.retiredInviteUpgrade.title') }}
        </h1>
        <p class="mt-2.5 text-center text-sm leading-[1.6] text-ink-secondary">
          {{ t('auth.retiredInviteUpgrade.description') }}
        </p>

        <ol class="gs-warm-tray mt-6 space-y-2.5 p-4 text-[13px] leading-[1.55] text-ink-secondary">
          <li class="flex items-start gap-2.5">
            <span class="gs-tabular mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-tint font-mono text-[11px] font-semibold text-brand-ink">
              1
            </span>
            <span>{{ t('auth.retiredInviteUpgrade.guideStep1') }}</span>
          </li>
          <li class="flex items-start gap-2.5">
            <span class="gs-tabular mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-tint font-mono text-[11px] font-semibold text-brand-ink">
              2
            </span>
            <span>{{ t('auth.retiredInviteUpgrade.guideStep2') }}</span>
          </li>
          <li class="flex items-start gap-2.5">
            <span class="gs-tabular mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-brand-tint font-mono text-[11px] font-semibold text-brand-ink">
              3
            </span>
            <span>{{ t('auth.retiredInviteUpgrade.guideStep3') }}</span>
          </li>
        </ol>

        <div class="mt-6 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          <RouterLink
            :to="ROUTES.ACTIVATE_EMPLOYEE"
            class="gs-pressable inline-flex h-10 items-center justify-center gap-2 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta transition-colors hover:bg-cta-hover"
            data-gs="retired-go-activate-employee"
          >
            <GainosOpticalIcon name="shield" :size="16" />
            <span>{{ t('auth.retiredInviteUpgrade.goActivateEmployee') }}</span>
            <ArrowRight class="h-4 w-4" :stroke-width="1.75" />
          </RouterLink>

          <div class="flex items-center justify-center gap-3 text-xs font-medium">
            <RouterLink
              :to="ROUTES.ACTIVATE_OWNER"
              class="text-ink-secondary hover:text-ink-primary hover:underline"
              data-gs="retired-go-activate-owner"
            >
              {{ t('auth.retiredInviteUpgrade.goActivateOwner') }}
            </RouterLink>
            <span class="text-border-strong" aria-hidden="true">·</span>
            <RouterLink
              :to="ROUTES.LOGIN"
              class="text-brand-primary hover:text-brand-hover hover:underline"
              data-gs="retired-go-login"
            >
              {{ t('auth.retiredInviteUpgrade.goLogin') }}
            </RouterLink>
          </div>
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
