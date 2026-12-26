<script setup lang="ts">
import { createUuidV4 } from '@/utils/id';
import { useQueryClient } from '@tanstack/vue-query';
import {
  AlertTriangle,
  CheckCircle2,
  FileUp,
  FileText,
  Sparkles,
  UploadCloud,
  X,
  XCircle,
} from '@lucide/vue';
import { computed, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  catalogApi,
  formatBytes,
  formatSpeed,
  UploadApiError,
  validateSellerDocumentFile,
  type SellerDocumentProgressItem,
  type UploadProgressSnapshot,
  type UploadQuotaDimension,
} from '@/api/domains/catalog';
import { queryKeys } from '@/api/query-keys';
import { GainosOpticalIcon } from '@/assets/brand';
import { toast, UiBadge, UiButton } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';

const props = withDefaults(
  defineProps<{
    companyId: string;
    quotaCritical?: boolean;
  }>(),
  {
    quotaCritical: false,
  },
);

const emit = defineEmits<{
  (e: 'uploaded', doc: SellerDocumentProgressItem): void;
}>();

const { t } = useI18n();
const queryClient = useQueryClient();
const bgTasksStore = useBgTasksStore();

interface LocalUploadItem {
  taskId: string;
  filename: string;
  totalBytes: number;
  loadedBytes: number;
  percent: number;
  bytesPerSecond: number;
  currentPart?: number;
  totalParts?: number;
  phase: UploadProgressSnapshot['phase'] | 'represigning' | 'failed' | 'aborted';
  largePdfHint: boolean;
  requestId?: string;
  errorMessage: string | null;
  quotaExceeded: boolean;
  quotaDimension?: UploadQuotaDimension;
}

const fileInputRef = ref<HTMLInputElement | null>(null);
const isDragging = ref(false);
const validationError = ref<string | null>(null);
const quotaBanner = ref<{
  requestId?: string;
  dimension?: UploadQuotaDimension;
  title: string;
  detail: string;
} | null>(null);

const localUploads = reactive<LocalUploadItem[]>([]);

const ACCEPT_ATTR = '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.txt,.md';

// 若用户切页后再返回，展示 bgTasksStore 中仍在后台跑的上传任务
const externalBgUploads = computed(() => {
  const localIds = new Set(localUploads.map((item) => item.taskId));
  return bgTasksStore.tasks.filter(
    (task) => task.kind === 'upload' && task.status === 'running' && !localIds.has(task.id),
  );
});

const hasAnyUploadActivity = computed(
  () => localUploads.length > 0 || externalBgUploads.value.length > 0,
);

function formatPhaseLabel(item: {
  phase: LocalUploadItem['phase'];
  percent: number;
  bytesPerSecond: number;
  currentPart?: number;
  totalParts?: number;
}): string {
  switch (item.phase) {
    case 'presigning':
      return t('catalog.upload.phasePresigning');
    case 'initializing':
      return t('catalog.upload.phaseInitializing');
    case 'represigning':
      return t('catalog.upload.phaseRepresigning');
    case 'uploading':
      if (item.totalParts && item.totalParts > 1 && item.currentPart) {
        return t('catalog.upload.phaseUploadingPart', {
          current: item.currentPart,
          total: item.totalParts,
          percent: item.percent,
          speed: formatSpeed(item.bytesPerSecond),
        });
      }
      return t('catalog.upload.phaseUploading', { percent: item.percent });
    case 'completing':
      return t('catalog.upload.phaseCompleting');
    case 'committing':
      return t('catalog.upload.phaseCommitting');
    case 'done':
      return t('catalog.upload.phaseDone');
    case 'aborted':
      return t('catalog.upload.cancelBtn');
    case 'failed':
      return t('catalog.documents.statusFailed');
  }
}

function resolveQuotaDetail(dimension?: UploadQuotaDimension, fallback?: string): string {
  if (fallback && fallback.trim()) return fallback;
  switch (dimension) {
    case 'workspace':
      return t('catalog.upload.quotaDimWorkspace');
    case 'company':
      return t('catalog.upload.quotaDimCompany');
    case 'both':
      return t('catalog.upload.quotaDimBoth');
    case 'bytes':
      return t('catalog.upload.quotaDimBytes');
    default:
      return t('catalog.upload.quotaDimDefault');
  }
}

function triggerFilePick() {
  fileInputRef.value?.click();
}

function handleFileInputChange(event: Event) {
  const input = event.target as HTMLInputElement | null;
  const files = input?.files ? Array.from(input.files) : [];
  if (files.length > 0) {
    handleSelectedFiles(files);
  }
  if (input) input.value = '';
}

function handleDragOver(event: DragEvent) {
  event.preventDefault();
  isDragging.value = true;
}

function handleDragLeave() {
  isDragging.value = false;
}

function handleDrop(event: DragEvent) {
  event.preventDefault();
  isDragging.value = false;
  const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
  if (files.length > 0) {
    handleSelectedFiles(files);
  }
}

function handleSelectedFiles(files: File[]) {
  validationError.value = null;
  quotaBanner.value = null;

  for (const file of files) {
    const check = validateSellerDocumentFile(file);
    if (!check.ok) {
      if (check.code === 'UNSUPPORTED_TYPE') {
        validationError.value = t('catalog.upload.errorUnsupportedType');
      } else if (check.code === 'TEXT_TOO_LARGE') {
        validationError.value = t('catalog.upload.errorTextTooLarge');
      } else {
        validationError.value = t('catalog.upload.errorFileTooLarge');
      }
      toast.error(validationError.value);
      continue;
    }
    void startChunkedUpload(file, check.largePdfHint);
  }
}

async function startChunkedUpload(file: File, largePdfHint: boolean) {
  const companyId = props.companyId;
  const taskId = createUuidV4();
  const controller = new AbortController();

  const item: LocalUploadItem = reactive({
    taskId,
    filename: file.name,
    totalBytes: file.size,
    loadedBytes: 0,
    percent: 0,
    bytesPerSecond: 0,
    phase: 'presigning',
    largePdfHint,
    errorMessage: null,
    quotaExceeded: false,
  });

  localUploads.unshift(item);

  // 登记至全局 600s 后台任务胶囊：切页不取消 AbortController，确保大画册切页不断传
  bgTasksStore.registerTask(
    {
      id: taskId,
      kind: 'upload',
      title: file.name,
      stageLabel: t('catalog.upload.phasePresigning'),
      progress: 0,
      resultRoute: ROUTES.CATALOG,
    },
    controller,
  );

  try {
    const committed = await catalogApi.uploadDocument({
      companyId,
      file,
      signal: controller.signal,
      autoRepresignAttempts: 1,
      onProgress: (snapshot) => {
        item.phase = snapshot.phase;
        item.loadedBytes = snapshot.loadedBytes;
        item.totalBytes = snapshot.totalBytes;
        item.percent = snapshot.percent;
        item.bytesPerSecond = snapshot.bytesPerSecond;
        item.currentPart = snapshot.currentPart;
        item.totalParts = snapshot.totalParts;

        bgTasksStore.updateTask(taskId, {
          progress: snapshot.percent,
          stageLabel: formatPhaseLabel(item),
        });
      },
      onPresignRequired: (ctx) => {
        if (ctx.status !== 401) {
          item.phase = 'represigning';
          bgTasksStore.updateTask(taskId, {
            stageLabel: t('catalog.upload.phaseRepresigning'),
          });
        }
      },
    });

    item.phase = 'done';
    item.percent = 100;
    item.loadedBytes = item.totalBytes;

    bgTasksStore.updateTask(taskId, {
      progress: 100,
      stageLabel: t('catalog.upload.phaseDone'),
      status: 'succeeded',
    });

    toast.success(t('catalog.upload.uploadedToast', { filename: file.name }));
    emit('uploaded', committed);

    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.catalog.sellerDocuments(companyId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.catalog.storageQuota() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(companyId) }),
    ]);
  } catch (err) {
    const uploadErr = err instanceof UploadApiError ? err : null;
    if (uploadErr?.isAborted || controller.signal.aborted) {
      item.phase = 'aborted';
      bgTasksStore.updateTask(taskId, { status: 'aborted' });
      toast.info(t('catalog.upload.cancelledToast', { filename: file.name }));
      return;
    }

    item.phase = 'failed';
    item.requestId = uploadErr?.requestId;

    const isQuotaExceeded =
      uploadErr?.code === 'SELLER_DOCUMENT_QUOTA_EXCEEDED' ||
      (uploadErr?.status === 409 && Boolean(uploadErr.quotaDimension));

    if (isQuotaExceeded && uploadErr) {
      item.quotaExceeded = true;
      item.quotaDimension = uploadErr.quotaDimension;
      const detail = resolveQuotaDetail(
        uploadErr.quotaDimension,
        [uploadErr.why, uploadErr.next].filter(Boolean).join(' '),
      );
      item.errorMessage = detail;
      quotaBanner.value = {
        requestId: uploadErr.requestId,
        dimension: uploadErr.quotaDimension,
        title: uploadErr.title || t('catalog.upload.quotaExceededTitle'),
        detail,
      };
      bgTasksStore.updateTask(taskId, {
        status: 'failed',
        errorMessage: detail,
      });
      toast.error(detail);
      void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.storageQuota() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.sellerDocuments(companyId) });
      return;
    }

    const reason = uploadErr?.requiresPresign
      ? t('catalog.upload.errorSessionExpired')
      : uploadErr?.why || uploadErr?.title || (err instanceof Error ? err.message : t('catalog.documents.statusFailed'));
    item.errorMessage = reason;
    bgTasksStore.updateTask(taskId, {
      status: 'failed',
      errorMessage: reason,
    });
    toast.error(t('catalog.upload.uploadFailedToast', { filename: file.name, reason }));
  }
}

function cancelUpload(taskId: string) {
  bgTasksStore.abortTask(taskId);
}

function dismissLocalItem(taskId: string) {
  const idx = localUploads.findIndex((item) => item.taskId === taskId);
  if (idx >= 0) {
    localUploads.splice(idx, 1);
  }
}
</script>

<template>
  <section
    class="rounded-2xl border border-border-subtle bg-surface p-5 sm:p-6"
    data-gs="catalog-upload-panel"
  >
    <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div class="flex items-start gap-3">
        <div
          class="flex size-10 shrink-0 items-center justify-center rounded-md border border-brand-border bg-brand-tint"
        >
          <GainosOpticalIcon name="catalog" :size="20" />
        </div>
        <div class="space-y-1">
          <h2 class="font-display text-base font-semibold tracking-[-0.02em] text-ink-primary">
            {{ t('catalog.upload.title') }}
          </h2>
          <p class="max-w-2xl text-xs leading-relaxed text-ink-secondary">
            {{ t('catalog.upload.subtitle') }}
          </p>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-2">
        <UiButton
          variant="primary"
          size="sm"
          data-gs="catalog-upload-pick-btn"
          @click="triggerFilePick"
        >
          <FileUp class="size-3.5" aria-hidden="true" />
          {{ t('catalog.upload.pickFileBtn') }}
        </UiButton>
      </div>
    </div>

    <!-- 隐藏文件选择器 -->
    <input
      ref="fileInputRef"
      type="file"
      multiple
      :accept="ACCEPT_ATTR"
      class="sr-only"
      data-gs="catalog-upload-input"
      @change="handleFileInputChange"
    />

    <!-- 409 配额超限精准承接条 -->
    <div
      v-if="quotaBanner"
      role="alert"
      class="gs-panel-cinnabar mt-4 flex items-start justify-between gap-3 px-4 py-3 text-xs"
      data-gs="catalog-upload-quota-409"
    >
      <div class="flex items-start gap-2.5">
        <AlertTriangle class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" aria-hidden="true" />
        <div class="space-y-1">
          <p class="font-semibold text-cinnabar-ink">
            {{ quotaBanner.title }}
            <span
              v-if="quotaBanner.dimension"
              class="ml-1.5 inline-flex rounded-xs border border-cinnabar-border bg-surface/70 px-1.5 py-0.5 font-mono text-[11px]"
            >
              {{ quotaBanner.dimension }}
            </span>
          </p>
          <p class="leading-relaxed text-cinnabar-ink">
            {{ quotaBanner.detail }}
            <code v-if="quotaBanner.requestId" class="block select-all break-all">{{ t('common.uploadRequestId') }} · {{ quotaBanner.requestId }}</code>
          </p>
        </div>
      </div>
      <button
        type="button"
        class="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs text-cinnabar-ink/80 hover:bg-surface/60"
        :aria-label="t('catalog.upload.dismissBtn')"
        @click="quotaBanner = null"
      >
        <X class="size-3.5" aria-hidden="true" />
      </button>
    </div>

    <!-- 前置格式/体积校验提示 -->
    <div
      v-if="validationError"
      role="alert"
      class="gs-panel-brass mt-4 flex items-start justify-between gap-3 px-4 py-2.5 text-xs"
      data-gs="catalog-upload-validation-error"
    >
      <div class="flex items-start gap-2">
        <AlertTriangle class="mt-0.5 size-4 shrink-0 text-brass-accent" aria-hidden="true" />
        <p class="leading-relaxed text-brass-ink">{{ validationError }}</p>
      </div>
      <button
        type="button"
        class="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs text-brass-ink/80 hover:bg-surface/60"
        :aria-label="t('catalog.upload.dismissBtn')"
        @click="validationError = null"
      >
        <X class="size-3.5" aria-hidden="true" />
      </button>
    </div>

    <!-- 拖拽投递区 -->
    <div
      role="button"
      tabindex="0"
      :class="[
        'mt-4 flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed px-6 py-7 text-center transition-[border-color,background-color] duration-150',
        isDragging
          ? 'border-brand-vivid bg-brand-tint/70'
          : props.quotaCritical
            ? 'border-cinnabar-border bg-cinnabar-bg/25 hover:border-cinnabar-accent/60'
            : 'border-border-strong bg-tray-warm/60 hover:border-brand-vivid/70 hover:bg-brand-tint/35',
      ]"
      data-gs="catalog-upload-dropzone"
      @click="triggerFilePick"
      @keydown.enter.prevent="triggerFilePick"
      @keydown.space.prevent="triggerFilePick"
      @dragover="handleDragOver"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
    >
      <div
        class="flex size-11 items-center justify-center rounded-full border border-border-default bg-surface text-brand-vivid shadow-warm-sm"
      >
        <UploadCloud class="size-5" aria-hidden="true" />
      </div>
      <div class="space-y-1">
        <p class="text-sm font-medium text-ink-primary">
          {{ isDragging ? t('catalog.upload.dropzoneActive') : t('catalog.upload.dropzoneTitle') }}
        </p>
        <p class="gs-tabular text-xs text-ink-muted">
          {{ t('catalog.upload.supportedFormats') }}
        </p>
      </div>
    </div>

    <!-- 进行中/近期上传列表（含切页回来的 bgTasks 同步项） -->
    <div v-if="hasAnyUploadActivity" class="mt-4 space-y-2.5" data-gs="catalog-upload-queue">
      <div class="flex items-center justify-between text-xs text-ink-muted">
        <span class="font-medium text-ink-secondary">{{ t('catalog.upload.activeUploadsTitle') }}</span>
        <span class="inline-flex items-center gap-1.5 text-[11px] text-brand-ink">
          <Sparkles class="size-3.5 text-brand-vivid" aria-hidden="true" />
          {{ t('catalog.upload.bgCapsuleHint') }}
        </span>
      </div>

      <!-- 切页后仍在全局胶囊运行的上传任务 -->
      <div
        v-for="bgTask in externalBgUploads"
        :key="bgTask.id"
        class="rounded-xl border border-brand-border bg-tray-warm/70 px-4 py-3"
      >
        <div class="flex items-center justify-between gap-3">
          <div class="flex min-w-0 items-center gap-2.5">
            <FileText class="size-4 shrink-0 text-brand-vivid" aria-hidden="true" />
            <div class="min-w-0">
              <p class="truncate text-xs font-semibold text-ink-primary">{{ bgTask.title }}</p>
              <p class="gs-tabular text-[11px] text-ink-secondary">{{ bgTask.stageLabel }}</p>
            </div>
          </div>
          <UiButton
            variant="ghost"
            size="xs"
            class="text-cinnabar-ink hover:bg-cinnabar-bg"
            @click="cancelUpload(bgTask.id)"
          >
            {{ t('catalog.upload.cancelBtn') }}
          </UiButton>
        </div>
        <div class="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
          <div
            class="h-full rounded-full bg-brand-vivid transition-[width] duration-200"
            :style="{ width: `${Math.max(4, bgTask.progress ?? 0)}%` }"
          />
        </div>
      </div>

      <!-- 本页发起的详细分片任务 -->
      <div
        v-for="item in localUploads"
        :key="item.taskId"
        class="rounded-xl border border-border-subtle bg-shell/75 px-4 py-3"
        data-gs="catalog-upload-item"
      >
        <div class="flex items-start justify-between gap-3">
          <div class="flex min-w-0 items-start gap-2.5">
            <CheckCircle2
              v-if="item.phase === 'done'"
              class="mt-0.5 size-4 shrink-0 text-pine-accent"
              aria-hidden="true"
            />
            <XCircle
              v-else-if="item.phase === 'failed' || item.phase === 'aborted'"
              class="mt-0.5 size-4 shrink-0 text-cinnabar-accent"
              aria-hidden="true"
            />
            <FileText
              v-else
              class="mt-0.5 size-4 shrink-0 text-brand-vivid"
              aria-hidden="true"
            />

            <div class="min-w-0 space-y-0.5">
              <div class="flex flex-wrap items-center gap-2">
                <p class="truncate text-xs font-semibold text-ink-primary">{{ item.filename }}</p>
                <UiBadge
                  v-if="item.totalParts && item.totalParts > 1 && item.phase !== 'done'"
                  tone="info"
                >
                  {{ item.currentPart ?? 1 }}/{{ item.totalParts }}
                </UiBadge>
                <UiBadge v-if="item.phase === 'done'" tone="success" dot>
                  {{ t('catalog.upload.phaseDone') }}
                </UiBadge>
              </div>

              <p class="gs-tabular text-[11px] text-ink-secondary">
                {{ formatBytes(item.loadedBytes) }} / {{ formatBytes(item.totalBytes) }}
                <span aria-hidden="true"> · </span>
                {{ item.errorMessage || formatPhaseLabel(item) }}
                <code v-if="item.requestId" class="block select-all break-all">{{ t('common.uploadRequestId') }} · {{ item.requestId }}</code>
              </p>

              <p
                v-if="item.largePdfHint && item.phase !== 'done' && item.phase !== 'failed' && item.phase !== 'aborted'"
                class="text-[11px] text-brand-ink"
              >
                {{ t('catalog.upload.largePdfHint') }}
              </p>
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-2">
            <UiButton
              v-if="item.phase !== 'done' && item.phase !== 'failed' && item.phase !== 'aborted'"
              variant="outline"
              size="xs"
              class="border-cinnabar-border text-cinnabar-ink hover:bg-cinnabar-bg"
              data-gs="catalog-upload-cancel-btn"
              @click="cancelUpload(item.taskId)"
            >
              {{ t('catalog.upload.cancelBtn') }}
            </UiButton>
            <UiButton
              v-else
              variant="ghost"
              size="xs"
              @click="dismissLocalItem(item.taskId)"
            >
              {{ t('catalog.upload.dismissBtn') }}
            </UiButton>
          </div>
        </div>

        <div
          v-if="item.phase !== 'failed' && item.phase !== 'aborted'"
          class="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle"
        >
          <div
            :class="[
              'h-full rounded-full transition-[width] duration-200',
              item.phase === 'done' ? 'bg-pine-accent' : 'bg-brand-vivid',
            ]"
            :style="{ width: `${Math.max(item.phase === 'done' ? 100 : 4, item.percent)}%` }"
          />
        </div>
      </div>
    </div>
  </section>
</template>
