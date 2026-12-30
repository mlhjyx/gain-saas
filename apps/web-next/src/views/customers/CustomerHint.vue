<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue';
import { TooltipContent, TooltipPortal, TooltipRoot, TooltipTrigger } from 'reka-ui';

defineProps<{ title: string; detail?: string }>();

const armed = ref(false);
const open = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
let pointerDown = false;

function close() {
  clearTimeout(timer);
  open.value = false;
}

function enter(event: PointerEvent) {
  if (event.pointerType === 'touch' || event.buttons) return;
  const wrapper = event.currentTarget as HTMLElement;
  armed.value = true;
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (!pointerDown && wrapper.matches(':hover')) open.value = true;
  }, 140);
}

function press() {
  pointerDown = true;
  close();
}

function leave() {
  pointerDown = false;
  close();
}

async function focus(event: FocusEvent) {
  if (pointerDown || !(event.target instanceof HTMLElement) || !event.target.matches(':focus-visible')) return;
  const wrapper = event.currentTarget as HTMLElement;
  clearTimeout(timer);
  if (!armed.value) {
    armed.value = true;
    // Mount the closed trigger first so Reka observes the opening transition.
    await nextTick();
    if (document.activeElement === document.body) {
      wrapper.querySelector<HTMLElement>('button,[tabindex]')?.focus({ preventScroll: true });
    }
  }
  if (wrapper.contains(document.activeElement)) open.value = true;
}

onBeforeUnmount(close);
</script>

<template>
  <span class="contents" @pointerenter="enter" @pointerleave="leave" @pointerdown="press"
    @pointerup="pointerDown = false" @pointercancel="leave" @focusin="focus">
    <slot v-if="!armed" />
    <TooltipRoot v-else v-model:open="open" :disabled="!open" disable-hoverable-content>
      <TooltipTrigger as-child><slot /></TooltipTrigger>
      <TooltipPortal>
        <TooltipContent :side-offset="7" :collision-padding="10" class="gs-motion-popover z-60 max-w-60 rounded-lg border border-border-default bg-elevated px-3 py-2 text-xs shadow-warm-float [overflow-wrap:anywhere]">
          <strong class="block font-medium text-ink-primary">{{ title }}</strong>
          <span v-if="detail" class="mt-1 block text-ink-secondary">{{ detail }}</span>
        </TooltipContent>
      </TooltipPortal>
    </TooltipRoot>
  </span>
</template>
