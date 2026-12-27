<script setup lang="ts">
import { Clock3, RefreshCw, Wrench } from '@lucide/vue';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchSession } from '@/api/domains/auth';
import { DialogRoot, DialogPortal, DialogContent, DialogTitle, DialogDescription } from 'reka-ui';
import { UiButton } from '@/components/ui';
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
  <DialogRoot :open="isActive">
    <DialogPortal>
      <DialogContent
        role="alertdialog"
        class="fixed inset-0 z-[90] overflow-y-auto bg-shell px-4 py-8 text-ink-primary outline-none"
        data-gs="maintenance-hold-shield"
        @escape-key-down.prevent
        @interact-outside.prevent
      >
        <section class="mx-auto flex min-h-[calc(100dvh-4rem)] max-w-md flex-col justify-center">
          <div class="rounded-lg border border-border-subtle bg-surface p-6 shadow-warm-md sm:p-9">
            <img src="/logo-wordmark.svg" :alt="t('common.brand')" class="h-8 dark:hidden" />
            <img src="/logo-wordmark-dark.svg" :alt="t('common.brand')" class="hidden h-8 dark:block" />
            <div class="mt-9 flex gap-2 text-brand-vivid" aria-hidden="true">
              <Wrench :size="28" :stroke-width="1.6" />
              <Clock3 :size="28" :stroke-width="1.6" />
            </div>
            <DialogTitle class="mt-4 text-xl font-semibold">{{ t('maintenance.title') }}</DialogTitle>
            <DialogDescription class="mt-2 text-sm leading-relaxed text-ink-secondary">
              {{ t('maintenance.description') }}
            </DialogDescription>
            <div
              class="mt-6 flex items-center justify-between gap-2 border-t border-border-subtle pt-4 text-sm"
            >
              <span>{{
                remaining > 0 ? t('maintenance.countdownLabel') : t('maintenance.readyToRetry')
              }}</span>
              <span role="timer" class="shrink-0 font-semibold text-brand-primary">
                {{ t('maintenance.countdownUnit', { seconds: remaining }) }}
              </span>
            </div>
            <UiButton
              :loading="retrying"
              size="md"
              class="mt-4 w-full"
              data-gs="maintenance-retry-btn"
              @click="probeRecovery"
            >
              <RefreshCw v-if="!retrying" :size="16" aria-hidden="true" />
              {{ retrying ? t('maintenance.retrying') : t('maintenance.retryNow') }}
            </UiButton>
            <p class="mt-4 text-xs text-ink-muted">{{ t('maintenance.footerHint') }}</p>
          </div>
        </section>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
