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
import { computed } from 'vue';
import { cn } from './cn';

const open = defineModel<boolean>('open', { default: false });

const props = withDefaults(
  defineProps<{
    title: string;
    description?: string;
    size?: 'md' | 'lg';
  }>(),
  {
    description: '',
    size: 'md',
  },
);

const panelSizeClass = computed(() =>
  props.size === 'lg' ? 'sm:max-w-[700px]' : 'sm:max-w-[560px]',
);
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay
        class="fixed inset-0 z-50 bg-[var(--gs-bg-scrim)] backdrop-blur-[3px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 duration-200"
      />
      <DialogContent
        tabindex="-1"
        @open-auto-focus.prevent="($event.currentTarget as HTMLElement | null)?.focus?.()"
        :class="
          cn(
            'gs-drawer-surface fixed inset-y-0 right-0 z-50 flex w-full max-w-full flex-col text-ink-primary focus:outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:slide-in-from-right data-[state=closed]:slide-out-to-right duration-250 ease-out',
            panelSizeClass,
          )
        "
      >
        <header class="flex shrink-0 items-start justify-between gap-4 border-b border-border-subtle bg-surface px-6 py-5">
          <div class="min-w-0 flex-1">
            <DialogTitle class="truncate font-display text-[17px] leading-snug font-semibold tracking-[-0.02em] text-ink-primary">
              {{ title }}
            </DialogTitle>
            <DialogDescription v-if="description" class="mt-1 text-xs text-ink-secondary">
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
          class="flex shrink-0 items-center justify-end gap-2.5 border-t border-border-subtle bg-shell/85 px-6 py-4"
        >
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
