<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import ProductSchematic from './ProductSchematic.vue';

defineProps<{ src?: string; name: string; subtitle?: string; category?: string; productId?: string; thumbnail?: boolean }>();
const { t } = useI18n();
const failed = ref<string>();
</script>

<template>
  <span
    v-if="thumbnail"
    class="inline-flex h-12 w-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border-subtle bg-surface-subtle/55 p-1 text-ink-muted"
    :data-gs="src && failed !== src ? undefined : 'catalog-product-placeholder'"
    aria-hidden="true"
  >
    <img
      v-if="src && failed !== src"
      :key="src"
      :src="src"
      alt=""
      class="size-full object-contain"
      loading="lazy"
      decoding="async"
      referrerpolicy="no-referrer"
      @error="failed = src"
    />
    <ProductSchematic v-else :name="name" :category="category" :product-id="productId" class="size-10 text-brand-ink" />
  </span>

  <figure
    v-else
    class="gs-blueprint-grid relative my-2 overflow-hidden rounded-xl border border-border-subtle bg-surface-subtle/35"
    :data-gs="src && failed !== src ? undefined : 'catalog-product-placeholder'"
  >
    <div v-if="src && failed !== src" class="flex h-52 items-center justify-center p-4 sm:h-60">
      <img
        :key="src"
        :src="src"
        :alt="name"
        class="max-h-full max-w-full rounded-sm object-contain"
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
        @error="failed = src"
      />
    </div>
    <div v-else class="flex h-24 flex-col items-center justify-center gap-1.5 px-4 text-xs text-ink-muted">
      <ProductSchematic :name="name" :category="category" :product-id="productId" class="size-16 text-brand-ink" />
      <span>{{ t('catalog.products.schematic') }}</span>
    </div>
    <figcaption
      v-if="subtitle"
      class="flex items-center justify-between gap-2 border-t border-border-subtle bg-surface/85 px-3.5 py-1.5 text-[11px] text-ink-muted"
    >
      <span class="truncate">{{ t('catalog.products.sheet') }}</span>
      <span class="gs-tabular truncate font-mono">{{ subtitle }}</span>
    </figcaption>
  </figure>
</template>
