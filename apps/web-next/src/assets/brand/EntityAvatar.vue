<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import CompanyEmblemIcon from './CompanyEmblemIcon.vue';
import { COMPANY_EMBLEMS, resolveCompanyEmblem, type CompanyEmblemKind } from './company-emblems';
import { countryFlag } from '@/utils/country';
import { safeExternalHref } from '@/utils/url';
import ChannelBrandIcon, { type ChannelName } from './ChannelBrandIcon.vue';

const props = withDefaults(
  defineProps<{
    kind: 'company' | 'person';
    name: string;
    size?: 'xs' | 'sm' | 'md' | 'lg';
    badgeChannel?: ChannelName;
    src?: string | null;
    country?: string | null;
    industry?: string | null;
    businessModel?: string | null;
    category?: string | null;
    attributes?: Record<string, unknown> | null;
    emblem?: CompanyEmblemKind | null;
    /** Use a company monogram instead of the industry symbol when a logo is unavailable. */
    initialsOnly?: boolean;
  }>(),
  { size: 'md' },
);

const emit = defineEmits<{ imageLoaded: [path: string] }>();
const { locale } = useI18n();
const palettes = ['warm', 'slate', 'blue', 'teal', 'violet', 'coral'];
const dimensions = { xs: 24, sm: 32, md: 40, lg: 64 };
const pixels = computed(() => dimensions[props.size]);
const label = computed(() => (typeof props.name === 'string' ? props.name : '').trim().normalize('NFC') || '?');
const companyEmblem = computed(() => {
  if (props.kind !== 'company' || props.initialsOnly) return null;
  const explicit = typeof props.emblem === 'string' && Object.hasOwn(COMPANY_EMBLEMS, props.emblem)
    ? COMPANY_EMBLEMS[props.emblem]
    : undefined;
  return explicit ?? resolveCompanyEmblem(props);
});
const companyTitle = computed(() => {
  const meta = companyEmblem.value;
  if (!meta) return undefined;
  return label.value + ' · ' + (locale.value === 'en-US' ? meta.labelEn : meta.labelZh);
});
const accessibleName = computed(() => {
  const name = companyTitle.value ?? label.value;
  return props.badgeChannel ? name + ' · ' + props.badgeChannel : name;
});
const imgFailed = ref(false);
watch(() => props.src, () => {
  imgFailed.value = false;
});
const safeSrc = computed(() => {
  const src = typeof props.src === 'string' ? props.src.trim() : '';
  if (!src || /[\\\p{Cc}]/u.test(src)) return undefined;
  if (src.startsWith('/') && !src.startsWith('//')) return src;
  return safeExternalHref(src);
});
const flag = computed(() => {
  if (props.kind !== 'company' || props.badgeChannel || pixels.value < dimensions.md) return '';
  return typeof props.country === 'string' ? countryFlag(props.country) : '';
});

const initials = computed(() => {
  const name = label.value.replace(/(?:\s*[(（][^()（）]*[)）])+\s*$/u, '').trim();
  const cjk = name.match(/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u);
  if (cjk) {
    const chars = Array.from(cjk[0]);
    if (props.size === 'xs') return chars[0]!;
    if (props.kind === 'person' && chars.length === 3) return chars.slice(1).join('');
    return chars.slice(0, 2).join('');
  }

  const words = name.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’]*/gu) ?? [];
  while (words.length > 1 && /^(dr|mr|ms|mrs|prof)$/i.test(words[0]!)) words.shift();
  while (words.length > 1 && /^(gmbh|co|ltd|inc|bv|ag|llc|corp)$/i.test(words.at(-1)!)) words.pop();
  const first = words[0];
  if (!first) return '?';
  if (props.kind === 'company' && props.initialsOnly && words.length === 1) {
    return Array.from(first.toUpperCase())[0]!;
  }
  const last = words.at(-1)!;
  const letters = words.length === 1
    ? first.replace(/['’]/g, '')
    : Array.from(first)[0] + Array.from(last)[0]!;
  return Array.from(letters.toUpperCase()).slice(0, 2).join('');
});
const fontSize = computed(() => Math.round(pixels.value * (Array.from(initials.value).length > 1 ? 0.36 : 0.44)));
const palette = computed(() => {
  if (companyEmblem.value) return companyEmblem.value.palette;
  let hash = 0;
  for (const character of label.value.toLowerCase()) {
    hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  }
  return palettes[hash % palettes.length];
});
const monogram = computed(() => props.kind === 'company' && props.initialsOnly);
</script>

<template>
  <span
    class="relative inline-flex shrink-0 items-center justify-center align-middle leading-none"
    :class="kind === 'company' ? 'rounded-[24%] font-semibold' : 'rounded-full font-semibold'"
    :style="{
      width: pixels + 'px',
      height: pixels + 'px',
      fontSize: kind === 'person' || monogram ? fontSize + 'px' : undefined,
      color: `var(--gs-avatar-${palette}-${monogram ? 'bg' : 'ink'})`,
      backgroundColor: `var(--gs-avatar-${palette}-${monogram ? 'ink' : 'bg'})`,
    }"
    role="img"
    :aria-label="accessibleName"
    :title="companyTitle"
  >
    <span class="flex size-full items-center justify-center overflow-hidden rounded-[inherit]">
      <img
        v-if="safeSrc && !imgFailed"
        :key="safeSrc"
        :src="safeSrc"
        :alt="label"
        class="size-full object-cover"
        loading="lazy"
        decoding="async"
        @load="emit('imageLoaded', ($event.target as HTMLImageElement).getAttribute('src') || '')"
        @error="imgFailed = true"
      />
      <CompanyEmblemIcon v-else-if="companyEmblem" :kind="companyEmblem.kind" :size="Math.round(pixels * 0.56)" />
      <template v-else>{{ initials }}</template>
    </span>
    <span class="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-black/8 dark:ring-white/12" />
    <span v-if="badgeChannel" class="absolute -right-0.5 -bottom-0.5 rounded-full bg-surface p-px">
      <ChannelBrandIcon :name="badgeChannel" :size="Math.max(12, Math.round(pixels * 0.4))" />
    </span>
    <span v-else-if="flag" class="absolute -right-0.5 -bottom-0.5 rounded bg-surface p-0.5 text-[10px] leading-none">
      {{ flag }}
    </span>
  </span>
</template>
