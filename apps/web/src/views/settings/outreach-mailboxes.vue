<script lang="ts" setup>
import { onMounted, ref } from 'vue';

import { Button } from 'ant-design-vue';

import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import SettingsShell from '#/components/gainos/settings-shell.vue';
import { $t } from '#/locales';
import ByoMailboxPanel from '#/views/outreach/ByoMailboxPanel.vue';
import OutreachFooterSettingsPanel from '#/views/outreach/OutreachFooterSettingsPanel.vue';

defineOptions({ name: 'SettingsOutreachMailboxes' });

const { isAdmin, ensureLoaded, loaded, workspaceId } = useWorkspaceAccess();
const retrying = ref(false);
async function loadWorkspace() {
  if (retrying.value) return;
  retrying.value = true;
  try {
    await ensureLoaded();
  } finally {
    retrying.value = false;
  }
}
onMounted(loadWorkspace);
</script>

<template>
  <SettingsShell
    :subtitle="$t('outreach-byo.pageSubtitle')"
    :title="$t('outreach-byo.pageTitle')"
  >
    <ByoMailboxPanel v-if="workspaceId" :key="workspaceId" :is-admin="isAdmin" />
    <div v-else-if="loaded" class="flex items-center gap-3" role="alert">
      {{ $t('outreach-byo.workspaceUnavailable') }}
      <Button data-gs="byo-context-retry" :loading="retrying" @click="loadWorkspace">
        {{ $t('outreach-byo.refresh') }}
      </Button>
    </div>
    <div v-if="workspaceId" :key="workspaceId + '-footer'" class="mt-4">
      <OutreachFooterSettingsPanel :is-admin="isAdmin" />
    </div>
  </SettingsShell>
</template>
