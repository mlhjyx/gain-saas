import type { RouteRecordRaw } from 'vue-router';

import { LOGIN_PATH } from '@vben/constants';
import { preferences } from '@vben/preferences';

import { COMPANY_WELCOME_PATH } from '../company';

const BasicLayout = () => import('#/layouts/basic.vue');
const AuthPageLayout = () => import('#/layouts/auth.vue');
/** 全局404页面 */
const fallbackNotFoundRoute: RouteRecordRaw = {
  component: () => import('#/views/_core/fallback/not-found.vue'),
  meta: {
    hideInBreadcrumb: true,
    hideInMenu: true,
    hideInTab: true,
    title: '404',
  },
  name: 'FallbackNotFound',
  path: '/:path(.*)*',
};

/** 基本路由，这些路由是必须存在的 */
const coreRoutes: RouteRecordRaw[] = [
  /**
   * 根路由
   * 使用基础布局，作为所有页面的父级容器，子级就不必配置BasicLayout。
   * 此路由必须存在，且不应修改
   */
  {
    component: BasicLayout,
    meta: {
      hideInBreadcrumb: true,
      title: 'Root',
    },
    name: 'Root',
    path: '/',
    redirect: preferences.app.defaultHomePath,
    children: [],
  },
  {
    name: 'CompanyWelcome',
    path: COMPANY_WELCOME_PATH,
    component: () => import('#/views/_core/authentication/CompanyWelcome.vue'),
    meta: {
      hideInMenu: true,
      hideInTab: true,
      title: 'gainos.companyWelcome.title',
    },
  },
  {
    name: 'OpsConsole',
    path: '/ops',
    component: () => import('#/views/ops/index.vue'),
    meta: {
      hideInMenu: true,
      ignoreAccess: true,
      noBasicLayout: true,
      title: 'GainOS 运营台',
    },
  },
  {
    name: 'LegacyOnboarding',
    path: '/onboarding',
    redirect: (to) => ({
      hash: to.hash,
      path: '/workspace',
      query: { ...to.query, setup: '1' },
    }),
  },
  {
    component: AuthPageLayout,
    meta: {
      hideInTab: true,
      title: 'Authentication',
    },
    name: 'Authentication',
    path: '/auth',
    redirect: LOGIN_PATH,
    children: [
      {
        name: 'Login',
        path: 'login',
        component: () => import('#/views/_core/authentication/login.vue'),
        meta: {
          title: 'page.auth.login',
        },
      },
      { name: 'CodeLogin', path: 'code-login', redirect: LOGIN_PATH },
      { name: 'QrCodeLogin', path: 'qrcode-login', redirect: LOGIN_PATH },
      { name: 'ForgetPassword', path: 'forget-password', redirect: LOGIN_PATH },
      {
        name: 'Register',
        path: 'register',
        component: () => import('#/views/_core/authentication/register.vue'),
        meta: {
          title: 'page.auth.register',
        },
      },
    ],
  },
];

export { coreRoutes, fallbackNotFoundRoute };
