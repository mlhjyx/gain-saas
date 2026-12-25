import type { RouteLocationNormalized, Router } from 'vue-router';

import { LOGIN_PATH } from '@vben/constants';
import { preferences } from '@vben/preferences';
import { useAccessStore, useUserStore } from '@vben/stores';
import { startProgress, stopProgress } from '@vben/utils';

import { accessRoutes, coreRouteNames } from '#/router/routes';
import { useAuthStore } from '#/store';

import { generateAccess } from './access';
import { COMPANY_WELCOME_PATH } from './company';
import { observeLongTasks, recordIncident, showNavigationFailure } from './navigation-health';

/**
 * 通用守卫配置
 * @param router
 */
function setupCommonGuard(router: Router) {
  // 记录已经加载的页面
  const loadedPaths = new Set<string>();

  let active: RouteLocationNormalized | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const preloadErrors = new WeakSet<object>();
  const chainRoot = (location: RouteLocationNormalized) => location.redirectedFrom ?? location;
  window.addEventListener('vite:preloadError', (event) => {
    const { payload } = event as Event & { payload: unknown };
    if (payload && typeof payload === 'object') preloadErrors.add(payload);
    // Let Vite reject the import so Vue Router can finish the failed navigation.
  });
  observeLongTasks(router);

  function finish() {
    clearTimeout(timer);
    active = undefined;
    if (preferences.transition.progress) void stopProgress().catch(() => {});
  }

  router.beforeEach((to) => {
    clearTimeout(timer);
    active = to;
    to.meta.loaded = loadedPaths.has(to.path);
    if (!to.meta.loaded && preferences.transition.progress) void startProgress().catch(() => {});
    timer = setTimeout(() => {
      if (active !== to) return;
      if (preferences.transition.progress) void stopProgress().catch(() => {});
      recordIncident('slow-navigation', to.name);
      showNavigationFailure('slow-navigation');
    }, 15_000);
    return true;
  });

  router.afterEach((to, _from, failure) => {
    if (!failure) loadedPaths.add(to.path);
    if (active && chainRoot(active) === chainRoot(to)) finish();
  });

  router.onError((error, to) => {
    // Late errors from a superseded import must not stop the next navigation.
    if (!active || chainRoot(active) !== chainRoot(to)) return;
    finish();
    const kind = preloadErrors.has(error) ? 'asset' : 'navigation';
    recordIncident(kind, to.name);
    showNavigationFailure(kind);
  });
}

/**
 * 权限访问守卫配置
 * @param router
 */
function setupAccessGuard(router: Router) {
  router.beforeEach(async (to, from) => {
    const accessStore = useAccessStore();
    const userStore = useUserStore();
    const authStore = useAuthStore();

    // The company landing page is static to keep BasicLayout and its business
    // requests out of the activation flow. It still requires a customer session.
    const welcome = to.name === 'CompanyWelcome';
    const login = to.name === 'Login';
    if (coreRouteNames.includes(to.name as string) && !welcome && !login) return true;
    if (login && !accessStore.accessToken) return true;

    // accessToken 检查
    if (!accessStore.accessToken) {
      // 明确声明忽略权限访问权限，则可以访问
      if (to.meta.ignoreAccess) {
        return true;
      }

      // 没有访问权限，跳转登录页面
      if (to.fullPath !== LOGIN_PATH) {
        return {
          path: LOGIN_PATH,
          // 如不需要，直接删除 query
          query:
            to.fullPath === preferences.app.defaultHomePath
              ? {}
              : { redirect: encodeURIComponent(to.fullPath) },
          // 携带当前跳转的页面，登录后重新跳转该页面
          replace: true,
        };
      }
      return to;
    }

    // Check the session before following a saved redirect or generating menus.
    const userInfo = userStore.userInfo || (await authStore.fetchUserInfo());
    if (userInfo.homePath === COMPANY_WELCOME_PATH) {
      return to.fullPath === COMPANY_WELCOME_PATH
        ? true
        : { path: COMPANY_WELCOME_PATH, replace: true };
    }
    if (welcome) return { path: userInfo.homePath || preferences.app.defaultHomePath, replace: true };
    if (login) {
      return decodeURIComponent(
        (to.query?.redirect as string) || userInfo.homePath || preferences.app.defaultHomePath,
      );
    }

    // 是否已经生成过动态路由
    if (accessStore.isAccessChecked) {
      return true;
    }

    // 生成路由表
    // 当前登录用户拥有的角色标识列表
    const userRoles = userInfo.roles ?? [];

    // 生成菜单和路由
    const { accessibleMenus, accessibleRoutes } = await generateAccess({
      roles: userRoles,
      router,
      // 则会在菜单中显示，但是访问会被重定向到403
      routes: accessRoutes,
    });

    // 保存菜单信息和路由信息
    accessStore.setAccessMenus(accessibleMenus);
    accessStore.setAccessRoutes(accessibleRoutes);
    accessStore.setIsAccessChecked(true);
    const hasQuery = Object.keys(to.query).length > 0;
    const redirectPath = from.query.redirect
      ? decodeURIComponent(from.query.redirect as string)
      : to.path === preferences.app.defaultHomePath && !hasQuery
        ? userInfo.homePath || preferences.app.defaultHomePath
        : to.fullPath;

    return {
      ...router.resolve(redirectPath),
      replace: true,
    };
  });
}

/**
 * 项目守卫配置
 * @param router
 */
function createRouterGuard(router: Router) {
  /** 通用 */
  setupCommonGuard(router);
  /** 权限访问 */
  setupAccessGuard(router);
}

export { createRouterGuard };
