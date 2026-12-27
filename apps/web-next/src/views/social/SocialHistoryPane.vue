<script setup lang="ts">
import SocialPlatformIcon from './SocialPlatformIcon.vue';
import { useI18n } from 'vue-i18n';
import type { SocialPublishTaskItem } from '@/api/domains/social';
import { ref } from 'vue';
import { UiButton, UiDialog } from '@/components/ui';
import { canUndoManualDelete, isRemoteDeletable } from '@/domains/social/publish-guards';

defineProps<{ task: SocialPublishTaskItem; canManage: boolean; deleted: boolean; busy: boolean }>();
const emit = defineEmits<{ delete: []; undo: [] }>();
const undoOpen = ref(false);
const { t } = useI18n();
</script>

<template>
  <UiButton v-if="!deleted && isRemoteDeletable(task, canManage)" variant="ghost" size="xs"
    class="text-cinnabar-ink" :disabled="busy" @click="emit('delete')">
    {{ t('social.history.deletePostBtn') }}
  </UiButton>
  <UiButton v-if="canUndoManualDelete(task, canManage, deleted)" variant="ghost" size="xs"
    :disabled="busy" @click="undoOpen = true">
    {{ t('social.history.unmarkManualDeletedBtn') }}
  </UiButton>
  <UiDialog v-if="undoOpen" v-model:open="undoOpen" :title="t('social.history.unmarkManualDeletedBtn')"
    :description="t('common.undoPlatform', { platform: task.provider })">
    <div class="flex items-center gap-2 text-sm font-medium text-ink-primary">
      <SocialPlatformIcon :provider="task.provider" /> {{ task.provider }}
    </div>
    <template #footer>
      <UiButton variant="outline" @click="undoOpen = false">{{ t('common.cancel') }}</UiButton>
      <UiButton :disabled="busy || !canUndoManualDelete(task, canManage, deleted)" @click="undoOpen = false; emit('undo')">
        {{ t('common.confirm') }}
      </UiButton>
    </template>
  </UiDialog>
</template>
