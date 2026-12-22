import { createRouter, createWebHashHistory } from 'vue-router';
import { restoreSession, session } from './api/admin';
import Login from './views/Login.vue';

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/login', component: Login, meta: { title: '管理入口' } },
    { path: '/', component: () => import('./views/Overview.vue'), meta: { title: '工作台' } },
    { path: '/customers/:id', component: () => import('./views/Customer.vue'), meta: { title: '客户详情' } },
    { path: '/issues/:id', component: () => import('./views/Diagnosis.vue'), meta: { title: '问题详情' } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
  scrollBehavior: () => ({ top: 0 }),
});
const restored = restoreSession();
router.beforeEach(async to => {
  await restored;
  if (!session.value && to.path !== '/login') return '/login';
  if (session.value && to.path === '/login') return '/';
  return true;
});
router.afterEach(to => { document.title = String(to.meta.title) + ' · GainOS'; });
