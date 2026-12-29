<script setup lang="ts">
import { canReadOperations } from '../api/operations';
import { canReadGovernance } from '../api/governance';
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
    <nav v-if="canReadGovernance && workspaceId" class="actions" aria-label="空间历史与清理">
      <RouterLink class="small-button" data-testid="workspace-audit" :to="{path:'/governance/audit',query:{workspace:workspaceId}}">查空间记录</RouterLink>
      <RouterLink class="small-button" data-testid="workspace-purge" :to="{path:'/governance/purge',query:{workspace:workspaceId}}">核对清理资格与回执</RouterLink>
    </nav>
    <nav v-if="canReadOperations && workspaceId" class="actions" aria-label="企业运维与报表">
      <RouterLink class="small-button" data-testid="workspace-diagnostics" :to="{path:'/operations/diagnostics',query:{workspace:workspaceId}}">企业诊断</RouterLink>
      <RouterLink class="small-button" data-testid="workspace-recovery" :to="{path:'/operations/recovery',query:{workspace:workspaceId}}">失败与隔离记录</RouterLink>
      <RouterLink class="small-button" data-testid="workspace-campaigns" :to="{path:'/operations/campaigns',query:{workspace:workspaceId}}">战役归因与指标</RouterLink>
    </nav>
    <WorkspaceOpsPanel v-if="workspaceId" :workspace-id="workspaceId" platform-view />
    <section v-else class="panel blank" role="alert" data-testid="denied">
      <h2>工作空间编号无效</h2>
    </section>
  </template>
</template>
