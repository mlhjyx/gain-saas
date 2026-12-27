<script setup lang="ts">
import { computed } from 'vue';
import ChannelBrandIcon, { type ChannelName } from './ChannelBrandIcon.vue';

const props = withDefaults(
  defineProps<{
    kind: 'company' | 'person';
    name: string;
    size?: 'xs' | 'sm' | 'md' | 'lg';
    badgeChannel?: ChannelName;
  }>(),
  { size: 'md' },
);

const palettes = ['warm', 'slate', 'blue', 'teal', 'violet', 'coral'];
const dimensions = { xs: 24, sm: 32, md: 40, lg: 64 };
const pixels = computed(() => dimensions[props.size]);
const label = computed(() => props.name.trim().normalize('NFC') || '?');
const initial = computed(() => Array.from(label.value)[0]?.toUpperCase());
const palette = computed(() => {
  let hash = 0;
  for (const character of label.value.toLowerCase()) {
    hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  }
  return palettes[hash % palettes.length];
});
</script>

<template>
  <span
    class="relative inline-flex shrink-0 items-center justify-center align-middle leading-none"
    :class="kind === 'company' ? 'rounded-[22%] font-display font-extrabold' : 'rounded-full font-semibold'"
    :style="{
      width: pixels + 'px',
      height: pixels + 'px',
      fontSize: Math.round(pixels * 0.46) + 'px',
      color: `var(--gs-avatar-${palette}-ink)`,
      backgroundColor: `var(--gs-avatar-${palette}-bg)`,
    }"
    role="img"
    :aria-label="badgeChannel ? name + ' · ' + badgeChannel : name"
  >
    <span :class="kind === 'company' ? '-skew-x-12' : ''">{{ initial }}</span>
    <span v-if="badgeChannel" class="absolute -right-0.5 -bottom-0.5 rounded-full bg-surface p-px">
      <ChannelBrandIcon :name="badgeChannel" :size="Math.max(12, Math.round(pixels * 0.4))" />
    </span>
  </span>
</template>
