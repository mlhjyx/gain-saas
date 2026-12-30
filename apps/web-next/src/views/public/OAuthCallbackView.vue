<script setup lang="ts">
import AuthGlobe from './AuthGlobe.vue';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Mail,
  ShieldAlert,
} from '@lucide/vue';
import { computed, onMounted, ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { ApiError, httpGet } from '@/api/http';
import { ROUTES } from '@/router/navigation';

const { t } = useI18n();
const route = useRoute();

type CallbackState = 'processing' | 'success' | 'denied' | 'error';

const state = ref<CallbackState>('processing');
const detailMessage = ref('');

const providerSlug = computed(() => {
  const raw = route.params.provider;
  const first = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
  return first.toLowerCase();
});

const providerLabel = computed(() => {
  if (providerSlug.value === 'google') return t('oauth.providerGoogle');
  if (providerSlug.value === 'm365' || providerSlug.value === 'microsoft') return t('oauth.providerMicrosoft');
  return t('oauth.providerOther');
});

onMounted(async () => {
  const oauthError = typeof route.query.error === 'string' ? route.query.error : undefined;
  const code = typeof route.query.code === 'string' ? route.query.code : undefined;
  const oauthState = typeof route.query.state === 'string' ? route.query.state : undefined;

  if (oauthError) {
    state.value = 'denied';
    detailMessage.value = oauthError;
    return;
  }

  if (!providerSlug.value || !code || !oauthState) {
    state.value = 'error';
    detailMessage.value = t('oauth.missingParams');
    return;
  }

  try {
    await httpGet(`/outreach/oauth/${encodeURIComponent(providerSlug.value)}/callback`, {
      params: { code, state: oauthState },
      noStore: true,
    });
    state.value = 'success';
  } catch (err) {
    state.value = 'error';
    if (err instanceof ApiError) {
      detailMessage.value = err.message;
    } else {
      detailMessage.value = t('common.unknownError');
    }
  }
});
</script>

<template>
  <div class="flex min-h-screen flex-col bg-canvas text-ink-primary">
      <header class="flex min-h-[60px] items-center justify-between border-b border-border-subtle px-5 sm:px-8">
        <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-7 w-auto dark:hidden" />
        <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-7 w-auto dark:block" />
        <span class="inline-flex items-center gap-2 text-sm text-ink-secondary">
          <Mail class="h-3.5 w-3.5" :stroke-width="1.6" />
          <span>{{ providerLabel }}</span>
        </span>
      </header>
      <div class="grid flex-1 lg:grid-cols-2">
      <main class="gs-route-panel mx-auto my-auto w-full max-w-[480px] px-6 py-10" data-gs="oauth-callback-card">
      <!-- 处理中 -->
      <div v-if="state === 'processing'" class="py-4 text-center" role="status" data-gs="oauth-state-processing">
        <div
          class="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-brand-border bg-brand-tint text-brand-primary"
        >
          <Loader2 class="h-6 w-6 animate-spin" :stroke-width="1.75" />
        </div>
        <h1 class="mt-4 font-display text-lg font-semibold text-ink-primary">
          {{ t('oauth.processingTitle', { provider: providerLabel }) }}
        </h1>
        <p class="mt-2 text-sm leading-[1.55] text-ink-secondary">
          {{ t('oauth.processingDesc') }}
        </p>
      </div>

      <!-- 绑定成功 -->
      <div v-else-if="state === 'success'" class="py-2" data-gs="oauth-state-success">
        <div class="gs-panel-pine flex items-start gap-3 p-4">
          <CheckCircle2 class="mt-0.5 h-5 w-5 shrink-0 text-pine-accent" :stroke-width="1.75" />
          <div>
            <h1 class="font-display text-base font-semibold">
              {{ t('oauth.successTitle', { provider: providerLabel }) }}
            </h1>
            <p class="mt-1 text-[13px] leading-[1.55]">
              {{ t('oauth.successDesc') }}
            </p>
          </div>
        </div>
      </div>

      <!-- 授权拒绝 / 取消 -->
      <div v-else-if="state === 'denied'" class="py-2" data-gs="oauth-state-denied">
        <div class="gs-panel-brass flex items-start gap-3 p-4">
          <AlertTriangle class="mt-0.5 h-5 w-5 shrink-0 text-brass-accent" :stroke-width="1.75" />
          <div>
            <h1 class="font-display text-base font-semibold">
              {{ t('oauth.deniedTitle') }}
            </h1>
            <p class="mt-1 text-[13px] leading-[1.55]">
              {{ t('oauth.deniedDesc') }}
            </p>
          </div>
        </div>
      </div>

      <!-- 校验失败 -->
      <div v-else class="py-2" data-gs="oauth-state-error">
        <div class="gs-panel-cinnabar flex items-start gap-3 p-4">
          <ShieldAlert class="mt-0.5 h-5 w-5 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
          <div>
            <h1 class="font-display text-base font-semibold">
              {{ t('oauth.errorTitle') }}
            </h1>
            <p class="mt-1 text-[13px] leading-[1.55]">
              {{ detailMessage || t('oauth.errorDesc') }}
            </p>
          </div>
        </div>
        <p class="mt-3 text-xs text-ink-muted">
          {{ t('oauth.retryHint') }}
        </p>
      </div>

      <div class="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
        <RouterLink
          :to="ROUTES.SETTINGS_CHANNELS"
          class="gs-motion-press inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-brand-primary px-4 text-sm font-medium text-on-brand hover:bg-brand-hover"
          data-gs="oauth-back-channels"
        >
          <span>{{ t('oauth.backToChannels') }}</span>
          <ArrowRight class="h-4 w-4" :stroke-width="1.75" />
        </RouterLink>

        <RouterLink
          :to="ROUTES.TODAY"
          class="text-xs font-medium text-ink-secondary hover:text-ink-primary hover:underline"
          data-gs="oauth-back-today"
        >
          {{ t('oauth.backToToday') }}
        </RouterLink>
      </div>
    </main>
    <AuthGlobe />
    </div>
  </div>
</template>
