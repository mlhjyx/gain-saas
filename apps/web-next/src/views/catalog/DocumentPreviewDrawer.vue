<script setup lang="ts">
import { safeExternalHref } from '@/utils/url';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Download,
  FileWarning,
  RefreshCw,
  Trash2,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  catalogApi,
  formatBytes,
  type CatalogDocument,
} from '@/api/domains/catalog';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { toast, UiBadge, UiButton, UiDrawer } from '@/components/ui';
import { GainIcon, IridescentBadge } from '@/components/visual';

const open = defineModel<boolean>('open', { default: false });

const props = withDefaults(
  defineProps<{
    documentId: string | null;
    initialDocument?: CatalogDocument | null;
    initialPage?: number;
    isAdmin?: boolean;
  }>(),
  {
    initialDocument: null,
    initialPage: 1,
    isAdmin: false,
  },
);

const emit = defineEmits<{
  (e: 'request-delete', doc: CatalogDocument): void;
  (e: 'retried', doc: CatalogDocument): void;
}>();

const { t } = useI18n();
const queryClient = useQueryClient();

const zoom = ref(100);
const currentPage = ref(1);
const imageState = ref<'loading' | 'loaded' | 'error'>('loading');

const detailQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.sellerDocumentDetail(props.documentId ?? '__none__')),
  queryFn: ({ signal }) => {
    if (!props.documentId) {
      throw new Error('DOCUMENT_ID_REQUIRED');
    }
    return catalogApi.getSellerDocument(props.documentId, signal);
  },
  enabled: computed(() => open.value && Boolean(props.documentId)),
  staleTime: 15_000,
});

interface ExtendedDocMeta {
  totalPages?: number | null;
  completedPages?: number | null;
  parsedPages?: number | null;
  aiClaimsCount?: number | null;
  aiProductsCount?: number | null;
  visionUsed?: boolean;
  storedPageImages?: number[];
  pagePreviews?: Array<{ page: number; summary?: string; text?: string; title?: string }>;
  manualSpotCheckPages?: Array<number | { page: number; reason?: string; note?: string }>;
  retiredDraftNotice?: string | null;
}

const activeDoc = computed<CatalogDocument | null>(
  () => detailQuery.data.value ?? props.initialDocument ?? null,
);

const docRecord = computed<Record<string, unknown>>(() =>
  activeDoc.value ? (activeDoc.value as unknown as Record<string, unknown>) : {},
);

const parsedMeta = computed<ExtendedDocMeta>(() => {
  const raw = activeDoc.value?.parsedMeta;
  return raw && typeof raw === 'object' ? (raw as ExtendedDocMeta) : {};
});

const storedPageImages = computed<number[]>(() => {
  const topLevel = docRecord.value.storedPageImages;
  const source = Array.isArray(topLevel) ? topLevel : parsedMeta.value.storedPageImages;
  if (!Array.isArray(source)) return [];
  return [...new Set(source.filter((n): n is number => typeof n === 'number' && n >= 1))].sort(
    (a, b) => a - b,
  );
});

const pagePreviews = computed<Array<{ page: number; summary?: string; text?: string; title?: string }>>(() => {
  const topLevel = docRecord.value.pagePreviews;
  const source = Array.isArray(topLevel) ? topLevel : parsedMeta.value.pagePreviews;
  if (!Array.isArray(source)) return [];
  return source.filter(
    (item): item is { page: number; summary?: string; text?: string; title?: string } =>
      Boolean(item && typeof item === 'object' && typeof (item as { page?: unknown }).page === 'number'),
  );
});

const spotCheckPageSet = computed<Set<number>>(() => {
  const topLevel = docRecord.value.manualSpotCheckPages;
  const source = Array.isArray(topLevel) ? topLevel : parsedMeta.value.manualSpotCheckPages;
  const set = new Set<number>();
  if (!Array.isArray(source)) return set;
  for (const entry of source) {
    if (typeof entry === 'number' && entry >= 1) set.add(entry);
    else if (entry && typeof entry === 'object' && typeof entry.page === 'number') set.add(entry.page);
  }
  return set;
});

const totalPages = computed<number>(() => {
  const topTotal = typeof docRecord.value.totalPages === 'number' ? docRecord.value.totalPages : 0;
  const metaTotal = typeof parsedMeta.value.totalPages === 'number' ? parsedMeta.value.totalPages : 0;
  const maxStored = storedPageImages.value.length > 0 ? storedPageImages.value[storedPageImages.value.length - 1] ?? 0 : 0;
  const maxPreview = pagePreviews.value.reduce((acc, item) => Math.max(acc, item.page), 0);
  return Math.max(topTotal, metaTotal, maxStored, maxPreview, 0);
});

const completedPages = computed<number>(() => {
  const topCompleted = typeof docRecord.value.completedPages === 'number' ? docRecord.value.completedPages : null;
  if (topCompleted !== null) return topCompleted;
  if (typeof parsedMeta.value.completedPages === 'number') return parsedMeta.value.completedPages;
  if (typeof parsedMeta.value.parsedPages === 'number') return parsedMeta.value.parsedPages;
  return storedPageImages.value.length;
});

const effectivePageCount = computed(() => Math.max(1, totalPages.value));

const pageImageUrl = computed<string | null>(() => {
  if (!props.documentId) return null;
  const knownPages = docRecord.value.storedPageImages ?? parsedMeta.value.storedPageImages;
  if (Array.isArray(knownPages) && !storedPageImages.value.includes(currentPage.value)) return null;
  return catalogApi.getSellerDocumentPageImageUrl(props.documentId, currentPage.value);
});

const currentPageExcerpt = computed<string | null>(() => {
  const match = pagePreviews.value.find((item) => item.page === currentPage.value);
  if (!match) return null;
  return match.summary || match.text || match.title || null;
});

const quickPageNumbers = computed<number[]>(() => {
  const total = effectivePageCount.value;
  if (total <= 10) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const start = Math.max(1, Math.min(currentPage.value - 3, total - 7));
  const end = Math.min(total, start + 7);
  const result: number[] = [];
  for (let p = start; p <= end; p += 1) result.push(p);
  return result;
});

const aiClaimsCount = computed(() => parsedMeta.value.aiClaimsCount);
const aiProductsCount = computed(() => parsedMeta.value.aiProductsCount);
const chunkCount = computed(() => activeDoc.value?.chunkCount);
const hasExtractionSummary = computed(() => aiClaimsCount.value != null || aiProductsCount.value != null);
const retiredNotice = computed<string | null>(
  () => activeDoc.value?.retiredDraftNotice || parsedMeta.value.retiredDraftNotice || null,
);

const statusMeta = computed<{ label: string; tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral' }>(() => {
  const status = (activeDoc.value?.status ?? '').toLowerCase();
  if (status === 'ready' || status === 'parsed' || status === 'completed') {
    return { label: t('catalog.documents.statusReady'), tone: 'success' };
  }
  if (status.includes('fail') || status === 'rejected') {
    return { label: t('catalog.documents.statusFailed'), tone: 'danger' };
  }
  if (status === 'processing' || status === 'parsing' || status === 'analyzing') {
    return { label: t('catalog.documents.statusProcessing'), tone: 'warning' };
  }
  if (status === 'partial') {
    return { label: t('catalog.documents.statusPartial'), tone: 'warning' };
  }
  return { label: t('catalog.documents.statusPending'), tone: 'neutral' };
});

watch(
  [() => open.value, () => props.documentId, () => props.initialPage],
  ([isOpen, docId, initPage]) => {
    if (isOpen && docId) {
      zoom.value = 100;
      currentPage.value = Math.max(1, initPage ?? 1);
      imageState.value = 'loading';
    }
  },
  { immediate: true },
);

watch(currentPage, () => {
  imageState.value = 'loading';
});

function goToPage(page: number) {
  const clamped = Math.max(1, Math.min(effectivePageCount.value, page));
  if (clamped !== currentPage.value) {
    currentPage.value = clamped;
  }
}

const downloadMutation = useMutation({
  mutationFn: (docId: string) => catalogApi.getSellerDocumentDownloadUrl(docId),
  onSuccess: (res) => {
    const url = safeExternalHref(res?.url);
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.previewDrawer.downloadFailedToast'));
  },
});

const retryMutation = useMutation({
  mutationFn: (docId: string) => catalogApi.retrySellerDocument(docId),
  onSuccess: (updated) => {
    toast.success(
      t('catalog.documents.retrySuccessToast', { filename: updated.filename || activeDoc.value?.filename || '' }),
    );
    emit('retried', updated);
    if (props.documentId) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.sellerDocumentDetail(props.documentId) });
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.documents.retryFailedToast'));
  },
});

function formatDocSize(sizeBytes?: number | string): string {
  const numeric = Number(sizeBytes);
  return sizeBytes != null && Number.isFinite(numeric) && numeric >= 0 ? formatBytes(numeric) : '—';
}
</script>

<template>
  <UiDrawer
    v-model:open="open"
    :title="activeDoc?.filename || t('catalog.previewDrawer.titleFallback')"
    :description="activeDoc?.mime || ''"
    size="lg"
  >
    <div v-if="detailQuery.isPending.value && !activeDoc" class="space-y-4 py-6" data-gs="doc-drawer-loading">
      <div class="h-16 animate-pulse rounded-xl bg-surface-subtle" />
      <div class="h-80 animate-pulse rounded-xl bg-surface-subtle" />
      <p class="text-center text-xs text-ink-muted">{{ t('catalog.previewDrawer.loadingDoc') }}</p>
    </div>

    <div
      v-else-if="detailQuery.isError.value && !activeDoc"
      class="gs-panel-cinnabar flex items-start gap-3 p-4 text-xs"
      data-gs="doc-drawer-error"
    >
      <AlertCircle class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" aria-hidden="true" />
      <div class="space-y-2">
        <p class="font-medium text-cinnabar-ink">{{ t('catalog.previewDrawer.loadFailed') }}</p>
        <UiButton variant="outline" size="xs" @click="detailQuery.refetch()">
          {{ t('catalog.refresh') }}
        </UiButton>
      </div>
    </div>

    <div v-else-if="activeDoc" class="space-y-5 [overflow-wrap:anywhere]" data-gs="doc-drawer-body">
      <!-- 核心状态与元信息卡 -->
      <dl class="grid grid-cols-2 gap-3 rounded-xl border border-border-subtle bg-surface-subtle/40 p-3.5 sm:grid-cols-4">
        <div>
          <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.previewDrawer.metaStatus') }}</dt>
          <dd class="mt-1.5">
            <UiBadge :tone="statusMeta.tone" dot>{{ statusMeta.label }}</UiBadge>
          </dd>
        </div>

        <div>
          <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.previewDrawer.metaPages') }}</dt>
          <dd class="gs-tabular mt-1.5 text-sm font-semibold text-ink-primary">
            <template v-if="totalPages > 0">
              {{ t('catalog.previewDrawer.pagesFormat', { completed: completedPages, total: totalPages }) }}
            </template>
            <template v-else>{{ t('catalog.previewDrawer.noPageCount') }}</template>
          </dd>
        </div>

        <div>
          <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.previewDrawer.metaSize') }}</dt>
          <dd class="gs-tabular mt-1.5 font-mono text-sm font-semibold text-ink-primary">
            {{ formatDocSize(activeDoc.sizeBytes) }}
          </dd>
        </div>

        <div>
          <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.previewDrawer.metaChunks') }}</dt>
          <dd class="gs-tabular mt-1.5 font-mono text-sm font-semibold text-ink-primary">
            {{ chunkCount ?? '—' }}
          </dd>
        </div>
      </dl>

      <!-- 已提取实证摘要 -->
      <section v-if="hasExtractionSummary || retiredNotice || parsedMeta.visionUsed" class="rounded-xl border border-brand-border/70 bg-brand-tint/30 p-3.5 space-y-2.5">
        <div v-if="hasExtractionSummary || parsedMeta.visionUsed" class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2.5">
            <IridescentBadge variant="lavender" icon="aiSpark" :size="32" />
            <h3 class="text-xs font-semibold text-ink-primary">
              {{ t('catalog.previewDrawer.evidenceSummaryTitle') }}
            </h3>
          </div>
          <span v-if="parsedMeta.visionUsed" class="gs-evidence-tag">
            <GainIcon name="aiSpark" :size="12" />
            {{ t('catalog.previewDrawer.visionTag') }}
          </span>
        </div>

        <p v-if="hasExtractionSummary" class="text-xs leading-relaxed text-ink-secondary">
          {{
            t('catalog.previewDrawer.evidenceSummaryText', {
              chunks: chunkCount ?? '—',
              products: aiProductsCount ?? '—',
              claims: aiClaimsCount ?? '—',
            })
          }}
        </p>

        <div
          v-if="retiredNotice"
          class="gs-panel-brass px-3 py-2 text-xs leading-relaxed"
        >
          <span class="font-semibold">{{ t('catalog.previewDrawer.retiredNoticeTitle') }}：</span>
          {{ retiredNotice }}
        </div>
      </section>

      <!-- 逐页画册渲染图预览 -->
      <section class="space-y-3" data-gs="doc-drawer-page-viewer">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <h3 class="text-xs font-semibold text-ink-primary">
              {{ t('catalog.previewDrawer.pageViewerTitle') }}
            </h3>
            <span class="gs-evidence-tag">
              {{ totalPages >= currentPage ? t('catalog.previewDrawer.pageCounter', { current: currentPage, total: totalPages })
                : t('catalog.products.page', { page: currentPage }) }}
            </span>
            <UiBadge v-if="spotCheckPageSet.has(currentPage)" tone="warning" dot>
              {{ t('catalog.previewDrawer.spotCheckBadge') }}
            </UiBadge>
          </div>

          <div class="flex items-center gap-1.5">
            <UiButton
              variant="outline"
              size="xs"
              :disabled="currentPage <= 1"
              data-gs="doc-drawer-prev-page"
              @click="goToPage(currentPage - 1)"
            >
              <ChevronLeft class="size-3.5" aria-hidden="true" />
              {{ t('catalog.previewDrawer.prevPage') }}
            </UiButton>
            <UiButton
              variant="outline"
              size="xs"
              :disabled="currentPage >= effectivePageCount"
              data-gs="doc-drawer-next-page"
              @click="goToPage(currentPage + 1)"
            >
              {{ t('catalog.previewDrawer.nextPage') }}
              <ChevronRight class="size-3.5" aria-hidden="true" />
            </UiButton>
          </div>
        </div>

        <div v-if="imageState === 'loaded'" class="flex items-center justify-end gap-1">
          <UiButton size="xs" variant="outline" :disabled="zoom <= 75"
            :aria-label="t('catalog.previewDrawer.zoomOut')" @click="zoom -= 25">−</UiButton>
          <UiButton size="xs" variant="ghost" class="gs-tabular" :aria-label="t('catalog.previewDrawer.resetZoom')"
            @click="zoom = 100">{{ zoom }}%</UiButton>
          <UiButton size="xs" variant="outline" :disabled="zoom >= 200"
            :aria-label="t('catalog.previewDrawer.zoomIn')" @click="zoom += 25">+</UiButton>
        </div>

        <!-- 快速页码导航条 -->
        <div
          v-if="effectivePageCount > 1"
          class="flex flex-wrap items-end gap-1.5"
          :aria-label="t('catalog.previewDrawer.pageJumpLabel')"
        >
          <button
            v-for="pageNum in quickPageNumbers"
            :key="pageNum"
            type="button"
            :class="[
              'gs-tabular inline-flex min-h-8 min-w-8 cursor-pointer flex-col items-center justify-center gap-1 rounded-xs border p-1 font-mono text-xs transition-colors',
              pageNum === currentPage
                ? 'border-brand-vivid bg-brand-tint font-semibold text-brand-ink'
                : spotCheckPageSet.has(pageNum)
                  ? 'border-brass-border bg-brass-bg/60 text-brass-ink hover:bg-brass-bg'
                  : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-strong hover:text-ink-primary',
            ]"
            :aria-current="pageNum === currentPage ? 'page' : undefined"
            @click="goToPage(pageNum)"
          >
            <img v-if="documentId && storedPageImages.includes(pageNum) && Math.abs(pageNum - currentPage) <= 2"
              :src="catalogApi.getSellerDocumentPageImageUrl(documentId, pageNum)"
              loading="lazy" decoding="async" alt="" class="h-14 w-10 object-contain" @error="($event.target as HTMLImageElement).hidden = true" />
            {{ pageNum }}
          </button>
        </div>

        <!-- 渲染图主容器 -->
        <div
          class="relative max-h-[65vh] min-h-[340px] overflow-auto rounded-md border border-border-subtle bg-shell p-3"
        >
          <div
            v-if="pageImageUrl && imageState === 'loading'"
            class="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-shell/85"
          >
            <span
              class="size-6 animate-spin rounded-full border-2 border-brand-vivid border-t-transparent"
              aria-hidden="true"
            />
            <p class="text-xs text-ink-muted">
              {{ t('catalog.previewDrawer.loadingPageImage', { page: currentPage }) }}
            </p>
          </div>

          <img
            v-if="pageImageUrl && imageState !== 'error'"
            :key="pageImageUrl"
            :src="pageImageUrl"
            decoding="async"
            :alt="t('catalog.previewDrawer.pagePreviewAlt', { filename: activeDoc.filename, page: currentPage })"
            class="mx-auto h-auto max-w-none bg-surface shadow-warm-sm"
            :style="{ width: `${zoom}%` }"
            data-gs="doc-drawer-page-image"
            @load="imageState = 'loaded'"
            @error="imageState = 'error'"
          />

          <div
            v-if="!pageImageUrl || imageState === 'error'"
            class="mx-auto flex max-w-sm flex-col items-center justify-center gap-2.5 py-10 text-center"
            data-gs="doc-drawer-page-fallback"
          >
            <div
              class="flex size-11 items-center justify-center rounded-full border border-border-default bg-surface text-ink-muted"
            >
              <FileWarning class="size-5" aria-hidden="true" />
            </div>
            <p class="text-sm font-semibold text-ink-primary">
              {{ t('catalog.previewDrawer.pageImageUnavailableTitle', { page: currentPage }) }}
            </p>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('catalog.previewDrawer.pageImageUnavailableDesc') }}
            </p>
          </div>
        </div>

        <!-- 本页提取摘要（若有） -->
        <div
          v-if="currentPageExcerpt"
          class="rounded-xl border border-border-subtle bg-shell/70 p-3.5 space-y-1"
        >
          <p class="text-[11px] font-semibold text-ink-muted">
            {{ t('catalog.previewDrawer.pageExcerptTitle') }}
          </p>
          <p class="text-xs leading-relaxed text-ink-primary">
            {{ currentPageExcerpt }}
          </p>
        </div>
      </section>
    </div>

    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <UiButton
            v-if="props.isAdmin && activeDoc"
            variant="outline"
            size="sm"
            :loading="retryMutation.isPending.value"
            data-gs="doc-drawer-retry-btn"
            @click="retryMutation.mutate(activeDoc.id)"
          >
            <RefreshCw class="size-3.5" aria-hidden="true" />
            {{ t('catalog.documents.retryBtn') }}
          </UiButton>
          <UiButton
            v-if="props.isAdmin && activeDoc"
            variant="outline"
            size="sm"
            class="border-cinnabar-border text-cinnabar-ink hover:bg-cinnabar-bg"
            data-gs="doc-drawer-delete-btn"
            @click="emit('request-delete', activeDoc)"
          >
            <Trash2 class="size-3.5" aria-hidden="true" />
            {{ t('catalog.documents.deleteBtn') }}
          </UiButton>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <UiButton
            v-if="props.documentId"
            variant="primary"
            size="sm"
            :loading="downloadMutation.isPending.value"
            data-gs="doc-drawer-download-btn"
            @click="downloadMutation.mutate(props.documentId)"
          >
            <Download class="size-3.5" aria-hidden="true" />
            {{
              downloadMutation.isPending.value
                ? t('catalog.previewDrawer.downloadingBtn')
                : t('catalog.previewDrawer.downloadBtn')
            }}
          </UiButton>
          <UiButton variant="ghost" size="sm" @click="open = false">
            {{ t('catalog.previewDrawer.closeBtn') }}
          </UiButton>
        </div>
      </div>
    </template>
  </UiDrawer>
</template>
