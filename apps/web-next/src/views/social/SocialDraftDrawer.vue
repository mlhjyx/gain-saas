<script setup lang="ts">
import SocialPlatformIcon from './SocialPlatformIcon.vue';
import { formatError } from '@/utils/api-error';
import { formatBytes } from '@/utils/format';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { Check, Film, Image as ImageIcon, Play, EyeOff } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  createSocialDraft,
  getSocialDraftAssetPreviewUrl,
  updateSocialDraft,
  type SocialChannelAccount,
  type SocialProvider,
  type SocialPublishDraft,
} from '@/api/domains/social';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { toast, UiBadge, UiButton, UiDrawer } from '@/components/ui';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  draft: SocialPublishDraft | null;
  accounts: SocialChannelAccount[];
}>();

const emit = defineEmits<{
  saved: [draft: SocialPublishDraft];
}>();

const write = useWriteIntent();
const { t } = useI18n();
const queryClient = useQueryClient();

const commonText = ref('');
const selectedAccountIds = ref<string[]>([]);
/** 仅在用户主动点击「预览视频」后记录对应 assetId，杜绝列表自动触发 206 拉流风暴。 */
const previewingVideoIds = ref<Set<string>>(new Set());

const isEditMode = computed(() => Boolean(props.draft));

const drawerTitle = computed(() =>
  isEditMode.value ? t('social.drafts.drawerEditTitle') : t('social.drafts.drawerCreateTitle'),
);

const drawerDescription = computed(() =>
  isEditMode.value
    ? t('social.drafts.drawerEditDesc', { version: props.draft?.resourceVersion ?? 1 })
    : t('social.drafts.drawerCreateDesc'),
);

const selectableAccounts = computed(() =>
  props.accounts.filter((acc) => acc.connectionStatus !== 'disabled' && !acc.unbindPending),
);

function syncFromDraft() {
  previewingVideoIds.value = new Set();
  if (!props.draft) {
    commonText.value = '';
    selectedAccountIds.value = [];
    return;
  }
  commonText.value = props.draft.commonText ?? '';
  const rawIds = props.draft.editorState?.targetAccountIds;
  selectedAccountIds.value = Array.isArray(rawIds)
    ? rawIds.filter((id): id is string => typeof id === 'string')
    : [];
}

watch(
  [open, () => props.draft],
  ([isOpen]) => {
    if (isOpen) syncFromDraft();
    else previewingVideoIds.value = new Set();
  },
  { immediate: true },
);

function toggleAccount(accountId: string) {
  if (selectedAccountIds.value.includes(accountId)) {
    selectedAccountIds.value = selectedAccountIds.value.filter((id) => id !== accountId);
  } else {
    selectedAccountIds.value = [...selectedAccountIds.value, accountId];
  }
}

function toggleVideoPreview(assetId: string) {
  const next = new Set(previewingVideoIds.value);
  if (next.has(assetId)) next.delete(assetId);
  else next.add(assetId);
  previewingVideoIds.value = next;
}

function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '';
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function providerLabel(provider: string): string {
  switch (provider) {
    case 'linkedin':
      return t('social.providers.linkedin');
    case 'facebook':
      return t('social.providers.facebook');
    case 'instagram':
      return t('social.providers.instagram');
    case 'tiktok':
      return t('social.providers.tiktok');
    case 'x':
      return t('social.providers.x');
    default:
      return provider;
  }
}

function buildSnapshots(): Record<string, { displayName: string; provider: SocialProvider }> {
  const existing = (props.draft?.editorState?.targetAccountSnapshots ?? {}) as Record<
    string,
    { displayName: string; provider: SocialProvider }
  >;
  const result: Record<string, { displayName: string; provider: SocialProvider }> = {};
  for (const id of selectedAccountIds.value) {
    const acc = props.accounts.find((a) => a.id === id);
    if (acc && ['facebook', 'instagram', 'tiktok', 'x'].includes(acc.provider)) {
      result[id] = {
        displayName: acc.displayName,
        provider: acc.provider as SocialProvider,
      };
    } else if (existing[id]) {
      result[id] = existing[id];
    }
  }
  return result;
}

const saveMutation = useMutation({
  mutationFn: async () => {
    const existingState = (props.draft?.editorState ?? {}) as Record<string, unknown>;
    const existingAssets = (props.draft?.assets ?? []).map((asset) => ({
      assetId: asset.assetId,
      ...(asset.fileName ? { fileName: asset.fileName } : {}),
      igCropped: Boolean(asset.igCropped),
      position: asset.position,
      provider: asset.provider,
      scope: asset.scope || 'shared',
    }));

    const payload: Record<string, unknown> = {
      commonText: commonText.value,
      assets: existingAssets,
      editorState: {
        customText:
          existingState.customText && typeof existingState.customText === 'object'
            ? existingState.customText
            : {},
        selectedForms:
          existingState.selectedForms && typeof existingState.selectedForms === 'object'
            ? existingState.selectedForms
            : {},
        pinnedForms:
          existingState.pinnedForms && typeof existingState.pinnedForms === 'object'
            ? existingState.pinnedForms
            : {},
        mediaOverrideProviders: Array.isArray(existingState.mediaOverrideProviders)
          ? existingState.mediaOverrideProviders
          : [],
        providerOptions:
          existingState.providerOptions && typeof existingState.providerOptions === 'object'
            ? existingState.providerOptions
            : {},
        ...(typeof existingState.evidenceDraftId === 'string' && existingState.evidenceDraftId
          ? { evidenceDraftId: existingState.evidenceDraftId }
          : {}),
        targetAccountIds: selectedAccountIds.value,
        targetAccountSnapshots: buildSnapshots(),
      },
    };

    if (props.draft) {
      const { draftId, resourceVersion } = props.draft;
      return write(`social:draft:${draftId}`, { ...payload, expectedResourceVersion: resourceVersion },
        (body, key) => updateSocialDraft(draftId, body, key));
    }
    return write('social:draft:new', payload, createSocialDraft);
  },
  onSuccess: (saved) => {
    toast.success(
      isEditMode.value ? t('social.drafts.updateSuccess') : t('social.drafts.createSuccess'),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.social.drafts() });
    void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
    emit('saved', saved);
    open.value = false;
  },
  onError: (err) => {
    if (err instanceof ApiError && err.status === 409) {
      toast.error(t('social.drafts.conflictError'));
      return;
    }
    toast.error(formatError(err, t('social.drafts.saveFailed')));
  },
});

const canSave = computed(() => {
  const hasText = commonText.value.trim().length > 0;
  const hasAccounts = selectedAccountIds.value.length > 0;
  const hasAssets = (props.draft?.assets?.length ?? 0) > 0;
  return hasText || hasAccounts || hasAssets;
});
</script>

<template>
  <UiDrawer
    v-model:open="open"
    :title="drawerTitle"
    :description="drawerDescription"
    size="lg"
  >
    <div class="space-y-5" data-gs="social-draft-drawer-body">
      <!-- 共用正文 -->
      <div class="space-y-1.5">
        <label class="block text-xs font-semibold text-ink-primary" for="social-draft-common-text">
          {{ t('social.drafts.commonTextLabel') }}
        </label>
        <textarea
          id="social-draft-common-text"
          v-model="commonText"
          rows="6"
          :placeholder="t('social.drafts.commonTextPlaceholder')"
          class="w-full resize-y rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm leading-relaxed text-ink-primary placeholder:text-ink-muted shadow-warm-sm transition-colors duration-150 focus-visible:border-brand-vivid focus-visible:outline-none"
        />
      </div>

      <!-- 目标社媒账号预选 -->
      <div class="space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold text-ink-primary">
            {{ t('social.drafts.targetAccountsLabel') }}
          </span>
          <span class="gs-tabular text-[11px] text-ink-muted">
            {{ t('social.compose.selectedCount', { count: selectedAccountIds.length }) }}
          </span>
        </div>

        <div
          v-if="selectableAccounts.length === 0"
          class="gs-tray px-3.5 py-3 text-xs text-ink-secondary"
        >
          {{ t('social.compose.noAccountsDesc') }}
        </div>

        <div v-else class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <button
            v-for="acc in selectableAccounts"
            :key="acc.id"
            type="button"
            class="flex cursor-pointer items-center justify-between gap-2 rounded-sm border px-3 py-2 text-left transition-colors duration-150"
            :class="
              selectedAccountIds.includes(acc.id)
                ? 'border-brand-border bg-surface-active/85 text-ink-primary'
                : 'border-border-subtle bg-surface text-ink-secondary hover:border-border-default hover:bg-surface-hover'
            "
            :aria-pressed="selectedAccountIds.includes(acc.id)"
            @click="toggleAccount(acc.id)"
          >
            <div class="min-w-0">
              <p class="truncate text-xs font-semibold text-ink-primary">
                {{ acc.displayName }}
              </p>
              <p class="mt-1 flex items-center gap-1.5 text-xs text-ink-secondary">
                <SocialPlatformIcon :provider="acc.provider" /> {{ providerLabel(acc.provider) }}
              </p>
            </div>
            <span
              class="inline-flex size-5 shrink-0 items-center justify-center rounded-xs border"
              :class="
                selectedAccountIds.includes(acc.id)
                  ? 'border-brand-vivid bg-brand-vivid text-cta-ink'
                  : 'border-border-default bg-surface'
              "
            >
              <Check v-if="selectedAccountIds.includes(acc.id)" class="size-3" />
            </span>
          </button>
        </div>
      </div>

      <!-- 已有素材列表（视频仅点击预览后按需 preload="none" 播放） -->
      <div v-if="draft && draft.assets.length > 0" class="space-y-2.5">
        <span class="block text-xs font-semibold text-ink-primary">
          {{ t('social.drafts.assetsSummaryLabel', { count: draft.assets.length }) }}
        </span>

        <div class="space-y-2.5">
          <div
            v-for="asset in draft.assets"
            :key="asset.assetId"
            class="space-y-2.5 border-b border-border-subtle py-3"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex min-w-0 items-center gap-2.5">
                <div
                  class="inline-flex size-9 shrink-0 items-center justify-center rounded-sm border border-border-subtle bg-shell text-brand-vivid"
                >
                  <Film v-if="asset.kind === 'video'" class="size-4" />
                  <ImageIcon v-else class="size-4" />
                </div>
                <div class="min-w-0">
                  <p class="truncate text-xs font-semibold text-ink-primary">
                    {{ asset.fileName || asset.assetId }}
                  </p>
                  <div class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
                    <UiBadge :tone="asset.kind === 'video' ? 'warning' : 'info'">
                      {{
                        asset.kind === 'video'
                          ? t('social.compose.videoBadge')
                          : t('social.compose.imageBadge')
                      }}
                    </UiBadge>
                    <span v-if="asset.byteLength" class="gs-tabular">
                      {{ formatBytes(asset.byteLength) }}
                    </span>
                    <span v-if="asset.durationMs" class="gs-tabular">
                      {{ formatDuration(asset.durationMs) }}
                    </span>
                    <span v-if="asset.provider" class="inline-flex items-center gap-1.5">
                      <SocialPlatformIcon :provider="asset.provider" />
                      {{ providerLabel(asset.provider) }}
                    </span>
                  </div>
                </div>
              </div>

              <UiButton
                v-if="asset.kind === 'video' && asset.available"
                variant="outline"
                size="xs"
                @click="toggleVideoPreview(asset.assetId)"
              >
                <EyeOff v-if="previewingVideoIds.has(asset.assetId)" class="size-3.5" />
                <Play v-else class="size-3.5" />
                {{
                  previewingVideoIds.has(asset.assetId)
                    ? t('social.drafts.hideVideoBtn')
                    : t('social.drafts.previewVideoBtn')
                }}
              </UiButton>
            </div>

            <!-- 图片懒加载缩略图 -->
            <img
              v-if="asset.kind === 'image' && asset.available"
              :src="getSocialDraftAssetPreviewUrl(draft.draftId, asset.assetId)"
              :alt="asset.fileName || asset.assetId"
              loading="lazy"
              class="max-h-44 rounded-sm border border-border-subtle object-contain"
            />

            <!-- 视频仅在用户主动点击后挂载，严禁 preload="auto" -->
            <div v-if="asset.kind === 'video' && asset.available && previewingVideoIds.has(asset.assetId)">
              <video
                :src="getSocialDraftAssetPreviewUrl(draft.draftId, asset.assetId)"
                preload="none"
                controls
                playsinline
                class="max-h-64 w-full rounded-sm border border-border-subtle bg-shell"
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <UiButton variant="ghost" size="sm" @click="open = false">
        {{ t('social.common.cancel') }}
      </UiButton>
      <UiButton
        variant="primary"
        size="sm"
        :disabled="!canSave"
        :loading="saveMutation.isPending.value"
        data-gs="social-draft-save-btn"
        @click="saveMutation.mutate()"
      >
        {{ t('social.drafts.saveBtn') }}
      </UiButton>
    </template>
  </UiDrawer>
</template>
