<script setup lang="ts">
import { sameCustomText, sameMediaSlots } from '@/domains/social/draft-content';
import SocialPlatformIcon from './SocialPlatformIcon.vue';
import { tikTokIdentity, tikTokPrivacy, withoutTikTokPrivacy } from './publishing-accounts';
import { formatError } from '@/utils/api-error';
import { formatBytes } from '@/utils/format';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { Check, Film, Image as ImageIcon, Play, EyeOff } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useEventListener } from '@vueuse/core';
import { onBeforeRouteLeave } from 'vue-router';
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
  accountsReady: boolean;
  confirmDiscard: () => Promise<boolean>;
}>();

const emit = defineEmits<{
  saved: [draft: SocialPublishDraft];
}>();

const write = useWriteIntent();
const { t } = useI18n();
const queryClient = useQueryClient();

const commonText = ref('');
const selectedAccountIds = ref<string[]>([]);
const tikTokSelectionChanged = ref(false);
/** 仅在用户主动点击「预览视频」后记录对应 assetId，杜绝列表自动触发 206 拉流风暴。 */
const previewingVideoIds = ref<Set<string>>(new Set());

const initial = ref('');
const fingerprint = computed(() => JSON.stringify([commonText.value, selectedAccountIds.value, tikTokSelectionChanged.value]));
const dirty = computed(() => open.value && initial.value !== fingerprint.value);
function canLeave() {
  return !dirty.value || props.confirmDiscard();
}
async function closeDrawer() {
  if (!saveMutation.isPending.value && await canLeave()) open.value = false;
}
onBeforeRouteLeave(() => canLeave());
useEventListener(window, 'beforeunload', event => {
  if (dirty.value) {
    event.preventDefault();
    event.returnValue = true;
  }
});

const isEditMode = computed(() => Boolean(props.draft));

const drawerTitle = computed(() =>
  isEditMode.value ? t('social.drafts.drawerEditTitle') : t('social.drafts.drawerCreateTitle'),
);

const drawerDescription = computed(() =>
  isEditMode.value
    ? t('social.drafts.drawerEditDesc')
    : t('social.drafts.drawerCreateDesc'),
);

// The composer supplies only accounts that are connected and enabled for publishing.
const accountsById = computed(() => new Map(props.accounts.map(account => [account.id, account])));
const unavailableIds = computed(() => selectedAccountIds.value.filter(id => !accountsById.value.has(id)));
const audienceTarget = computed(() => tikTokIdentity(selectedAccountIds.value, accountsById.value));
watch(audienceTarget, (next, previous) => {
  if (open.value && next !== previous) tikTokSelectionChanged.value = true;
}, { flush: 'sync' });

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
    if (isOpen) {
      syncFromDraft();
      tikTokSelectionChanged.value = false;
      initial.value = fingerprint.value;
    } else previewingVideoIds.value = new Set();
  },
  { immediate: true },
);

function toggleAccount(accountId: string) {
  if (saveMutation.isPending.value || !props.accountsReady || !accountsById.value.has(accountId)) return;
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
    if (acc && ['facebook', 'instagram', 'tiktok', 'x', 'linkedin'].includes(acc.provider)) {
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

function draftOptions(draft?: SocialPublishDraft | null): Record<string, unknown> {
  const options = draft?.editorState.providerOptions;
  return options && typeof options === 'object' && !Array.isArray(options) ? { ...options } : {};
}
const resetAudience = computed(() => (tikTokSelectionChanged.value || !audienceTarget.value) &&
  tikTokPrivacy(draftOptions(props.draft)).some(value => value !== undefined));

// A quick edit cannot issue new evidence. Route changes to protected copy through the composer.
const protectedText = computed(() => Boolean(props.draft?.editorState.evidenceDraftId));
const saveMutation = useMutation({
  mutationFn: async () => {
    if (selectedAccountIds.value.length && (!props.accountsReady || unavailableIds.value.length)) {
      throw new Error(t('social.compose.validationNeedAccount'));
    }
    if (protectedText.value && commonText.value !== props.draft?.commonText) throw new Error(t('social.evidence.editInComposer'));
    const existingState = (props.draft?.editorState ?? {}) as Record<string, unknown>;
    const originalOptions = draftOptions(props.draft);
    const providerOptions = resetAudience.value ? withoutTikTokPrivacy(originalOptions) : originalOptions;
    const targetBeforeSave = audienceTarget.value;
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
        providerOptions,
        ...(commonText.value === props.draft?.commonText && typeof existingState.evidenceDraftId === 'string' && existingState.evidenceDraftId
          ? { evidenceDraftId: existingState.evidenceDraftId }
          : {}),
        targetAccountIds: [...selectedAccountIds.value],
        targetAccountSnapshots: buildSnapshots(),
      },
    };

    if (props.draft) {
      const { draftId, resourceVersion } = props.draft;
      const original = props.draft;
      const saved = await write(`social:draft:${draftId}`, { ...payload, expectedResourceVersion: resourceVersion },
        (body, key) => updateSocialDraft(draftId, body, key));
      const targets = saved.editorState.targetAccountIds;
      const savedPrivacy = tikTokPrivacy(draftOptions(saved));
      if (saved.draftId !== draftId || saved.commonText !== commonText.value.normalize('NFC') ||
          !Array.isArray(targets) || targets.length !== selectedAccountIds.value.length ||
          !selectedAccountIds.value.every(id => targets.includes(id)) ||
          targetBeforeSave !== audienceTarget.value ||
          tikTokPrivacy(providerOptions).some((value, index) => value !== savedPrivacy[index]) ||
          !sameCustomText(original.editorState.customText, saved.editorState.customText) ||
          !sameMediaSlots(original.assets, saved.assets) ||
          original.editorState.evidenceDraftId !== saved.editorState.evidenceDraftId) {
        void queryClient.invalidateQueries({ queryKey: ['social', 'drafts-query'] });
        throw new Error(t('social.copy.receiptMismatch'));
      }
      return saved;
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
  if (hasAccounts && (!props.accountsReady || unavailableIds.value.length)) return false;
  const hasAssets = (props.draft?.assets?.length ?? 0) > 0;
  return hasText || hasAccounts || hasAssets || !!Object.values(props.draft?.editorState.customText ?? {}).some(text => typeof text === 'string' && text.trim());
});
</script>

<template>
  <UiDrawer
    :open="open"
    @update:open="value => { if (!value) closeDrawer() }"
    :title="drawerTitle"
    :description="drawerDescription"
    size="lg"
  >
    <div class="space-y-5" :inert="saveMutation.isPending.value" data-gs="social-draft-drawer-body">
      <!-- 共用正文 -->
      <div class="space-y-1.5">
        <label class="block text-xs font-semibold text-ink-primary" for="social-draft-common-text">
          {{ t('social.drafts.commonTextLabel') }}
        </label>
        <textarea
          id="social-draft-common-text"
          v-model="commonText"
          :readonly="protectedText"
          rows="6"
          :placeholder="t('social.drafts.commonTextPlaceholder')"
          class="w-full resize-y rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm leading-relaxed text-ink-primary placeholder:text-ink-muted shadow-warm-sm transition-colors duration-150 focus-visible:border-brand-vivid focus-visible:outline-none"
        />
      </div>

      <p v-if="protectedText" class="text-xs text-ink-secondary">{{ t('social.evidence.editInComposer') }}</p>

      <section v-if="draft && Object.keys(draft.editorState.customText ?? {}).length" class="space-y-2 text-xs">
        <p class="text-ink-secondary">{{ t('social.copy.quickHint') }}</p>
        <div v-for="(text, provider) in draft.editorState.customText" :key="provider" class="gs-tray p-2">
          <strong>{{ providerLabel(String(provider)) }}</strong>
          <p class="whitespace-pre-wrap break-words">{{ (typeof text === 'string' && text.trim()) || t('social.copy.noText') }}</p>
        </div>
      </section>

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

        <p v-if="accountsReady && resetAudience" role="status" class="text-xs text-brass-ink">
          {{ t('social.targets.resetPrivacy') }}
        </p>
        <div v-if="accountsReady && unavailableIds.length" class="space-y-1 text-xs text-brass-ink">
          <p>{{ t('social.compose.invalidAccounts', { count: unavailableIds.length }) }}</p>
          <UiButton variant="outline" size="xs"
            @click="selectedAccountIds = selectedAccountIds.filter(id => accountsById.has(id))">
            {{ t('social.compose.removeInvalid') }}
          </UiButton>
        </div>
        <p v-if="!accountsReady" role="status" class="text-xs text-ink-secondary">{{ t('social.targets.unverified') }}</p>
        <div
          v-else-if="accounts.length === 0"
          class="gs-tray px-3.5 py-3 text-xs text-ink-secondary"
        >
          {{ t('social.compose.noAccountsDesc') }}
        </div>

        <div v-else class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <button
            v-for="acc in accounts"
            :key="acc.id"
            type="button"
            :disabled="saveMutation.isPending.value"
            class="flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-colors duration-150"
            :class="
              selectedAccountIds.includes(acc.id)
                ? 'border-brand-border bg-brand-tint/60 text-ink-primary'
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
            :key="[asset.scope, asset.provider, asset.position, asset.assetId].join('-')"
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
                    <UiBadge v-if="asset.scope === 'crop_source'" tone="neutral">{{ t('social.copy.source') }}</UiBadge>
                    <UiBadge v-else-if="asset.igCropped" tone="info">{{ t('social.copy.crop') }}</UiBadge>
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
                v-if="asset.scope !== 'crop_source' && asset.kind === 'video' && asset.available"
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
              v-if="asset.scope !== 'crop_source' && asset.kind === 'image' && asset.available"
              :src="getSocialDraftAssetPreviewUrl(draft.draftId, asset.assetId)"
              :alt="asset.fileName || asset.assetId"
              loading="lazy"
              decoding="async"
              class="max-h-44 rounded-sm border border-border-subtle object-contain"
            />

            <!-- 视频仅在用户主动点击后挂载，严禁 preload="auto" -->
            <div v-if="asset.scope !== 'crop_source' && asset.kind === 'video' && asset.available && previewingVideoIds.has(asset.assetId)">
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
      <UiButton variant="ghost" size="sm" :disabled="saveMutation.isPending.value" @click="closeDrawer">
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
