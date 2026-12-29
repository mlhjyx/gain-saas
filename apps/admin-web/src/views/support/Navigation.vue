<script setup lang="ts">
import { canReadOperations } from '../../api/operations';
import { canReadGovernance } from '../../api/governance';
import {
  Activity, Building2, ClipboardList, HardDrive, History, PanelsTopLeft, ReceiptText, ChartNoAxesCombined,
  Database, FileStack, LayoutDashboard, Search, ShieldCheck, Sparkles, Users, Wallet,
} from '@lucide/vue';
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { canManagePlatformWorkspaces, canReadCooperation, canReadProviderHealth, grants, intakeRole, scope } from '../../api/admin';
import { canList, directoryTitles, type Kind } from '../../api/directory';
import { canReadResources, resourcePath } from '../../api/resources';
import { platformWorkspaceListPath } from '../../api/workspace-ops';
import { allowed, consoleForDomain, consoles, domains, link, type ConsoleKey, type Domain } from '../../api/support';

defineProps<{ compact: boolean }>();
defineEmits<{ navigate: [] }>();

const consoleIcons: Record<ConsoleKey, typeof Users> = {
  customers: Users,
  ops: Database,
  quality: Sparkles,
  billing: Wallet,
  governance: ShieldCheck,
};
const route = useRoute();
const directoryIcons = {
  all: Search, company: Building2, user: Users, workspace: PanelsTopLeft, task: ChartNoAxesCombined,
  request: ReceiptText, case: ClipboardList, cost: Wallet, source: FileStack, database: HardDrive, backup: History,
};
const directoryGroups = [
  { title: '客户与开通', items: ['company', 'user', 'workspace'] },
  { title: '任务与财务', items: ['task', 'request', 'case', 'cost'] },
  { title: '资源与数据', items: ['source', 'database', 'backup'] },
] satisfies { title: string; items: Kind[] }[];
const visibleGroups = computed(() => directoryGroups.map(g => ({ ...g, items: g.items.filter(canList) }))
  .filter(g => g.items.length || (g.title === '客户与开通' && canManagePlatformWorkspaces.value)));
const visibleConsoles = computed(() => consoles.filter(item => allowed(item.key)));
const currentDomain = computed<Domain>(() => {
  if (route.meta.support) return String(route.params.domain ?? 'customers') as Domain;
  return 'desk';
});
const activeConsole = computed(() => {
  if (route.path.startsWith('/customers/') || route.path.startsWith('/issues/') || route.path === '/') return 'customers';
  return consoleForDomain(currentDomain.value);
});
</script>

<template>
  <nav class="sections" :class="{ rail: compact }" aria-label="业务导航">
    <div class="scroll">
      <RouterLink v-if="grants.length" class="overview-link" to="/platform" :class="{ chosen: route.meta.platform }" title="平台概览"
        aria-label="平台概览" data-testid="platform" @click="$emit('navigate')">
        <LayoutDashboard :size="18" /><span>平台概览</span>
      </RouterLink>
      <RouterLink v-if="intakeRole" to="/applications" :class="{ chosen: route.meta.intake }" title="企业核实"
        aria-label="企业核实" data-testid="applications" @click="$emit('navigate')">
        <ClipboardList :size="18" /><span>企业核实</span>
      </RouterLink>
      <RouterLink v-if="canReadCooperation" to="/cooperation-intents" :class="{ chosen: route.meta.platformCooperation }" title="合作意向"
        aria-label="合作意向" data-testid="platform-cooperation" @click="$emit('navigate')">
        <ReceiptText :size="18" /><span>合作意向</span>
      </RouterLink>
      <RouterLink v-if="canReadResources" :to="resourcePath" :class="{ chosen: route.meta.platformResources }"
        title="平台来源与渠道" aria-label="平台来源与渠道" data-testid="platform-resources" @click="$emit('navigate')">
        <Database :size="18" /><span>平台来源与渠道</span>
      </RouterLink>
      <RouterLink v-if="canReadOperations" to="/operations/overview" :class="{ chosen: route.meta.platformOperations }"
        title="平台运维与报表" aria-label="平台运维与报表" data-testid="platform-operations" @click="$emit('navigate')">
        <ChartNoAxesCombined :size="18" /><span>平台运维与报表</span>
      </RouterLink>
      <RouterLink v-if="canReadGovernance" to="/governance/audit" :class="{ chosen: route.meta.platformGovernance }"
        title="审计日志与应急开关" aria-label="审计日志与应急开关" data-testid="platform-governance" @click="$emit('navigate')">
        <ShieldCheck :size="18" /><span>审计日志与应急开关</span>
      </RouterLink>
      <RouterLink v-if="canReadProviderHealth" to="/provider-health" :class="{ chosen: route.meta.platformProviderHealth }" title="服务商健康"
        aria-label="服务商健康" data-testid="platform-provider-health" @click="$emit('navigate')">
        <Activity :size="18" /><span>服务商健康</span>
      </RouterLink>
      <template v-if="!scope && (grants.length || canManagePlatformWorkspaces)">
        <RouterLink v-if="grants.length" to="/directory/all" :class="{ chosen: route.params.kind === 'all' }" aria-label="全局搜索"
          title="全局搜索" data-testid="directory-all" @click="$emit('navigate')"><Search :size="18" /><span>全局搜索</span></RouterLink>
        <section v-for="group in visibleGroups" :key="group.title" class="directory-group">
          <small v-if="!compact">{{ group.title }}</small>
          <RouterLink v-for="key in group.items" :key="key" :to="'/directory/' + key" :data-testid="'directory-' + key"
            :class="{ chosen: route.params.kind === key }" :title="directoryTitles[key]" :aria-label="directoryTitles[key]" @click="$emit('navigate')">
            <component :is="directoryIcons[key]" :size="18" /><span>{{ directoryTitles[key] }}</span>
          </RouterLink>
          <RouterLink v-if="group.title === '客户与开通' && canManagePlatformWorkspaces" :to="platformWorkspaceListPath"
            :class="{ chosen: route.meta.platformWorkspaceOps }" title="空间状态与排查" aria-label="空间状态与排查"
            data-testid="platform-workspaces-link" @click="$emit('navigate')">
            <PanelsTopLeft :size="18" /><span>空间状态与排查</span>
          </RouterLink>
        </section>
      </template>
      <template v-else-if="scope">
        <RouterLink v-if="allowed('search')" class="lookup" :to="link('search')" data-testid="support-search"
          :title="domains.search" :aria-label="domains.search" :class="{ chosen: activeConsole === 'search' }" @click="$emit('navigate')">
          <Search :size="17" /><span>{{ domains.search }}</span>
        </RouterLink>
        <div class="links" data-testid="console-nav">
          <RouterLink v-for="item in visibleConsoles" :key="item.key" :data-testid="'go-' + item.key" :to="link(item.key)"
            :class="{ chosen: activeConsole === item.key }" :title="item.title" :aria-label="item.title" @click="$emit('navigate')">
            <component :is="consoleIcons[item.key]" :size="18" /><span>{{ item.title }}</span>
          </RouterLink>
        </div>
      </template>
    </div>
  </nav>
</template>

<style scoped>
.sections{display:flex;flex-direction:column;flex:1;min-height:0}
.scroll{flex:1;overflow-y:auto;padding:18px 12px;scrollbar-width:thin;scrollbar-color:#486077 transparent}
.sections a{display:flex;align-items:center;gap:12px;min-height:42px;padding:0 14px;color:#c8d5e4;border-radius:7px;cursor:pointer}
.sections a:focus-visible{outline:2px solid #72ded3;outline-offset:1px}
.sections svg{flex:none}
.sections .lookup{background:#ffffff0c;border:1px solid #ffffff18;min-height:36px;color:#bbcadd;font-size:13px;margin-bottom:20px}
.directory-group{border-top:1px solid #ffffff16;margin-top:12px;padding-top:10px}
.directory-group small{display:block;color:#90a6be;margin:2px 14px 6px}
.directory-group a{min-height:38px}
.overview-link{margin-bottom:5px}
.links{display:grid;gap:6px}
.sections a:hover{color:white;text-decoration:none;background:#ffffff10}
.sections a.chosen{background:#087c73;color:white;font-weight:600}
.rail a{justify-content:center;padding:0}
.rail span{display:none}
</style>
