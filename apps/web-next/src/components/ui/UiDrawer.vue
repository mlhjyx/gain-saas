<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import GainIcon from '../visual/GainIcon.vue';
import {
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
import { computed } from 'vue';
import { createReusableTemplate, useMediaQuery } from '@vueuse/core';
import { cn } from './cn';

const { t } = useI18n();
const open = defineModel<boolean>('open', { default: false });

const props = withDefaults(
  defineProps<{
    title: string;
    description?: string;
    size?: 'md' | 'lg';
    docked?: boolean;
  }>(),
  {
    description: '',
    size: 'md',
  },
);

const [DefineBody, DrawerBody] = createReusableTemplate();
const desktop = useMediaQuery('(min-width: 48rem)');

const isDocked = computed(() => props.docked && desktop.value);
const panelSizeClass = computed(() => (props.size === 'lg' ? 'sm:max-w-[700px]' : 'sm:max-w-[560px]'));
</script>

<template>
  <DefineBody>
    <header
      class="flex shrink-0 items-start justify-between gap-2 border-b border-border-subtle bg-surface px-4 py-4 sm:px-6 sm:py-5"
    >
      <div class="min-w-0 flex-1">
        <component
          :is="isDocked ? 'h2' : DialogTitle"
          class="wrap-anywhere font-display text-[17px] leading-snug font-semibold tracking-[-0.02em] text-ink-primary"
        >
          {{ title }}
        </component>
        <component
          :is="isDocked ? 'p' : DialogDescription"
          v-if="description"
          class="mt-1 text-xs text-ink-secondary"
        >
          {{ description }}
        </component>
      </div>
      <slot name="header-actions" />
      <button
        type="button"
        @click="open = false"
        class="gs-motion-press inline-flex size-11 md:size-8 shrink-0 cursor-pointer items-center justify-center rounded-sm text-ink-muted hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
        :aria-label="t('common.close')"
      >
        <GainIcon name="x" :size="16" />
      </button>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5 text-sm text-ink-primary">
      <slot />
    </div>

    <footer
      v-if="$slots.footer"
      class="flex shrink-0 items-center flex-wrap justify-end gap-2.5 border-t border-border-subtle bg-surface px-4 py-4 sm:px-6"
    >
      <slot name="footer" />
    </footer>
  </DefineBody>
  <aside
    v-if="isDocked && open"
    class="gs-split-inspector flex flex-col text-ink-primary"
    :aria-label="title"
    @keydown.esc.stop="open = false"
  >
    <DrawerBody />
  </aside>
  <DialogRoot v-else-if="!isDocked" v-model:open="open">
    <DialogPortal>
      <DialogOverlay
        class="gs-motion-overlay fixed inset-0 z-50 bg-[var(--gs-bg-scrim)]"
      />
      <DialogContent
        :inert="!open"
        tabindex="-1"
        @open-auto-focus.prevent="($event.currentTarget as HTMLElement | null)?.focus?.()"
        :class="
          cn(
            'gs-drawer-surface gs-motion-drawer fixed inset-y-0 right-0 z-50 flex w-full max-w-full flex-col text-ink-primary focus:outline-none',
            panelSizeClass,
          )
        "
      >
        <DrawerBody />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
