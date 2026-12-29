<script setup lang="ts">
import { History, Power, ShieldCheck } from '@lucide/vue';
import { useRoute } from 'vue-router';
import { canReadGovernance } from '../api/governance';
import PlatformAudit from './governance/PlatformAudit.vue';
import AgentControls from './governance/AgentControls.vue';
import PurgePanel from './governance/PurgePanel.vue';

const route = useRoute();
const sections = [
  { key: 'audit', title: '平台操作记录', icon: History },
  { key: 'agents', title: '应急开关', icon: Power },
  { key: 'purge', title: '企业数据清理', icon: ShieldCheck },
];
</script>

<template>
  <div v-if="canReadGovernance" class="stack governance" data-testid="platform-governance-view">
    <header class="panel pad stack">
      <div class="inline spread">
        <h1>审计日志与应急开关</h1>
        <span class="flag">平台超级管理员</span>
      </div>
      <nav class="actions" aria-label="平台治理">
        <RouterLink
          v-for="item in sections"
          :key="item.key"
          :to="'/governance/' + item.key"
          class="small-button"
          :aria-current="route.params.section === item.key ? 'page' : undefined"
          :data-testid="'governance-' + item.key"
        >
          <component :is="item.icon" :size="16" aria-hidden="true" />{{ item.title }}
        </RouterLink>
      </nav>
    </header>
    <PlatformAudit v-if="route.params.section === 'audit'" :key="route.fullPath" />
    <AgentControls v-else-if="route.params.section === 'agents'" :key="route.fullPath" />
    <PurgePanel v-else-if="route.params.section === 'purge'" :key="route.fullPath" />
  </div>
</template>

<style scoped>
.governance {
  min-width: 0;
  overflow-wrap: anywhere;
}
.governance h1 {
  font-size: 21px;
  line-height: 1.4;
  margin: 0;
}
.governance nav {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.governance nav a {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  text-decoration: none;
}
.governance [aria-current='page'] {
  color: var(--primary, #254bac);
  border-color: currentColor;
  background: #eff5ff;
}
</style>
