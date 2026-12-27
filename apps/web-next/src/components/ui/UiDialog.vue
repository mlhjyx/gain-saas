<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { X } from '@lucide/vue';
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';

const { t } = useI18n();
const open = defineModel<boolean>('open', { default: false });

withDefaults(
  defineProps<{
    title: string;
    description?: string;
    compact?: boolean;
  }>(),
  {
    description: '',
  },
);
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay
        class="fixed inset-0 z-70 bg-[var(--gs-bg-scrim)] backdrop-blur-[3px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 duration-200"
      />
      <DialogContent
        class="fixed inset-0 z-70 m-auto flex h-fit max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg flex-col rounded-lg border border-border-default bg-elevated text-ink-primary shadow-level-3 focus:outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 data-[state=open]:zoom-in-[0.97] data-[state=closed]:zoom-out-[0.98] duration-200"
      >
        <header
          :class="{ 'sr-only': compact }"
          class="flex shrink-0 items-start justify-between gap-2 border-b border-border-subtle px-4 py-4 sm:px-6 sm:py-5"
        >
          <div class="min-w-0 flex-1">
            <DialogTitle
              class="font-display text-base leading-snug font-semibold tracking-[-0.02em] text-ink-primary"
            >
              {{ title }}
            </DialogTitle>
            <DialogDescription v-if="description" class="mt-1 text-sm text-ink-secondary">
              {{ description }}
            </DialogDescription>
          </div>
          <slot name="header-actions" />
          <DialogClose
            v-if="!compact"
            class="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-sm text-ink-muted transition-colors duration-150 hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            :aria-label="t('common.close')"
          >
            <X :size="16" :stroke-width="1.75" aria-hidden="true" />
          </DialogClose>
        </header>

        <div
          class="flex-1 overflow-y-auto text-sm text-ink-primary"
          :class="compact ? 'p-4' : 'px-4 py-4 sm:px-6 sm:py-5'"
        >
          <slot />
        </div>

        <footer
          v-if="$slots.footer"
          class="flex shrink-0 items-center flex-wrap justify-end gap-2.5 rounded-b-lg border-t border-border-subtle bg-surface px-6 py-4"
        >
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
