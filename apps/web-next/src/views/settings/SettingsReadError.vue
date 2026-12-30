<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { UiButton } from '@/components/ui';

const { t } = useI18n();
defineProps<{ message?: string; busy?: boolean }>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <div role="alert" class="flex flex-wrap items-center justify-between gap-3 rounded-sm bg-cinnabar-bg px-4 py-3 text-sm text-cinnabar-ink">
    <span class="min-w-0 [overflow-wrap:anywhere]">{{ message || t('settings.common.loadFailed') }}</span>
    <UiButton variant="outline" size="xs" :loading="busy" @click="$emit('retry')">
      {{ t('common.retry') }}
    </UiButton>
  </div>
</template>
