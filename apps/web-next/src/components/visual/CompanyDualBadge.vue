<script lang="ts">
const colors = ['#1e40af', '#065f46', '#6b21a8', '#9f1239', '#155e75', '#4338ca'];
const emblems = [
  'M2 19 10 5h5L7 19z M10 19l5-9h5l-5 9z',
  'M12 2 22 8 12 14 2 8z M2 12l10 6 10-6v4l-10 6-10-6z',
  'M3 3h8v8H3z M13 3h8v8h-8z M3 13h8v8H3z M17 12l5 5-5 5-5-5z',
  'M12 2a10 10 0 0 1 10 10H12z M12 22A10 10 0 0 1 2 12h10z M10 3v7H3z M14 21v-7h7z',
];
</script>

<script setup lang="ts">
import { computed, ref, shallowReactive, watch } from 'vue';
import { useSessionStore } from '@/stores/session';
import { isUuid } from '@/utils/id';
import GainIcon, { type GainIconName } from './GainIcon.vue';

const props = defineProps<{
  stableId: string;
  name: string;
  /** The caller resolves contact identity and visibility before supplying a portrait. */
  portraitUrl?: string | null;
  pinIcon?: GainIconName;
}>();
const seed = computed(() => {
  let hash = 0;
  for (const part of props.stableId || props.name) hash = (Math.imul(hash, 31) + part.codePointAt(0)!) >>> 0;
  // Diffuse a sequential suffix so adjacent company IDs vary in both shape and color.
  return Math.imul(hash ^ (hash >>> 16), 0x9e3779b1) >>> 0;
});
const session = useSessionStore();
const generation = session.sessionGeneration;
const rejected = session.sessionResource('rejected-contact-avatars', () => shallowReactive(new Set<string>()));
const failed = ref(false);
watch([() => props.portraitUrl, () => props.stableId], () => { failed.value = false; });
const portrait = computed(() => {
  const path = props.portraitUrl;
  if (!path || failed.value || session.sessionGeneration !== generation || !session.isAdmin
    || !session.workspaceId || rejected.has(path.toLowerCase())) return;
  const parts = path.split('/');
  if (parts.length === 5 && path.startsWith('/api/contact-avatars/') && parts.slice(3).every(isUuid)) return path;
});
</script>

<template>
  <span
    class="relative inline-flex size-10 shrink-0 items-center justify-center rounded-[9px] align-middle text-white"
    :style="{ backgroundColor: colors[seed % colors.length] }" role="img" :aria-label="name"
  >
    <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true">
      <path :d="emblems[Math.floor(seed / colors.length) % emblems.length]" />
    </svg>
    <span
      v-if="portraitUrl || pinIcon" aria-hidden="true"
      class="absolute -right-1 -bottom-1 inline-flex size-[18px] items-center justify-center overflow-hidden rounded-full bg-brand-tint text-[10px] font-semibold text-brand-ink ring-2 ring-surface"
    >
      <img v-if="portrait" :key="portrait" :src="portrait" alt="" class="size-full object-cover" @error="failed = true" />
      <GainIcon v-else-if="pinIcon" :name="pinIcon" :size="12" />
      <template v-else>{{ Array.from(name.trim())[0]?.toUpperCase() || '?' }}</template>
    </span>
  </span>
</template>
