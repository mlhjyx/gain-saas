<script setup lang="ts">
import { Copy, FileUp, Pencil } from '@lucide/vue';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { FileTypeIcon } from '@/assets/brand';
import { toast, UiButton, UiInput } from '@/components/ui';
import { GainIcon, IridescentBadge, VisualPrismArt } from '@/components/visual';
import { copyText } from '@/utils/clipboard';
import CatalogSplitView from './CatalogSplitView.vue';
import ProductVisual from './ProductVisual.vue';
import { documentIcon } from './file-type';
import type { CatalogProduct } from './catalog-products';

const props = withDefaults(defineProps<{
  products: CatalogProduct[];
  canEdit: boolean;
  canUpload?: boolean;
  hasApproved: boolean;
  hideInlineSearch?: boolean;
}>(), {
  canUpload: false,
});

const selectedId = defineModel<string>();
const search = defineModel<string>('search', { default: '' });

const emit = defineEmits<{
  edit: [];
  approved: [];
  library: [];
  upload: [];
  preview: [documentId: string, page?: number];
}>();

const { t } = useI18n();
const activeCategory = ref<string>('all');
const activeCert = ref<string>('');
const approvedOnly = ref(false);

function productType(product: CatalogProduct): string {
  return product.specs.find(spec => spec.field === 'type')?.value.trim() ?? '';
}

function productCerts(product: CatalogProduct): string[] {
  const raw = product.specs.find(spec => spec.field === 'certifications')?.value ?? '';
  if (!raw) return [];
  return [...new Set(raw.split(/[,，/·、|]+/).map(item => item.trim()).filter(Boolean))].slice(0, 4);
}

function productQuickSpecs(product: CatalogProduct): string[] {
  const preferred = product.specs.filter(spec =>
    spec.field === 'moq' || spec.field === 'leadTime' || spec.field === 'material' || spec.field === 'size',
  );
  const source = preferred.length ? preferred : product.specs.filter(spec => spec.field !== 'type' && spec.field !== 'certifications');
  return source.slice(0, 2).map(spec => spec.value);
}

function productManuals(product: CatalogProduct) {
  const seen = new Map<string, NonNullable<CatalogProduct['primarySource']>>();
  for (const material of product.materials) {
    if (!material.source) continue;
    const key = `${material.source.documentId}:${material.source.page ?? 0}`;
    if (!seen.has(key)) seen.set(key, material.source);
  }
  return [...seen.values()];
}

const categories = computed(() => {
  const found = new Set<string>();
  for (const product of props.products) {
    const type = productType(product);
    if (type) found.add(type);
  }
  return [...found].slice(0, 6);
});

const certOptions = computed(() => {
  const found = new Set<string>();
  for (const product of props.products) {
    for (const cert of productCerts(product)) found.add(cert);
  }
  return [...found].slice(0, 5);
});

const approvedReadyCount = computed(() =>
  props.products.filter(product => product.materials.length > 0).length,
);

const filtered = computed(() => {
  const query = search.value.trim().toLowerCase();
  return props.products.filter(product => {
    if (approvedOnly.value && product.materials.length === 0) return false;
    if (activeCategory.value === '__with_source' && !product.primarySource) return false;
    if (activeCategory.value === '__with_specs' && product.specs.length === 0) return false;
    if (activeCategory.value !== 'all' && !activeCategory.value.startsWith('__') && productType(product) !== activeCategory.value) {
      return false;
    }
    if (activeCert.value && !productCerts(product).includes(activeCert.value)) return false;
    if (!query) return true;
    return (
      product.name.toLowerCase().includes(query) ||
      product.subtitle.toLowerCase().includes(query) ||
      product.specs.some(spec => spec.value.toLowerCase().includes(query))
    );
  });
});

// Search covers the full catalogue, but only one page of thumbnails and
// controls is mounted. A selected product keeps its page when a filter clears.
const pageSize = 40;
const pageCount = computed(() => Math.ceil(filtered.value.length / pageSize));
const page = computed(() => {
  const index = selectedId.value ? filtered.value.findIndex(item => item.id === selectedId.value) : 0;
  return Math.floor(Math.max(index, 0) / pageSize);
});
const rows = computed(() => filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize));

async function copyProductSpecs(product: CatalogProduct) {
  const lines = [product.name];
  for (const spec of product.specs) {
    const label = spec.label || t('catalog.products.fields.' + spec.field);
    lines.push(`${label}: ${spec.value}`);
  }
  if (!product.specs.length && product.description) {
    lines.push(product.description);
  }
  const ok = await copyText(lines.join('\n'));
  if (ok) toast.success(t('catalog.products.copySpecsSuccess'));
  else toast.error(t('catalog.products.copySpecsFailed'));
}
</script>

<template>
  <div v-if="products.length" class="flex min-h-0 flex-1 flex-col">
    <!-- Clean 44px Filter Strip -->
    <div class="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas px-5 py-1.5">
      <div class="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
          :class="activeCategory === 'all' && !activeCert && !approvedOnly
            ? 'border-ink-primary bg-ink-primary text-ink-inverse'
            : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-default hover:text-ink-primary'"
          @click="activeCategory = 'all'; activeCert = ''; approvedOnly = false"
        >
          {{ t('catalog.products.filterAll') }}
        </button>

        <template v-if="categories.length">
          <button
            v-for="cat in categories"
            :key="cat"
            type="button"
            class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
            :class="activeCategory === cat
              ? 'border-brand-border bg-brand-tint text-brand-ink'
              : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-default hover:text-ink-primary'"
            @click="activeCategory = activeCategory === cat ? 'all' : cat"
          >
            {{ cat }}
          </button>
        </template>
        <template v-else>
          <button
            type="button"
            class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
            :class="activeCategory === '__with_source'
              ? 'border-brand-border bg-brand-tint text-brand-ink'
              : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-default hover:text-ink-primary'"
            @click="activeCategory = activeCategory === '__with_source' ? 'all' : '__with_source'"
          >
            {{ t('catalog.products.filterWithSource') }}
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
            :class="activeCategory === '__with_specs'
              ? 'border-brand-border bg-brand-tint text-brand-ink'
              : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-default hover:text-ink-primary'"
            @click="activeCategory = activeCategory === '__with_specs' ? 'all' : '__with_specs'"
          >
            {{ t('catalog.products.filterWithSpecs') }}
          </button>
        </template>

        <template v-if="certOptions.length">
          <span aria-hidden="true" class="mx-1 h-3.5 w-px bg-border-subtle" />
          <span class="text-[11px] font-medium text-ink-muted">{{ t('catalog.products.fields.certifications') }}</span>
          <button
            v-for="cert in certOptions"
            :key="cert"
            type="button"
            class="cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors"
            :class="activeCert === cert
              ? 'border-brand-border bg-brand-tint text-brand-ink'
              : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-default hover:text-ink-primary'"
            @click="activeCert = activeCert === cert ? '' : cert"
          >
            {{ cert }}
          </button>
        </template>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button
          v-if="approvedReadyCount > 0"
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors"
          :class="approvedOnly
            ? 'border-brand-border bg-[var(--gs-irid-lav)] text-[var(--gs-irid-ink)]'
            : 'border-border-subtle bg-surface text-ink-secondary hover:border-brand-border hover:text-brand-ink'"
          :aria-pressed="approvedOnly"
          @click="approvedOnly = !approvedOnly"
        >
          <GainIcon name="aiSpark" :size="13" />
          {{ t('catalog.products.filterApproved') }}
          <span class="gs-tabular font-mono text-[11px] opacity-80">{{ approvedReadyCount }}</span>
        </button>

        <UiButton
          v-if="canEdit"
          variant="outline"
          size="xs"
          data-gs="catalog-edit-products-btn"
          @click="emit('edit')"
        >
          <Pencil class="size-3.5" aria-hidden="true" />
          {{ t('catalog.profile.editProductsBtn') }}
        </UiButton>
      </div>
    </div>

    <CatalogSplitView
      v-model="selectedId"
      :rows="rows"
      :label="t('catalog.tabs.products')"
      row-hook="catalog-product-row"
    >
      <template #before>
        <div class="flex flex-wrap items-end justify-between gap-3 border-b border-border-subtle px-5 py-4">
          <div class="min-w-0">
            <h2 class="font-display text-lg font-semibold tracking-[-0.02em] text-ink-primary">
              {{ t('catalog.tabs.products') }}
            </h2>
            <p class="gs-tabular mt-0.5 text-xs text-ink-muted">
              {{ t('catalog.products.countSummary', { count: products.length, ready: approvedReadyCount }) }}
            </p>
          </div>
          <div v-if="!hideInlineSearch && (products.length > 6 || search)" class="w-full sm:w-56">
            <UiInput
              v-model="search"
              type="search"
              class="h-8.5 text-xs"
              :aria-label="t('catalog.products.search')"
              :placeholder="t('catalog.products.search')"
            />
          </div>
          <UiButton v-if="hasApproved" variant="ghost" size="xs" @click="emit('approved')">
            <GainIcon name="shield" :size="14" />
            {{ t('catalog.products.allApproved') }}
          </UiButton>
        </div>
      </template>

      <template #listHeader>
        <div
          v-if="filtered.length"
          class="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,0.9fr)_minmax(0,0.8fr)_1rem] items-center gap-3 border-b border-border-subtle bg-surface-subtle/45 px-5 py-2 text-[11px] font-medium text-ink-muted sm:grid"
        >
          <span>{{ t('catalog.products.colProduct') }}</span>
          <span>{{ t('catalog.products.colSpecs') }}</span>
          <span>{{ t('catalog.products.colSource') }}</span>
          <span />
        </div>
        <p v-if="!filtered.length" role="status" class="px-5 py-10 text-center text-sm text-ink-secondary">
          {{ t('catalog.products.noResults') }}
        </p>
      </template>

      <template #row="{ row }">
        <div class="grid min-w-0 flex-1 grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,0.9fr)_minmax(0,0.8fr)] sm:gap-3">
          <div class="flex min-w-0 items-center gap-3">
            <ProductVisual :src="row.image" :name="row.name" :category="productType(row)" :product-id="row.id" thumbnail />
            <span class="min-w-0 flex-1">
              <span class="line-clamp-2 text-[13.5px] font-semibold text-ink-primary group-hover:text-brand-primary [overflow-wrap:anywhere]">
                {{ row.name }}
              </span>
              <span v-if="row.subtitle" class="mt-0.5 block truncate text-xs text-ink-muted">
                {{ row.subtitle }}
              </span>
            </span>
          </div>

          <div class="hidden min-w-0 flex-wrap items-center gap-1.5 sm:flex">
            <span
              v-for="cert in productCerts(row).slice(0, 2)"
              :key="cert"
              class="rounded-xs border border-border-subtle bg-surface-subtle px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary"
            >
              {{ cert }}
            </span>
            <span
              v-for="val in productQuickSpecs(row).slice(0, 1)"
              :key="val"
              class="gs-tabular truncate text-xs text-ink-secondary"
            >
              {{ val }}
            </span>
            <span v-if="!productCerts(row).length && !productQuickSpecs(row).length" class="text-xs text-ink-muted">—</span>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <span
              v-if="row.materials.length > 0"
              class="inline-flex items-center gap-1 rounded-full bg-[var(--gs-irid-lav)]/55 px-2 py-0.5 text-[11px] font-medium text-[var(--gs-irid-ink)]"
            >
              <GainIcon name="aiSpark" :size="11" />
              {{ t('catalog.products.aiQuoteBadge', { count: row.materials.length }) }}
            </span>
            <span v-else class="text-xs text-ink-muted">
              {{ row.primarySource ? t('catalog.products.openManual') : t('catalog.products.noSourceShort') }}
            </span>
          </div>
        </div>
      </template>

      <template #after>
        <div
          v-if="pageCount > 1"
          class="flex items-center justify-between gap-2 border-t border-border-subtle bg-surface px-5 py-2.5"
        >
          <span role="status" class="gs-tabular text-xs text-ink-muted">
            {{ t('catalog.previewDrawer.pageCounter', { current: page + 1, total: pageCount }) }}
          </span>
          <div class="flex items-center gap-1">
            <UiButton
              variant="ghost"
              size="xs"
              :disabled="page === 0"
              :aria-label="t('catalog.previewDrawer.prevPage')"
              data-gs="catalog-products-prev"
              @click="selectedId = filtered[(page - 1) * pageSize]?.id"
            >
              <GainIcon name="chevronLeft" :size="14" />
            </UiButton>
            <UiButton
              variant="ghost"
              size="xs"
              :disabled="page + 1 >= pageCount"
              :aria-label="t('catalog.previewDrawer.nextPage')"
              data-gs="catalog-products-next"
              @click="selectedId = filtered[(page + 1) * pageSize]?.id"
            >
              <GainIcon name="chevronRight" :size="14" />
            </UiButton>
          </div>
        </div>
      </template>

      <template #detail="{ row }">
        <div class="flex min-h-6 flex-wrap items-center justify-between gap-2">
          <span class="truncate text-xs font-medium text-ink-muted">
            {{ row.subtitle || t('catalog.products.sheet') }}
          </span>
          <a
            v-if="row.href && !row.primarySource"
            :href="row.href"
            rel="noopener noreferrer"
            target="_blank"
            class="inline-flex items-center gap-1 text-xs font-medium text-brand-primary hover:underline"
          >
            {{ t('catalog.products.sourceSite') }}
            <GainIcon name="externalLink" :size="13" />
          </a>
        </div>

        <h2 class="mt-1.5 font-display text-[22px] leading-snug font-semibold tracking-[-0.025em] text-ink-primary">
          {{ row.name }}
        </h2>

        <ProductVisual :src="row.image" :name="row.name" :subtitle="row.subtitle" :category="productType(row)" :product-id="row.id" />

        <p v-if="row.description" class="mb-2 text-sm leading-relaxed whitespace-pre-line text-ink-secondary">
          {{ row.description }}
        </p>

        <!-- Export Specifications Table -->
        <section v-if="row.specs.length" class="space-y-1.5 border-t border-border-subtle py-2">
          <h3 class="text-xs font-semibold text-ink-primary">{{ t('catalog.products.specsTitle') }}</h3>
          <dl
            class="grid grid-cols-1 overflow-hidden rounded-lg border border-border-subtle bg-surface text-xs sm:grid-cols-2"
            data-gs="catalog-product-specs"
          >
            <div
              v-for="(spec, index) in row.specs"
              :key="index"
              class="flex min-w-0 items-baseline justify-between gap-3 border-b border-border-subtle px-3.5 py-1.5 odd:sm:border-r"
              :class="{ 'sm:col-span-2 sm:border-r-0': spec.value.length > 36 }"
            >
              <dt class="max-w-[46%] text-ink-muted">{{ spec.label || t('catalog.products.fields.' + spec.field) }}</dt>
              <dd class="gs-tabular min-w-0 text-right font-semibold whitespace-pre-line text-ink-primary">
                {{ spec.value }}
              </dd>
            </div>
          </dl>
        </section>

        <!-- Related Documents -->
        <section v-if="productManuals(row).length" class="space-y-1.5 border-t border-border-subtle py-2">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-xs font-semibold text-ink-primary">{{ t('catalog.products.relatedDocsTitle') }}</h3>
            <span class="gs-tabular text-[11px] text-ink-muted">{{ productManuals(row).length }}</span>
          </div>
          <div class="space-y-1.5">
            <button
              v-for="doc in productManuals(row)"
              :key="`${doc.documentId}-${doc.page ?? 0}`"
              type="button"
              data-gs="catalog-product-manual"
              class="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-border-subtle bg-surface px-3 py-1.5 text-left transition-colors hover:border-border-default hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
              @click="emit('preview', doc.documentId, doc.page)"
            >
              <FileTypeIcon :name="documentIcon(doc.filename || 'manual.pdf')" class="shrink-0" />
              <span class="min-w-0 flex-1">
                <span class="block truncate text-xs font-semibold text-ink-primary">
                  {{ doc.filename || t('catalog.products.openManual') }}
                </span>
                <span v-if="doc.page" class="mt-0.5 block text-[11px] text-ink-muted">
                  {{ t('catalog.products.page', { page: doc.page }) }}
                </span>
              </span>
              <GainIcon name="eye" :size="15" class="shrink-0 text-ink-muted" />
            </button>
          </div>
        </section>

        <!-- Approved AI Selling Points Callout -->
        <section
          v-if="row.materials.length"
          class="rounded-xl border border-brand-border/70 bg-brand-tint/35 p-3"
          data-gs="catalog-product-approved"
        >
          <div class="flex items-start gap-3">
            <IridescentBadge variant="lavender" icon="aiSpark" :size="32" />
            <div class="min-w-0 flex-1 space-y-1.5">
              <h3 class="text-xs font-semibold text-brand-ink">
                {{ t('catalog.products.aiSellingPointsTitle') }}
              </h3>
              <ul class="space-y-2">
                <li
                  v-for="material in row.materials"
                  :key="material.id"
                  class="space-y-1 text-xs leading-relaxed text-ink-primary"
                >
                  <p class="whitespace-pre-line">{{ material.statement }}</p>
                  <button
                    v-if="material.source"
                    type="button"
                    class="gs-evidence-tag cursor-pointer hover:underline"
                    @click="emit('preview', material.source.documentId, material.source.page)"
                  >
                    {{ material.source.page
                      ? t('catalog.products.page', { page: material.source.page })
                      : (material.source.filename || t('catalog.products.openManual')) }}
                  </button>
                </li>
              </ul>
            </div>
          </div>
        </section>

        <div v-if="row.evidence || (row.href && row.primarySource)" class="mt-4 space-y-2 border-t border-border-subtle pt-4">
          <p v-if="row.evidence" class="text-xs leading-relaxed whitespace-pre-line text-ink-secondary">{{ row.evidence }}</p>
          <a
            v-if="row.href && row.primarySource"
            :href="row.href"
            rel="noopener noreferrer"
            target="_blank"
            class="inline-flex items-center gap-1 text-xs font-medium text-brand-primary hover:underline"
          >
            {{ t('catalog.products.sourceSite') }}
            <GainIcon name="externalLink" :size="13" />
          </a>
        </div>
      </template>

      <template #detailFooter="{ row }">
        <div class="flex flex-wrap items-center justify-end gap-2">
          <UiButton variant="outline" size="xs" @click="copyProductSpecs(row)">
            <Copy class="size-3.5" aria-hidden="true" />
            {{ t('catalog.products.copySpecsBtn') }}
          </UiButton>
          <UiButton
            v-if="row.primarySource"
            variant="outline"
            size="xs"
            data-gs="catalog-product-source"
            @click="emit('preview', row.primarySource.documentId, row.primarySource.page)"
          >
            {{ row.primarySource.hasPageImage ? t('catalog.products.checkPage') : t('catalog.products.openManual') }}
            <GainIcon name="chevronRight" :size="13" />
          </UiButton>
          <UiButton v-else variant="ghost" size="xs" @click="emit('library')">
            {{ t('catalog.products.findManual') }}
            <GainIcon name="chevronRight" :size="13" />
          </UiButton>
        </div>
      </template>
    </CatalogSplitView>
  </div>

  <!-- Zero-product empty state with VisualPrismArt compass -->
  <div
    v-else
    class="mx-auto flex max-w-lg flex-col items-center justify-center gap-3.5 px-6 py-16 text-center"
    data-gs="catalog-products-empty"
  >
    <VisualPrismArt variant="compass" class="h-36 w-36" />
    <h2 class="font-display text-lg font-semibold text-ink-primary">
      {{ t('catalog.profile.offeringsEmptyTitle') }}
    </h2>
    <p class="max-w-md text-sm leading-relaxed text-ink-secondary">
      {{ t('catalog.profile.offeringsEmptyDesc') }}
    </p>
    <div class="mt-1 flex flex-wrap justify-center gap-2">
      <UiButton v-if="canUpload" variant="primary" size="sm" @click="emit('upload')">
        <FileUp class="size-4" aria-hidden="true" />
        {{ t('catalog.upload.pickFileBtn') }}
      </UiButton>
      <UiButton
        v-if="canEdit"
        variant="outline"
        size="sm"
        data-gs="catalog-edit-products-btn"
        @click="emit('edit')"
      >
        {{ t('catalog.profile.editProductsBtn') }}
      </UiButton>
      <UiButton v-if="hasApproved" variant="ghost" size="sm" @click="emit('approved')">
        {{ t('catalog.products.allApproved') }}
      </UiButton>
      <UiButton variant="ghost" size="sm" @click="emit('library')">
        {{ t('catalog.tabs.documents') }}
        <GainIcon name="chevronRight" :size="14" />
      </UiButton>
    </div>
  </div>
</template>
