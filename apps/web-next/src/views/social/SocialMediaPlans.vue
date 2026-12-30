<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SocialProvider } from '@/api/domains/social';
import { UiButton, UiDialog } from '@/components/ui';
import type { ComposeAssetItem, MediaIntent, PlatformMedia } from '@/domains/social/post-options';
import SocialPlatformIcon from './SocialPlatformIcon.vue';

const props = defineProps<{ shared: ComposeAssetItem[]; plans: PlatformMedia[]; summary?: boolean }>();
const emit = defineEmits<{
  edit: [intent: MediaIntent];
  preview: [asset: ComposeAssetItem];
  select: [provider: SocialProvider, assets: ComposeAssetItem[] | undefined];
}>();
const { t } = useI18n();
const editing = ref<SocialProvider>();
const plan = computed(() => props.plans.find(row => row.provider === editing.value));
const selected = ref<string[]>([]);
const unused = computed(() => props.shared.filter(asset => !props.plans.some(row =>
  row.assets.some(item => item.assetId === asset.assetId))));
const choices = computed(() => Array.from(new Map([...props.shared, ...(plan.value?.assets ?? [])]
  .filter(asset => asset.kind === 'image')
  .map(asset => [asset.assetId, asset])).values()));
function edit(row: PlatformMedia) {
  editing.value = row.provider;
  selected.value = row.assets.filter(asset => asset.kind === 'image').map(asset => asset.assetId);
}
function toggle(id: string) {
  if (!plan.value) return;
  if (selected.value.includes(id)) selected.value = selected.value.filter(value => value !== id);
  else if (plan.value.limit === 1) selected.value = [id];
  else if (selected.value.length < plan.value.limit) selected.value = [...selected.value, id];
}
function apply(automatic: boolean) {
  const row = plan.value;
  if (!row || row.cropLocked) return;
  const assets = selected.value.map(id => choices.value.find(item => item.assetId === id))
    .filter((item): item is ComposeAssetItem => !!item && !item.unavailable);
  if (!automatic && (!assets.length || assets.length !== selected.value.length || assets.length > row.limit)) return;
  emit('select', row.provider, automatic ? undefined : assets);
  editing.value = undefined;
}
</script>

<template>
  <div class="space-y-3 text-xs" data-gs="social-platform-media">
    <div v-for="row in plans" :key="row.provider" class="space-y-2 border-t border-border-subtle pt-2">
      <div class="flex flex-wrap items-center gap-2">
        <SocialPlatformIcon :provider="row.provider" />
        <strong>{{ t('social.providers.' + row.provider) }}</strong>
        <span v-if="!row.supported" class="text-cinnabar-ink">{{ t('social.delivery.unsupported') }}</span>
        <span v-else-if="row.textOnly">{{ t('social.history.contentTypeText') }}</span>
        <span v-else-if="row.custom">{{ t('social.delivery.custom', { count: row.assets.length }) }}</span>
        <span v-else>{{ t('social.delivery.shared', { count: row.assets.length, total: shared.length }) }}</span>
        <UiButton v-if="!summary && row.allowVideo" variant="outline" size="xs" data-gs="social-platform-video"
          @click="emit('edit', { provider: row.provider, kind: 'video' })">
          {{ t(row.assets.some(asset => asset.kind === 'video') ? 'social.media.replaceVideo' : 'social.media.addVideo') }}
        </UiButton>
        <UiButton v-if="!summary && row.allowCrop" variant="outline" size="xs" data-gs="social-instagram-crop"
          @click="emit('edit', { provider: row.provider, kind: 'crop' })">
          {{ t(row.cropLocked ? 'social.media.recrop' : 'social.media.crop') }}
        </UiButton>
        <UiButton v-if="!summary && !row.cropLocked && (row.custom || (shared.length && (row.allowsText || (row.limit && shared.length > 1))))"
          variant="outline" size="xs" @click="edit(row)">{{ t('social.delivery.choose') }}</UiButton>
      </div>
      <div class="space-y-1">
        <span class="text-ink-secondary">{{ t(row.customText ? 'social.copy.custom' : 'social.drafts.commonTextLabel') }}</span>
        <p class="gs-tray whitespace-pre-wrap break-words p-2 text-sm" :class="summary ? '' : 'max-h-52 overflow-auto'">{{ row.text || t('social.copy.noText') }}</p>
      </div>
      <ol v-if="row.assets.length" class="flex flex-wrap gap-2">
        <li v-for="(asset, index) in row.assets" :key="asset.assetId" class="w-24 break-all">
          <img v-if="asset.kind === 'image' && asset.previewUrl" :src="asset.previewUrl" :alt="asset.fileName"
            loading="lazy" decoding="async" class="mb-1 h-20 w-full rounded-sm bg-shell object-contain" />
          <UiButton v-if="asset.kind === 'video' && asset.previewUrl && !summary" size="xs" variant="outline"
            @click="emit('preview', asset)">{{ t('social.compose.previewVideoBtn') }}</UiButton>
          <strong v-if="asset.igCropped" class="block text-brand-ink">{{ t('social.copy.crop') }}</strong>
          <span class="block">{{ index + 1 }}. {{ asset.fileName }}</span>
          <span v-if="asset.kind === 'video' && asset.durationMs" class="text-ink-muted">
            {{ (asset.durationMs / 1000).toFixed(1) }} s · {{ (asset.byteLength / 1000000).toFixed(2) }} MB
          </span>
        </li>
      </ol>
    </div>
    <p v-if="summary && unused.length" class="break-words text-brass-ink">
      {{ t('social.delivery.unused', { files: unused.map(asset => asset.fileName).join(', ') }) }}
    </p>
    <UiDialog v-if="plan && !summary" :open="true"
      :title="t('social.providers.' + plan.provider) + ' · ' + t('social.delivery.choose')"
      :description="choices.length && plan.limit ? t('social.delivery.selectionHint', { limit: plan.limit }) : t('social.delivery.formHint')"
      @update:open="value => { if (!value) editing = undefined }">
      <div v-if="plan.limit" class="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <button v-for="asset in choices" :key="asset.assetId" type="button"
          :aria-pressed="selected.includes(asset.assetId)"
          :disabled="(!selected.includes(asset.assetId) && (asset.unavailable || (plan.limit !== 1 && selected.length >= plan.limit)))"
          class="rounded-sm border p-2 text-left text-xs break-all disabled:opacity-50"
          :class="selected.includes(asset.assetId) ? 'border-brand-vivid bg-surface-active' : 'border-border-default'"
          @click="toggle(asset.assetId)">
          <img v-if="asset.previewUrl" :src="asset.previewUrl" :alt="asset.fileName" loading="lazy" decoding="async" class="h-24 w-full object-contain" />
          <strong v-if="selected.includes(asset.assetId)">{{ selected.indexOf(asset.assetId) + 1 }}. </strong>{{ asset.fileName }}
        </button>
      </div>
      <p v-if="plan.custom" class="mt-2 text-xs text-ink-muted">{{ t('social.delivery.resetHint') }}</p>
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="editing = undefined">{{ t('common.cancel') }}</UiButton>
        <UiButton v-if="plan.custom" variant="outline" size="sm" @click="apply(true)">{{ t('social.delivery.reset') }}</UiButton>
        <UiButton v-if="plan.allowsText && !plan.textOnly" variant="outline" size="sm"
          @click="emit('select', plan.provider, []); editing = undefined">{{ t('social.delivery.onlyText') }}</UiButton>
        <UiButton v-if="choices.length && plan.limit" size="sm"
          :disabled="!selected.length || selected.length > plan.limit || selected.some(id => !choices.some(a => a.assetId === id && !a.unavailable))"
          @click="apply(false)">{{ t('social.delivery.apply') }}</UiButton>
      </template>
    </UiDialog>
  </div>
</template>
