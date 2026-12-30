<script setup lang="ts">
import { FileImage, Play } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SocialChannelAccount } from '@/api/domains/social';
import { EntityAvatar } from '@/assets/brand';
import { UiButton } from '@/components/ui';
import type { ComposeAssetItem, PlatformMedia } from '@/domains/social/post-options';
import SocialPlatformIcon from './SocialPlatformIcon.vue';

const props = defineProps<{
  accounts: SocialChannelAccount[];
  plans: PlatformMedia[];
  shared: ComposeAssetItem[];
  text: string;
  audience?: string;
}>();
const emit = defineEmits<{ preview: [asset: ComposeAssetItem] }>();
const { t } = useI18n();
const selected = ref('');
const account = computed(() => props.accounts.find(item => item.id === selected.value) ?? props.accounts[0]);
const plan = computed(() => props.plans.find(item => item.provider === account.value?.provider));
// Use the same resolved values as confirmation and submission. Empty platform overrides are deliberate.
const copy = computed(() => plan.value?.text ?? props.text);
const assets = computed(() => plan.value?.assets ?? props.shared);
const failures = ref(new Set<string>());
watch(() => assets.value.map(asset => asset.previewUrl).join('\n'), () => failures.value.clear());
</script>

<template>
  <aside
    class="min-w-0 space-y-3"
    data-gs="social-post-preview"
    :aria-label="t('social.compose.livePreview')"
  >
    <header class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="font-display text-sm font-semibold text-ink-primary">{{ t('social.compose.livePreview') }}</h2>
      <span class="rounded-full border border-border-subtle bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
        {{ account ? t('social.providers.' + account.provider) : t('social.drafts.commonTextLabel') }}
      </span>
    </header>

    <div v-if="accounts.length > 1" class="space-y-1.5">
      <p class="text-[11px] text-ink-muted">{{ t('social.preview.switchHint') }}</p>
      <div class="flex flex-wrap gap-1.5">
        <UiButton
          v-for="item in accounts"
          :key="item.id"
          :aria-pressed="item.id === account?.id"
          :variant="item.id === account?.id ? 'secondary' : 'ghost'"
          size="xs"
          class="max-w-full"
          :title="item.displayName + ' · ' + (item.externalIdentifier || t('social.providers.' + item.provider))"
          @click="selected = item.id"
        >
          <SocialPlatformIcon :provider="item.provider" />
          <span class="truncate">{{ item.displayName }}</span>
        </UiButton>
      </div>
    </div>

    <article class="overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-warm-sm">
      <header v-if="account" class="flex items-center gap-3 border-b border-border-subtle/70 px-4 py-3.5">
        <EntityAvatar kind="company" :name="account.displayName" />
        <div class="min-w-0 flex-1">
          <h3 class="break-words text-sm font-semibold text-ink-primary">{{ account.displayName }}</h3>
          <p class="mt-0.5 break-words text-xs text-ink-muted">
            {{ account.provider === 'linkedin' ? t('social.targets.linkedinPage') : t('social.providers.' + account.provider) }}
            <template v-if="accounts.length > 1 && account.externalIdentifier"> · {{ account.externalIdentifier }}</template>
            <template v-if="account.provider === 'tiktok' && audience"> · {{ audience }}</template>
          </p>
        </div>
        <SocialPlatformIcon :provider="account.provider" :size="20" />
      </header>
      <p v-else class="border-b border-border-subtle/70 px-4 py-3 text-xs text-ink-muted">
        {{ t('social.preview.noAccount') }}
      </p>

      <p
        v-if="copy"
        dir="auto"
        data-gs="social-preview-text"
        class="max-h-72 overflow-auto px-4 py-3.5 text-sm leading-relaxed whitespace-pre-wrap text-ink-primary [overflow-wrap:anywhere]"
      >{{ copy }}</p>
      <p v-else class="px-4 py-4 text-xs leading-relaxed text-ink-muted">
        {{ t(assets.length || plan?.customText ? 'social.copy.noText' : 'social.preview.empty') }}
      </p>

      <ol v-if="assets.length" class="grid gap-0.5 bg-surface-subtle" :class="assets.length > 1 ? 'grid-cols-2' : 'grid-cols-1'">
        <li
          v-for="(asset, index) in assets"
          :key="asset.assetId + ':' + index"
          class="flex min-w-0 items-center justify-center bg-surface-subtle/50"
        >
          <img
            v-if="asset.kind === 'image' && !asset.unavailable && asset.previewUrl && !failures.has(asset.assetId)"
            :src="asset.previewUrl"
            :alt="asset.fileName"
            :width="asset.width || undefined"
            :height="asset.height || undefined"
            decoding="async"
            loading="lazy"
            class="w-full object-contain"
            :class="assets.length > 1 ? 'aspect-square' : 'max-h-[21rem]'"
            @error="failures.add(asset.assetId)"
          />
          <div v-else class="flex min-h-32 min-w-0 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-ink-secondary">
            <UiButton
              v-if="asset.kind === 'video' && asset.previewUrl && !asset.unavailable"
              variant="outline"
              size="xs"
              @click="emit('preview', asset)"
            >
              <Play class="size-3.5" />
              {{ t('social.compose.previewVideoBtn') }}
            </UiButton>
            <template v-else>
              <FileImage class="size-6 text-ink-muted" />
              {{ t(asset.unavailable ? 'social.compose.unavailableMedia' : 'social.preview.unavailable') }}
            </template>
            <span class="max-w-full break-all">{{ asset.fileName }}</span>
          </div>
        </li>
      </ol>

      <footer
        v-if="plan"
        class="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border-subtle bg-surface-subtle/35 px-4 py-2.5 text-[11px] text-ink-secondary"
      >
        <span>{{ t(plan.customText ? 'social.copy.custom' : 'social.drafts.commonTextLabel') }}</span>
        <span v-if="plan.assets.length">{{ t('social.drafts.assetsCount', { count: plan.assets.length }) }}</span>
        <span v-if="!plan.supported" class="font-medium text-cinnabar-ink">{{ t('social.delivery.unsupported') }}</span>
        <span v-else-if="plan.textOnly">{{ t('social.history.contentTypeText') }}</span>
      </footer>
    </article>

    <p v-if="account" class="text-[11px] leading-relaxed text-ink-muted">{{ t('social.preview.note') }}</p>
  </aside>
</template>
