<script setup lang="ts" generic="T extends { id: string }">
import { useMediaQuery } from '@vueuse/core';
import { computed, nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { GainIcon } from '@/components/visual';

const props = defineProps<{ rows: T[]; label: string; rowHook: string }>();
const selectedId = defineModel<string>();
const { t } = useI18n();
const wide = useMediaQuery('(min-width: 1024px)');
const list = ref<HTMLElement>();
const back = ref<HTMLButtonElement>();
const showDetail = ref(false);
const selected = computed(() => props.rows.find(row => row.id === selectedId.value) ?? props.rows[0]);

async function choose(id: string) {
  selectedId.value = id;
  showDetail.value = true;
  if (!wide.value) {
    await nextTick();
    back.value?.focus();
    back.value?.scrollIntoView({ block: 'nearest' });
  }
}

async function showList() {
  showDetail.value = false;
  await nextTick();
  list.value?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus();
}
</script>

<template>
  <div class="min-w-0 flex-1 lg:grid lg:grid-cols-[minmax(0,1.35fr)_minmax(360px,0.95fr)]">
    <div v-show="wide || !showDetail || !selected" ref="list" class="flex min-w-0 flex-col bg-canvas">
      <slot name="before" />
      <slot name="listHeader" />
      <div
        :key="rows[0]?.id"
        role="group"
        :aria-label="label"
        class="min-h-0 flex-1 lg:max-h-[max(28rem,calc(100dvh-14.5rem))] lg:overflow-y-auto"
      >
        <button
          v-for="row in rows"
          :key="row.id"
          type="button"
          :data-gs="rowHook"
          :aria-current="row.id === selected?.id && (wide || selectedId === row.id) ? 'true' : undefined"
          :class="[
            'group flex min-h-[70px] w-full cursor-pointer items-center gap-3.5 border-b border-border-subtle px-5 py-3 text-left outline-offset-[-2px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-focus-ring',
            row.id === selected?.id && wide
              ? 'bg-[var(--gs-bg-row-selected)] shadow-[inset_2.5px_0_0_var(--gs-brand-vivid)]'
              : 'bg-surface hover:bg-surface-hover active:bg-surface-active',
          ]"
          @click="choose(row.id)"
        >
          <slot name="row" :row="row" :selected="row.id === selected?.id && wide" />
          <GainIcon
            name="chevronRight"
            :size="15"
            class="shrink-0 text-ink-muted transition-colors group-hover:text-brand-primary"
          />
        </button>
      </div>
      <slot name="after" />
    </div>

    <article
      v-if="selected && (wide || showDetail)"
      class="gs-split-inspector flex min-w-0 flex-col [overflow-wrap:anywhere]"
      data-gs="catalog-detail"
    >
      <div class="min-h-0 flex-1 px-5 pt-5 sm:px-6 lg:max-h-[max(28rem,calc(100dvh-12.5rem))] lg:overflow-y-auto"
        :class="$slots.detailFooter ? 'pb-16' : 'pb-5'">
        <button
          v-if="!wide"
          ref="back"
          type="button"
          data-gs="catalog-back"
          class="mb-4 inline-flex min-h-9 cursor-pointer items-center gap-1 text-sm font-medium text-brand-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus-ring"
          @click="showList"
        >
          <GainIcon name="chevronLeft" :size="15" />
          {{ t('catalog.products.back', { label }) }}
        </button>
        <slot name="detail" :row="selected" />
      </div>
      <div
        v-if="$slots.detailFooter"
        class="shrink-0 border-t border-border-subtle bg-surface px-5 py-3 sm:px-6"
      >
        <slot name="detailFooter" :row="selected" />
      </div>
    </article>
  </div>
</template>
