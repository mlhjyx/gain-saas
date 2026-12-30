<script setup lang="ts">
import { computed, ref, shallowReactive, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQueryClient } from '@tanstack/vue-query';
import { queryKeys } from '@/api/query-keys';
import { httpPost } from '@/api/http';
import { EntityAvatar, type ChannelName } from '@/assets/brand';
import { UiButton, UiDialog, toast } from '@/components/ui';
import { SHORTCUT_KEYS, useShortcut } from '@/composables/useShortcuts';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { isBoundContactAvatar, type ContactAvatarRef } from '@/domains/customers/contact-avatar';
import { useSessionStore } from '@/stores/session';

const props = defineProps<{
  person?: ContactAvatarRef | null;
  expectedId?: string;
  fallback: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  badgeChannel?: ChannelName;
  reportable?: boolean;
  companyId?: string;
}>();
const { t } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const client = props.reportable ? useQueryClient() : undefined;
const write = props.reportable ? useWriteIntent() : undefined;
// Detached on session change. Hiding one version does not suppress a later replacement.
const rejected = session.sessionResource('rejected-contact-avatars', () => shallowReactive(new Set<string>()));
const authorized = computed(() => session.sessionGeneration === generation && session.isAdmin && !!session.workspaceId);
const identity = computed(() =>
  authorized.value && isBoundContactAvatar(props.person, props.expectedId) ? props.person : undefined,
);
const src = computed(() => {
  const path = identity.value?.avatarUrl?.toLowerCase();
  return path && !rejected.has(path) ? path : undefined;
});
const loaded = ref('');
const confirmOpen = ref(false);
const submitting = ref(false);
// The window shortcut listener runs before Reka's dialog dismissal.
if (props.reportable) {
  useShortcut(SHORTCUT_KEYS.CLOSE_OVERLAY, () => { confirmOpen.value = false; }, {
    enabled: confirmOpen,
    priority: 20, // Above the customer drawer (10), below the command palette (30).
  });
}
watch([src, () => props.reportable], () => {
  loaded.value = '';
  confirmOpen.value = false;
}, { flush: 'sync' });

async function reject() {
  const path = src.value;
  const company = props.companyId;
  if (!path || !write || !props.reportable || !confirmOpen.value || path !== loaded.value || submitting.value) return;
  submitting.value = true;
  try {
    const result = await write(path, {}, (body, key) =>
      httpPost<{ changed: boolean }>(path + '/reject', body, { idempotencyKey: key, noStore: true }));
    if (typeof result?.changed !== 'boolean') throw new Error('Invalid avatar receipt');
    if (authorized.value && src.value === path) toast.success(t('workbench.detail.photoHidden'));
    rejected.add(path);
    if (company && authorized.value) {
      void client?.invalidateQueries({ queryKey: queryKeys.customers.canonicalDetail(company), refetchType: 'none' });
    }
  } catch {
    if (authorized.value && src.value === path) toast.error(t('workbench.detail.hidePhotoFailure'));
  } finally {
    submitting.value = false;
    if (src.value === path) confirmOpen.value = false;
  }
}
</script>

<template>
  <EntityAvatar :key="src" kind="person" :name="identity?.fullName ?? fallback"
    :size="size" :badge-channel="badgeChannel" :src="src" @image-loaded="loaded = $event" />
  <template v-if="reportable && src && src === loaded">
    <UiButton size="xs" variant="ghost" class="px-1 text-xs text-ink-secondary" :disabled="submitting" data-gs="report-contact-avatar" @click="confirmOpen = true">
      {{ t('workbench.detail.reportPhoto') }}
    </UiButton>
    <UiDialog v-model:open="confirmOpen" :title="t('workbench.detail.reportPhotoTitle')" :description="t('workbench.detail.reportPhotoHint')">
      <div class="flex min-w-0 items-center gap-3">
        <EntityAvatar kind="person" size="lg" :name="identity?.fullName ?? fallback" :src="src" />
        <strong class="min-w-0 text-sm [overflow-wrap:anywhere]">{{ identity?.fullName }}</strong>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="submitting" @click="confirmOpen = false">
          {{ t('workbench.common.cancel') }}
        </UiButton>
        <UiButton variant="danger" size="sm" :loading="submitting" data-gs="reject-contact-avatar" @click="reject">
          {{ t('workbench.detail.hidePhoto') }}
        </UiButton>
      </template>
    </UiDialog>
  </template>
</template>
