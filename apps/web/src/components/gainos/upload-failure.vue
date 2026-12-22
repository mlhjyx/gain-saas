<script setup lang="ts">
import type { UploadQueueItem } from '#/stores/upload-queue';

import { computed, ref, watch } from 'vue';

import { Button } from 'ant-design-vue';

import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { $t } from '#/locales';
import { useUploadQueueStore } from '#/stores/upload-queue';
import { copyText } from '#/utils/clipboard';

const props = defineProps<{ item: UploadQueueItem; readOnly?: boolean }>();
const queue = useUploadQueueStore();
const { can, isAdmin } = useWorkspaceAccess();
const copyState = ref<'copied' | 'failed' | null>(null);
watch(() => props.item.requestId, () => { copyState.value = null; });

const canRetry = computed(() => {
  const item = props.item;
  if (props.readOnly || item.errorKind === 'ACCESS' || [
    'SELLER_DOCUMENT_ALREADY_COMMITTED',
    'SELLER_DOCUMENT_OPERATION_CONFLICT',
    'SELLER_DOCUMENT_RESERVATION_EXPIRED',
  ].includes(item.errorCode ?? '')) return false;
  return item.errorKind === 'PARSE_FAILED'
    ? isAdmin.value && can('company.materials.manage')
    : can('company.materials.upload');
});

const summary = computed(() => {
  const item = props.item;
  if (item.errorKind === 'ACCESS') return $t('gainosOb.uploadQueue.errAccess');
  switch (item.errorCode) {
    case 'SELLER_DOCUMENT_QUOTA_EXCEEDED':
      return $t(`gainosOb.uploadQueue.quota.${item.quotaDimension ?? 'unknown'}`);
    case 'SELLER_DOCUMENT_OPERATION_CONFLICT':
    case 'SELLER_DOCUMENT_RESERVATION_EXPIRED':
      return $t('gainosOb.uploadQueue.errReselect');
    case 'SELLER_DOCUMENT_ALREADY_COMMITTED':
      return $t('gainosOb.uploadQueue.errAlreadySubmitted');
  }
  if (item.errorTitle) return [item.errorTitle, item.errorNext].filter(Boolean).join(' ');
  const kind = item.errorKind === 'NETWORK' ? 'Network' : item.errorKind === 'PARSE_FAILED' ? 'ParseFailed' : 'Generic';
  return [$t(`gainosOb.uploadQueue.err${kind}Title`), $t(`gainosOb.uploadQueue.err${kind}Next`)].join(' ');
});

async function copyRequestId() {
  const id = props.item.requestId;
  if (!id) return;
  try {
    await copyText(id);
    if (props.item.requestId === id) copyState.value = 'copied';
  } catch {
    if (props.item.requestId === id) copyState.value = 'failed';
  }
}
</script>

<template>
  <div class="upload-failure" data-gs="upload-failure" role="status">
    <div>{{ summary }}</div>
    <div v-if="item.requestId" class="upload-failure__reference">
      {{ $t('gainosOb.uploadQueue.requestId') }}
      <code>{{ item.requestId }}</code>
    </div>
    <div class="upload-failure__actions">
      <Button v-if="item.requestId" size="small" data-gs="copy-upload-request" @click="copyRequestId">
        {{ $t(copyState === 'copied' ? 'gainosOb.uploadQueue.copied' : 'gainosOb.uploadQueue.copyRequest') }}
      </Button>
      <Button
        v-if="canRetry"
        size="small"
        data-gs="retry-upload"
        @click="item.status === 'interrupted' ? queue.resumeTask(item.id) : queue.retryTask(item.id)"
      >
        {{ $t(item.status === 'interrupted' ? 'gainosOb.uploadQueue.actionResumeInterrupted' : 'gainosOb.uploadQueue.actionRetry') }}
      </Button>
    </div>
    <div v-if="copyState === 'failed'">{{ $t('gainosOb.uploadQueue.copyManually') }}</div>
  </div>
</template>

<style scoped>
.upload-failure {
  display: grid;
  gap: 6px;
  min-width: 0;
  color: var(--gs-fg-1);
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.upload-failure__reference code { user-select: all; }
.upload-failure__actions { display: flex; flex-wrap: wrap; gap: 6px; }
.upload-failure__actions:empty { display: none; }
</style>
