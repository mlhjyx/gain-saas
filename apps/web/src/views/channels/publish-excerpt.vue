<script lang="ts" setup>
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { $t } from '#/locales';

const props = defineProps<{ text: string }>();
const paragraph = ref<HTMLElement>();
const expanded = ref(false);
const clipped = ref(false);
function measure() {
  const el = paragraph.value;
  if (el && !expanded.value) clipped.value = el.scrollHeight > el.clientHeight + 1;
}
let observer: ResizeObserver | undefined;
onMounted(() => {
  observer = new ResizeObserver(measure);
  if (paragraph.value) observer.observe(paragraph.value);
});
watch(() => props.text, measure, { flush: 'post' });
onUnmounted(() => observer?.disconnect());
</script>

<template>
  <div>
    <p ref="paragraph" :class="{ clipped: !expanded }">{{ text }}</p>
    <button v-if="clipped" type="button" :aria-expanded="expanded" @click="expanded = !expanded">
      {{ expanded ? $t('gainosChannels.publishing.collapseText') : $t('gainosChannels.publishing.expandText') }}
    </button>
  </div>
</template>

<style scoped>
p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.6; }
.clipped { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
button { padding: 4px 0; border: 0; background: transparent; color: var(--gs-accent-fg); cursor: pointer; }
button:hover { text-decoration: underline; }
@media (pointer: coarse) { button { min-height: 40px; } }
</style>
