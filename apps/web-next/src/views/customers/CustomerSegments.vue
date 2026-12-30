<script setup lang="ts" generic="T extends string | number">
import { useResizeObserver } from '@vueuse/core';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';

const props = defineProps<{ items: readonly T[]; active: T; label: string; kind: 'tab' | 'view' | 'size' }>();
const emit = defineEmits<{ change: [value: T] }>();
const rail = ref<HTMLElement>();
const slider = ref<{ width: string; transform: string }>();
function align() {
  const button = rail.value?.querySelector<HTMLButtonElement>('[aria-pressed=true]');
  if (button) slider.value = { width: button.offsetWidth + 'px', transform: 'translateX(' + button.offsetLeft + 'px)' };
}
const animate = ref(false);
let frame: number;
onMounted(() => {
  align();
  // Let the initial position paint before enabling transitions.
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => { animate.value = true; });
  });
});
onBeforeUnmount(() => cancelAnimationFrame(frame));
useResizeObserver(rail, align);
watch(() => [props.active, props.label], align, { flush: 'post' });
</script>

<template>
  <div class="max-w-full overflow-x-auto">
    <div ref="rail" role="group" :aria-label="label" :data-kind="kind"
      class="relative flex w-max rounded-lg border border-border-subtle bg-surface p-0.5 text-xs">
      <span aria-hidden="true" v-if="slider" :class="{ slider: animate }" class="pointer-events-none absolute inset-y-0.5 left-0 rounded-md bg-brand-tint" :style="slider" />
      <button v-for="item in items" :key="item" type="button" :aria-pressed="item === active"
        :class="kind === 'tab' && 'max-[30rem]:px-[.35rem]'"
        :data-tab="kind === 'tab' ? item : undefined" :data-gs="kind === 'view' ? 'customers-view-option' : 'customers-' + kind"
        class="relative inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 whitespace-nowrap text-ink-secondary hover:text-brand-primary focus-visible:-outline-offset-2 aria-pressed:font-semibold aria-pressed:text-brand-ink"
        @click="item !== active && emit('change', item)">
        <slot :item="item">{{ item }}</slot>
      </button>
    </div>
  </div>
</template>

<style scoped>
[data-kind='size'] button { width: 2.625rem; font-variant-numeric: tabular-nums; }
@media (prefers-reduced-motion: no-preference) {
  .slider { transition: transform 190ms cubic-bezier(.22,1,.36,1), width 190ms cubic-bezier(.22,1,.36,1); }
}
</style>
