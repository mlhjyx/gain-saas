import { createRouter, createWebHashHistory } from 'vue-router';
import { resetDesk, inspect, rehearsal, restoreSession, saving, session } from './api/admin';
import Login from './views/Login.vue';

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/login', component: Login, meta: { title: '管理入口' } },
    { path: '/', component: () => import('./views/Overview.vue'), meta: { title: '工作台' } },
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
  if (to.meta.support && rehearsal) return '/';
  if (saving.value) return false;
  if (!session.value && to.path !== '/login') return '/login';
  if (session.value && to.path === '/login') return '/';
  return true;
});
export function reloadDesk() {
  const route = router.currentRoute.value;
  if (route.meta.support) return resetDesk();
  if (!rehearsal && session.value && route.path !== '/login') {
    void inspect(route.path.startsWith('/issues/') ? String(route.params.id).toLowerCase() : '');
  }
}
router.afterEach((to, _from, failure) => {
  if (failure) return;
  const domain = to.params.domain;
  if (to.meta.support) to.meta.title = ['people','rules'].includes(String(domain)) ? '客户详情'
    : ['acquisition','cases'].includes(String(domain)) ? '问题详情' : '工作台';
  document.title = String(to.meta.title) + ' · GainOS';
  reloadDesk();
});
