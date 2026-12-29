<script setup lang="ts">
import { ArrowLeft } from '@lucide/vue';
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { canManagePlatformWorkspaces } from '../api/admin';
import { isId } from '../api/desk';
import { platformWorkspaceListPath } from '../api/workspace-ops';
import WorkspaceOpsPanel from './WorkspaceOpsPanel.vue';

const route = useRoute();
const workspaceId = computed(() => isId(route.params.id) ? route.params.id.toLowerCase() : '');
</script>

<template>
  <template v-if="canManagePlatformWorkspaces">
    <RouterLink class="back" :to="platformWorkspaceListPath" data-testid="platform-workspace-back"><ArrowLeft :size="16" />返回空间列表</RouterLink>
    <WorkspaceOpsPanel v-if="workspaceId" :workspace-id="workspaceId" platform-view />
    <section v-else class="panel blank" role="alert" data-testid="denied">
      <h2>工作空间编号无效</h2>
    </section>
  </template>
</template>
