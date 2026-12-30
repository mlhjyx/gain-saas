<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SocialCustomText, SocialProvider } from '@/api/domains/social';
import { UiButton, UiDialog } from '@/components/ui';
import SocialPlatformIcon from './SocialPlatformIcon.vue';

const { t } = useI18n();
const props = defineProps<{ common: string; providers: SocialProvider[] }>();
const copies = defineModel<SocialCustomText>({ required: true });
const rows = computed(() => [...new Set([...props.providers, ...Object.keys(copies.value) as SocialProvider[]])]);
const removing = ref<SocialProvider>();
function setCopy(provider: SocialProvider, text: string) {
  copies.value = { ...copies.value, [provider]: text };
}
function restoreCommon() {
  if (!removing.value) return;
  const next = { ...copies.value };
  delete next[removing.value];
  copies.value = next;
  removing.value = undefined;
}
</script>

<template>
  <div v-if="rows.length" class="space-y-2 text-xs" data-gs="social-platform-copy">
    <p class="text-ink-secondary">{{ t('social.copy.hint') }}</p>
    <div v-for="provider in rows" :key="provider" class="space-y-1.5">
      <div class="flex flex-wrap items-center gap-2">
        <SocialPlatformIcon :provider="provider" />
        <strong>{{ t('social.providers.' + provider) }}</strong>
        <span v-if="!providers.includes(provider)" class="text-ink-muted">{{ t('social.copy.inactive') }}</span>
        <UiButton v-if="Object.hasOwn(copies, provider)" size="xs" variant="ghost" @click="removing = provider">
          {{ t('social.copy.restore') }}
        </UiButton>
        <UiButton v-else size="xs" variant="outline" @click="setCopy(provider, common)">{{ t('social.copy.customize') }}</UiButton>
      </div>
      <textarea v-if="Object.hasOwn(copies, provider)" :value="copies[provider]" rows="3"
        :aria-label="t('social.copy.customLabel', { provider: t('social.providers.' + provider) })"
        :placeholder="t('social.copy.empty')"
        class="w-full rounded-sm border border-border-default bg-surface p-2 text-sm text-ink-primary focus-visible:outline-2 focus-visible:outline-brand-vivid"
        @input="setCopy(provider, ($event.target as HTMLTextAreaElement).value)" />
    </div>
    <UiDialog v-if="removing" :open="true" :title="t('social.copy.restore')"
      :description="t('social.copy.restoreHint', { provider: t('social.providers.' + removing) })"
      @update:open="value => { if (!value) removing = undefined }">
      <p class="gs-tray whitespace-pre-wrap break-words p-3">{{ common.trim() || t('social.copy.noText') }}</p>
      <template #footer>
        <UiButton variant="outline" @click="removing = undefined">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="danger" @click="restoreCommon">{{ t('social.copy.restore') }}</UiButton>
      </template>
    </UiDialog>
  </div>
</template>
