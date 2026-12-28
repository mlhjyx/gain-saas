import { createRouter, createWebHashHistory } from 'vue-router';
import { canReadCooperation, grant, grants, intakeOnly, intakeRole, platformOnly, resetDesk, inspect, scope, switchScope, rehearsal, restoreSession, saving, session } from './api/admin';
import { directoryTitles, type Kind } from './api/directory';
import { domains, type Domain } from './api/support';
import Login from './views/Login.vue';

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/login', component: Login, meta: { title: '管理入口' } },
    { path: '/', component: () => import('./views/Overview.vue'), meta: { title: '工作台' } },
    { path: '/applications', component: () => import('./views/intake/Queue.vue'), meta: { title: '企业核实', intake: true } },
    { path: '/applications/:reference', component: () => import('./views/intake/Detail.vue'), meta: { title: '申请详情', intake: true } },
    { path: '/cooperation-intents', component: () => import('./views/CooperationIntents.vue'), meta: { title: '合作意向', platformCooperation: true } },
    { path: '/platform', component: () => import('./views/Directory.vue'), meta: { title: '平台概览', platform: true } },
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
  if ((to.meta.support || to.meta.directory || to.meta.platform || to.meta.platformCooperation) && rehearsal) return '/';
  if (to.meta.directory && !Object.hasOwn(directoryTitles, String(to.params.kind))) return '/';
  if (saving.value) return false;
  if (!session.value && to.path !== '/login') return '/login';
  if (to.meta.intake && !intakeRole.value) return '/';
  if (to.meta.platformCooperation && !canReadCooperation.value) return '/';
  if (intakeOnly.value && !to.meta.intake) return '/applications';
  if (platformOnly.value && !to.meta.platformCooperation) return '/cooperation-intents';
  if (!rehearsal && session.value && !grants.value.length && !to.meta.intake && !to.meta.platformCooperation) {
    return canReadCooperation.value ? '/cooperation-intents' : '/applications';
  }
  if (session.value && to.path === '/login') return '/';
  if (to.path === '/' && !rehearsal && !grant.value?.actions.includes('diagnose')) return '/platform';
  return true;
});
export function reloadDesk() {
  const route = router.currentRoute.value;
  if (route.meta.intake || route.meta.platformCooperation || route.meta.support || route.meta.directory || (!rehearsal && !scope.value) ||
      (!rehearsal && route.path.startsWith('/customers/') && !grant.value?.actions.includes('diagnose'))) return resetDesk();
  if (!rehearsal && session.value && route.path !== '/login') {
    void inspect(route.path.startsWith('/issues/') ? String(route.params.id).toLowerCase() : '');
  }
}
router.afterEach((to, _from, failure) => {
  if (failure) return;
  if ((to.meta.intake || to.meta.platformCooperation || to.meta.directory || to.meta.platform) && scope.value) switchScope('');
  if (to.meta.directory) {
    to.meta.title = directoryTitles[String(to.params.kind) as Kind];
  }
  const domain = String(to.params.domain) as Domain;
  if (to.meta.support) to.meta.title = Object.hasOwn(domains, domain) ? domains[domain] : '工作台';
  document.title = String(to.meta.title) + ' · GainOS';
  reloadDesk();
});
