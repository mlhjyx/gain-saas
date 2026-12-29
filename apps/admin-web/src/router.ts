import { canReadOperations } from './api/operations';
import { canReadGovernance } from './api/governance';
import { createRouter, createWebHashHistory } from 'vue-router';
import {
  canManagePlatformWorkspaces, canReadCooperation, canReadProviderHealth, grant, grants, intakeOnly, intakeRole, platformOnly,
  resetDesk, inspect, scope, switchScope, rehearsal, restoreSession, saving, session,
} from './api/admin';
import { directoryTitles, type Kind } from './api/directory';
import { domains, type Domain } from './api/support';
import { platformWorkspaceListPath } from './api/workspace-ops';
import { canReadResources } from './api/resources';
import Login from './views/Login.vue';

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/login', component: Login, meta: { title: '管理入口' } },
    { path: '/', component: () => import('./views/Overview.vue'), meta: { title: '工作台' } },
    { path: '/applications', component: () => import('./views/intake/Queue.vue'), meta: { title: '企业核实', intake: true } },
    { path: '/applications/:reference', component: () => import('./views/intake/Detail.vue'), meta: { title: '申请详情', intake: true } },
    { path: '/cooperation-intents', component: () => import('./views/CooperationIntents.vue'), meta: { title: '合作意向', platformCooperation: true } },
    { path: '/operations', redirect: '/operations/overview' },
    { path: '/operations/:section(overview|directory|reports|diagnostics|campaigns|recovery)', component: () => import('./views/PlatformOperations.vue'),
      meta: { title: '平台运维与报表', platformOperations: true } },
    { path: '/governance', redirect: '/governance/audit' },
    { path: '/governance/:section(audit|agents|purge)', component: () => import('./views/PlatformGovernance.vue'),
      meta: { title: '审计日志与应急开关', platformGovernance: true } },
    { path: '/resources', redirect: '/resources/providers' },
    { path: '/resources/:section(providers|sources|channels|schedules|runtime)', component: () => import('./views/PlatformResources.vue'),
      meta: { title: '数据源与渠道运维', platformResources: true } },
    { path: '/provider-health', component: () => import('./views/ProviderHealth.vue'), meta: { title: '服务商健康', platformProviderHealth: true } },
    { path: '/platform', component: () => import('./views/Directory.vue'), meta: { title: '平台概览', platform: true } },
    { path: platformWorkspaceListPath, component: () => import('./views/PlatformWorkspaces.vue'), meta: { title: '空间状态与排查', platformWorkspaceOps: true } },
    { path: '/customers/:id/workspace', component: () => import('./views/PlatformWorkspaceDetail.vue'), meta: { title: '空间状态与排查', platformWorkspaceOps: true } },
    { path: '/directory/:kind', component: () => import('./views/Directory.vue'), meta: { directory: true } },
    { path: '/customers/:id', component: () => import('./views/Customer.vue'), meta: { title: '客户详情' } },
    { path: '/issues/:id', component: () => import('./views/Diagnosis.vue'), meta: { title: '问题详情' } },
    { path: '/support/:workspace/:domain/:id?', component: () => import('./views/support/Support.vue'), meta: { title: '工作台', support: true } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
  scrollBehavior: () => ({ top: 0 }),
});
const restored = restoreSession();
router.beforeEach(async to => {
  await restored;
  if ((to.meta.support || to.meta.directory || to.meta.platform || to.meta.platformCooperation || to.meta.platformGovernance || to.meta.platformOperations || to.meta.platformResources || to.meta.platformProviderHealth || to.meta.platformWorkspaceOps) && rehearsal) return '/';
  if (to.meta.directory && !Object.hasOwn(directoryTitles, String(to.params.kind))) return '/';
  if (saving.value) return false;
  if (!session.value && to.path !== '/login') return '/login';
  if (to.meta.intake && !intakeRole.value) return '/';
  if (to.meta.platformCooperation && !canReadCooperation.value) return '/';
  if (to.meta.platformOperations && !canReadOperations.value) return '/';
  if (to.meta.platformGovernance && !canReadGovernance.value) return '/';
  if (to.meta.platformResources && !canReadResources.value) return '/';
  if (to.meta.platformProviderHealth && !canReadProviderHealth.value) return '/';
  if (to.meta.platformWorkspaceOps && !canManagePlatformWorkspaces.value) return '/';
  const isPlatformPage = Boolean(to.meta.platformCooperation || to.meta.platformGovernance || to.meta.platformOperations || to.meta.platformResources || to.meta.platformProviderHealth || to.meta.platformWorkspaceOps);
  const platformHome = canManagePlatformWorkspaces.value ? platformWorkspaceListPath
    : canReadCooperation.value ? '/cooperation-intents' : '/provider-health';
  if (intakeOnly.value && !to.meta.intake) return '/applications';
  if (platformOnly.value && !isPlatformPage) return platformHome;
  if (!rehearsal && session.value && !grants.value.length && !to.meta.intake && !isPlatformPage) {
    return (canManagePlatformWorkspaces.value || canReadCooperation.value || canReadProviderHealth.value) ? platformHome : '/applications';
  }
  if (session.value && to.path === '/login') return '/';
  if (to.path === '/' && !rehearsal && !grant.value?.actions.includes('diagnose')) return '/platform';
  return true;
});
export function reloadDesk() {
  const route = router.currentRoute.value;
  if (route.meta.intake || route.meta.platformCooperation || route.meta.platformGovernance || route.meta.platformOperations || route.meta.platformResources || route.meta.platformProviderHealth || route.meta.platformWorkspaceOps || route.meta.support || route.meta.directory || (!rehearsal && !scope.value) ||
      (!rehearsal && route.path.startsWith('/customers/') && !grant.value?.actions.includes('diagnose'))) return resetDesk();
  if (!rehearsal && session.value && route.path !== '/login') {
    void inspect(route.path.startsWith('/issues/') ? String(route.params.id).toLowerCase() : '');
  }
}
router.afterEach((to, _from, failure) => {
  if (failure) return;
  if ((to.meta.intake || to.meta.platformCooperation || to.meta.platformGovernance || to.meta.platformOperations || to.meta.platformResources || to.meta.platformProviderHealth || to.meta.platformWorkspaceOps || to.meta.directory || to.meta.platform) && scope.value) switchScope('');
  if (to.meta.directory) {
    to.meta.title = directoryTitles[String(to.params.kind) as Kind];
  }
  const domain = String(to.params.domain) as Domain;
  if (to.meta.support) to.meta.title = Object.hasOwn(domains, domain) ? domains[domain] : '工作台';
  document.title = String(to.meta.title) + ' · GainOS';
  reloadDesk();
});
