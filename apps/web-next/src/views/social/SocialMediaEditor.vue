<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';
import { readDraftCropImage } from '@/api/domains/social';
import { UiButton, UiDialog } from '@/components/ui';
import {
  INSTAGRAM_CROP_PRESETS, pickRecommendedPreset, probeImageFile, renderInstagramCompliantCopy,
  type InstagramCropAnchor, type InstagramCropPresetKey, type RenderedInstagramCopy,
} from '@/domains/social/instagram-crop';
import type { ComposeAssetItem, CropSource, MediaIntent, MediaSelection } from '@/domains/social/post-options';
import { formatBytes } from '@/utils/format';

const props = defineProps<{
  intent: MediaIntent;
  draftId?: string;
  originals: CropSource[];
  candidates: ComposeAssetItem[];
  videoBytes: number;
  minSeconds: number;
  maxSeconds: number;
  commit: (selection: MediaSelection, signal: AbortSignal) => Promise<void>;
}>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const provider = computed(() => t('social.providers.' + props.intent.provider));
const crop = props.intent.kind === 'crop';
const input = ref<HTMLInputElement>();
const probing = ref(false);
const saving = ref(false);
const error = ref('');
const rejectedSelection = ref(false);
const image = shallowRef<Awaited<ReturnType<typeof probeImageFile>>>();
const original = shallowRef<File>();
const rendered = shallowRef<RenderedInstagramCopy>();
const preset = ref<InstagramCropPresetKey>('square');
const anchor = ref<InstagramCropAnchor>('center');
const anchors: InstagramCropAnchor[] = ['top', 'center', 'bottom'];
const video = shallowRef<{ file: File; url: string; duration?: number }>();
const valid = computed(() => {
  if (probing.value || saving.value || rejectedSelection.value) return false;
  if (crop) return !!rendered.value;
  const item = video.value;
  return !!item?.duration && item.duration >= props.minSeconds && item.duration <= props.maxSeconds &&
    item.file.size <= props.videoBytes;
});
const controller = new AbortController();
const { signal } = controller;
let revision = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function clearPreview() {
  clearTimeout(timer);
  if (video.value) URL.revokeObjectURL(video.value.url);
  if (image.value) URL.revokeObjectURL(image.value.objectUrl);
  if (rendered.value) URL.revokeObjectURL(rendered.value.previewUrl);
  video.value = image.value = original.value = rendered.value = undefined;
}
async function render(key: InstagramCropPresetKey, focus: InstagramCropAnchor) {
  if (!image.value || !original.value || saving.value) return;
  const current = ++revision;
  probing.value = true;
  error.value = '';
  rejectedSelection.value = false;
  preset.value = key;
  anchor.value = focus;
  if (rendered.value) URL.revokeObjectURL(rendered.value.previewUrl);
  rendered.value = undefined;
  try {
    const copy = await renderInstagramCompliantCopy(image.value.img, key, focus, original.value.name);
    if (signal.aborted || current !== revision) URL.revokeObjectURL(copy.previewUrl);
    else rendered.value = copy;
  } catch {
    if (current === revision) error.value = t('social.media.cropFailed');
  } finally {
    if (current === revision) probing.value = false;
  }
}

async function prepareImage(source: File | ComposeAssetItem) {
  if (!crop || probing.value || saving.value) return;
  const current = ++revision;
  probing.value = true;
  error.value = '';
  try {
    let file = source instanceof File ? source : source.localFile;
    if (!file && !(source instanceof File) && props.draftId && !source.unavailable) {
      file = await readDraftCropImage(props.draftId, source.assetId, source.fileName,
        AbortSignal.any([signal, AbortSignal.timeout(30000)]));
    }
    if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ||
        !file.size || file.size > 10_000_000) throw new Error('image');
    const loaded = await probeImageFile(file, signal);
    if (current !== revision || signal.aborted) {
      URL.revokeObjectURL(loaded.objectUrl);
      return;
    }
    clearPreview();
    image.value = loaded;
    original.value = file;
    await render(pickRecommendedPreset(loaded.width, loaded.height), 'center');
  } catch {
    if (current === revision) {
      rejectedSelection.value = true;
      error.value = t('social.media.sourceFailed');
    }
  } finally {
    if (current === revision) probing.value = false;
  }
}

function chooseFile(event: Event) {
  const element = event.target as HTMLInputElement;
  const file = element.files?.[0];
  element.value = '';
  if (!file || saving.value || probing.value) return;
  if (crop) return void prepareImage(file);
  if (file.type !== 'video/mp4' || file.size < 12 || file.size > props.videoBytes) {
    error.value = t('social.media.videoInvalid');
    rejectedSelection.value = true;
    return;
  }
  rejectedSelection.value = false;
  clearPreview();
  error.value = '';
  probing.value = true;
  video.value = { file, url: URL.createObjectURL(file) };
  timer = setTimeout(() => videoError(), 15000);
}
function videoError(event?: Event) {
  if (signal.aborted || saving.value || (event && (event.target as HTMLVideoElement).src !== video.value?.url)) return;
  clearTimeout(timer);
  probing.value = false;
  error.value = t('social.media.videoInvalid');
  clearPreview();
}
function videoMetadata(event: Event) {
  const element = event.target as HTMLVideoElement;
  const item = video.value;
  if (!item || element.src !== item.url) return;
  clearTimeout(timer);
  const duration = element.duration;
  if (!Number.isFinite(duration) || duration < props.minSeconds || duration > props.maxSeconds) {
    videoError();
    return;
  }
  video.value = { ...item, duration };
  probing.value = false;
}

async function confirm() {
  if (!valid.value || discarding.value) return;
  const file = crop ? rendered.value?.file : video.value?.file;
  if (!file) return;
  saving.value = true;
  error.value = '';
  try {
    await props.commit(crop ? { file, original: original.value, existing: props.originals[0] } : { file }, signal);
    if (!signal.aborted) emit('close');
  } catch (reason) {
    if (!signal.aborted) error.value = reason instanceof Error ? reason.message : t('social.media.failed');
  } finally {
    saving.value = false;
  }
}
const discarding = ref(false);
let resolveClose: ((ok: boolean) => void) | undefined;
function canLeave() {
  if (saving.value || resolveClose) return false;
  if (!image.value && !video.value && !probing.value) return true;
  discarding.value = true;
  return new Promise<boolean>(resolve => { resolveClose = resolve; });
}
function settleClose(approved: boolean) {
  resolveClose?.(approved);
  resolveClose = undefined;
  discarding.value = false;
}
async function requestClose() {
  if (await canLeave()) emit('close');
}
onBeforeRouteLeave(() => canLeave());
onBeforeRouteUpdate(async () => {
  if (!await canLeave()) return false;
  emit('close');
});
onMounted(() => {
  if (crop && props.originals.length === 1 && props.originals[0]) void prepareImage(props.originals[0]);
});
onBeforeUnmount(() => {
  ++revision;
  controller.abort();
  settleClose(false);
  clearPreview();
});
</script>

<template>
  <UiDialog :open="true" :title="crop ? t('social.media.crop') : t('social.media.video', { provider })"
    :description="crop ? t('social.media.cropHint') : t('social.media.videoHint', {
      provider, size: formatBytes(videoBytes), min: minSeconds, max: maxSeconds,
    })" @update:open="value => { if (!value) requestClose() }">
    <div class="space-y-3 text-sm" data-gs="social-media-editor">
      <div v-if="!crop || !originals.length" class="space-y-2">
        <input ref="input" type="file" class="hidden" :disabled="saving || probing" @change="chooseFile"
          :accept="crop ? 'image/jpeg,image/png,image/webp' : 'video/mp4'" />
        <UiButton variant="outline" size="sm" :disabled="saving || probing" @click="input?.click()">
          {{ t(crop ? 'social.media.chooseOriginal' : 'social.media.chooseVideo') }}
        </UiButton>
        <div v-if="crop && candidates.length" class="flex flex-wrap gap-2">
          <button v-for="candidate in candidates" :key="candidate.assetId" type="button"
            class="w-24 cursor-pointer rounded-sm border border-border-default p-1 text-xs break-all disabled:opacity-50"
            :disabled="saving || probing" @click="prepareImage(candidate)">
            <img v-if="candidate.previewUrl" loading="lazy" decoding="async" class="h-16 w-full object-contain" :src="candidate.previewUrl" :alt="candidate.fileName" />
            {{ candidate.fileName }}
          </button>
        </div>
      </div>
      <template v-if="crop && image">
        <p class="break-all text-xs">{{ original?.name }} · {{ image.width }} × {{ image.height }}</p>
        <div class="flex flex-wrap gap-1">
          <UiButton v-for="item in INSTAGRAM_CROP_PRESETS" :key="item.key" size="xs"
            :variant="preset === item.key ? 'secondary' : 'outline'" :disabled="saving || probing"
            :aria-pressed="preset === item.key" @click="render(item.key, anchor)">
            {{ item.ratioLabel.split(' ')[0] }}
          </UiButton>
        </div>
        <div class="flex flex-wrap gap-1">
          <UiButton v-for="item in anchors" :key="item" size="xs" :disabled="saving || probing"
            :variant="anchor === item ? 'secondary' : 'outline'" :aria-pressed="anchor === item" @click="render(preset, item)">
            {{ t('social.media.' + item) }}
          </UiButton>
        </div>
        <div class="grid grid-cols-2 gap-3 text-xs">
          <figure>
            <figcaption>{{ t('social.media.original') }}</figcaption>
            <img :src="image.objectUrl" class="h-44 w-full bg-shell object-contain" :alt="t('social.media.original')" />
          </figure>
          <figure v-if="rendered">
            <figcaption>{{ t('social.copy.crop') }} · {{ rendered.width }} × {{ rendered.height }}</figcaption>
            <img :src="rendered.previewUrl" class="h-44 w-full bg-shell object-contain" :alt="t('social.copy.crop')" />
          </figure>
        </div>
      </template>
      <div v-if="video" class="space-y-2">
        <video :key="video.url" :src="video.url" preload="metadata" controls playsinline
          class="max-h-56 w-full bg-shell" @loadedmetadata="videoMetadata" @error="videoError" />
        <p class="break-all text-xs">{{ video.file.name }} · {{ formatBytes(video.file.size) }} · {{ video.duration?.toFixed(1) }} s</p>
      </div>
      <UiButton v-if="crop && rejectedSelection && originals[0]" variant="outline" size="sm" :disabled="saving || probing"
        @click="prepareImage(originals[0])">{{ t('common.retry') }}</UiButton>
      <UiButton v-else-if="rejectedSelection && (rendered || video?.duration)" variant="outline" size="sm"
        @click="rejectedSelection = false; error = ''">{{ t('social.media.restorePreview') }}</UiButton>
      <p v-if="saving || probing" role="status">{{ t(saving ? 'social.media.applying' : 'social.media.preparing') }}</p>
      <p v-if="error" role="alert" class="text-cinnabar-ink">{{ error }}</p>
    </div>
    <template #footer>
      <UiButton variant="outline" :disabled="saving" @click="requestClose">{{ t('common.cancel') }}</UiButton>
      <UiButton :loading="saving" :disabled="!valid" @click="confirm">
        {{ t(crop ? 'social.media.applyCrop' : 'social.media.applyVideo', { provider }) }}
      </UiButton>
    </template>
  </UiDialog>
  <UiDialog :open="discarding" :title="t('social.media.leave')" :description="t('social.media.leaveHint')"
    @update:open="value => { if (!value) settleClose(false) }">
    <template #footer>
      <UiButton variant="outline" @click="settleClose(false)">{{ t('common.cancel') }}</UiButton>
      <UiButton variant="danger" @click="settleClose(true)">{{ t('social.compose.discardBtn') }}</UiButton>
    </template>
  </UiDialog>
</template>
