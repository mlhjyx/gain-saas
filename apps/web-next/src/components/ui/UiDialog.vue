<script setup lang="ts">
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

const open = defineModel<boolean>('open', { default: false });

withDefaults(
  defineProps<{
    title: string;
    description?: string;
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
        <header class="flex shrink-0 items-start justify-between gap-4 border-b border-border-subtle px-6 py-5">
          <div class="min-w-0 flex-1">
            <DialogTitle class="font-display text-base leading-snug font-semibold tracking-[-0.02em] text-ink-primary">
              {{ title }}
            </DialogTitle>
            <DialogDescription v-if="description" class="mt-1 text-sm text-ink-secondary">
              {{ description }}
            </DialogDescription>
          </div>
          <DialogClose
            class="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-sm text-ink-muted transition-colors duration-150 hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            aria-label="Close"
          >
            <X :size="16" :stroke-width="1.75" aria-hidden="true" />
          </DialogClose>
        </header>

        <div class="flex-1 overflow-y-auto px-6 py-5 text-sm text-ink-primary">
          <slot />
        </div>

        <footer
          v-if="$slots.footer"
          class="flex shrink-0 items-center justify-end gap-2.5 rounded-b-lg border-t border-border-subtle bg-shell/85 px-6 py-4"
        >
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
