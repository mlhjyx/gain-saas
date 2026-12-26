<script setup lang="ts">
import { Loader2, RefreshCw } from '@lucide/vue';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchSession } from '@/api/domains/auth';
import { EmptyRestrictedSeal, GainosOpticalIcon } from '@/assets/brand';
import { useSessionStore } from '@/stores/session';

const { t } = useI18n();
const sessionStore = useSessionStore();

const remaining = ref<number>(0);
const retrying = ref(false);
let timer: ReturnType<typeof setInterval> | null = null;

const isActive = computed(() => sessionStore.maintenanceHoldSeconds !== null);

function stopTimer() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

async function probeRecovery() {
  if (retrying.value) return;
  retrying.value = true;
  try {
    await fetchSession();
    // 服务端已恢复响应，解除维护盾
    stopTimer();
    sessionStore.setMaintenanceHold(null);
  } catch {
    // 仍在维护中，重置短倒计时并保留手动重试能力
    if (sessionStore.maintenanceHoldSeconds !== null) {
      remaining.value = Math.max(15, sessionStore.maintenanceHoldSeconds);
      startCountdown();
    }
  } finally {
    retrying.value = false;
  }
}

function startCountdown() {
  stopTimer();
  timer = setInterval(() => {
    if (remaining.value <= 1) {
      remaining.value = 0;
      stopTimer();
      void probeRecovery();
    } else {
      remaining.value -= 1;
    }
  }, 1000);
}

watch(
  () => sessionStore.maintenanceHoldSeconds,
  (seconds) => {
    stopTimer();
    if (seconds !== null) {
      remaining.value = Math.max(1, Math.ceil(seconds));
      startCountdown();
    } else {
      remaining.value = 0;
    }
  },
  { immediate: true },
);

onUnmounted(stopTimer);
</script>

<template>
  <Teleport to="body">
    <div
      v-if="isActive"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="maintenance-shield-title"
      class="gs-cotton-shell gs-blueprint-grid fixed inset-0 z-[90] flex items-center justify-center p-4 text-ink-primary"
      data-gs="maintenance-hold-shield"
    >
      <section class="gs-card w-full max-w-[464px] rounded-2xl p-6 text-center shadow-warm-float sm:p-8">
        <div class="mb-4 flex items-center justify-center">
          <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-6.5 w-auto dark:hidden" />
          <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-6.5 w-auto dark:block" />
        </div>

        <div class="flex justify-center">
          <span class="gs-triad-amber inline-flex items-center gap-1.5 px-2.5 py-0.5 text-xs">
            <GainosOpticalIcon name="shield" :size="14" />
            <span>{{ t('maintenance.badge') }}</span>
          </span>
        </div>

        <div class="mt-4 flex justify-center">
          <EmptyRestrictedSeal :width="180" :height="114" :title="t('maintenance.title')" />
        </div>

        <h1
          id="maintenance-shield-title"
          class="mt-3 font-display text-xl font-semibold tracking-[-0.02em] text-ink-primary"
        >
          {{ t('maintenance.title') }}
        </h1>
        <p class="mt-2 text-sm leading-[1.6] text-ink-secondary">
          {{ t('maintenance.description') }}
        </p>

        <div class="gs-warm-tray mt-5 flex items-center justify-between px-4 py-3 text-sm">
          <span class="text-xs font-medium text-ink-secondary">
            {{ remaining > 0 ? t('maintenance.countdownLabel') : t('maintenance.readyToRetry') }}
          </span>
          <span class="gs-tabular font-mono text-base font-semibold text-brand-primary">
            {{ t('maintenance.countdownUnit', { seconds: remaining }) }}
          </span>
        </div>

        <button
          type="button"
          :disabled="retrying"
          data-gs="maintenance-retry-btn"
          class="gs-pressable mt-5 inline-flex h-10.5 w-full items-center justify-center gap-2 rounded-[10px] bg-cta px-4 text-sm font-medium text-cta-ink shadow-cta transition-colors hover:bg-cta-hover disabled:opacity-55"
          @click="probeRecovery"
        >
          <Loader2 v-if="retrying" class="h-4 w-4 animate-spin" :stroke-width="1.75" />
          <RefreshCw v-else class="h-4 w-4" :stroke-width="1.75" />
          <span>{{ retrying ? t('maintenance.retrying') : t('maintenance.retryNow') }}</span>
        </button>

        <p class="mt-4 text-xs text-ink-muted">
          {{ t('maintenance.footerHint') }}
        </p>
      </section>
    </div>
  </Teleport>
</template>
