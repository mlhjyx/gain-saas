import { shallowRef } from 'vue';
import {
  createRouter, createWebHistory, isNavigationFailure, loadRouteLocation, NavigationFailureType,
  type RouteLocationNormalized, type RouteRecordRaw,
} from 'vue-router';
import type { SessionData } from '@/api/domains/auth';
import { toast } from '@/components/ui';
import { ensureFeatureLocale, ensureWorkbenchLocale, i18n, loadLocaleMessages, type FeatureLocaleKey } from '@/i18n';
import {
  isPublicAuthRoute,
  resolveLegacyRedirect,
  resolveRouteAccess,
  ROUTES,
  type RouteSession,
} from '@/router/navigation';
import { useSessionStore, type SessionSnapshot } from '@/stores/session';
import { useUiPrefsStore } from '@/stores/uiPrefs';

/**
 * GainOS 三壳物理异步分包路由表（100% 对齐 00-权威口径总表.md）：
 * - 壳 ① 公开免登录域 & identityOnly 受限壳（0 业务 SSE，严禁调 /api/workspace/context）
 * - 壳 ② 企业主业务工作台（Admin / Member 零 403 裁剪，仅在进入壳 ② 时懒加载 workbench 语种与上下文）
 * - 壳 ③ /ops/* 物理独立内部运营域（saas_ops_session，普通租户永不下载 1 字节 ops 代码）
 */
export const routes: RouteRecordRaw[] = [
  // -------------------- 壳 ①：公开免登录域 & 外部回调 --------------------
  {
    path: ROUTES.LOGIN,
    name: 'public-login',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/LoginView.vue'),
  },
  {
    path: ROUTES.REGISTER,
    name: 'public-register',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/RegisterView.vue'),
  },
  {
    path: ROUTES.RESET_PASSWORD,
    name: 'public-reset-password',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/ResetPasswordView.vue'),
  },
  {
    path: ROUTES.ACTIVATE_OWNER,
    name: 'public-activate-owner',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/ActivateView.vue'),
  },
  {
    path: ROUTES.ACTIVATE_EMPLOYEE,
    name: 'public-activate-employee',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/ActivateView.vue'),
  },
  {
    path: ROUTES.OAUTH_CALLBACK,
    name: 'oauth-callback',
    meta: { shell: 'public', requiresAuth: true, requiresAdmin: true },
    component: () => import('@/views/public/OAuthCallbackView.vue'),
  },
  // 已退役邀请入口（静态温和升级页，严禁调 410 接口）
  {
    path: '/accept-invite',
    name: 'retired-accept-invite',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/RetiredInviteView.vue'),
  },
  {
    path: '/invite/:pathMatch(.*)*',
    name: 'retired-invite-wildcard',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/RetiredInviteView.vue'),
  },
  {
    path: '/join/:pathMatch(.*)*',
    name: 'retired-join-wildcard',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/RetiredInviteView.vue'),
  },

  // -------------------- 壳 ①：identityOnly 受限企业壳 --------------------
  {
    path: '/restricted',
    redirect: ROUTES.RESTRICTED_PROJECTS,
  },
  {
    path: '/restricted',
    component: () => import('@/views/restricted/RestrictedShell.vue'),
    meta: { shell: 'restricted', requiresAuth: true, identityOnly: true },
    children: [
      {
        path: 'projects',
        name: 'restricted-projects',
        meta: { shell: 'restricted', requiresAuth: true, identityOnly: true },
        component: () => import('@/views/restricted/RestrictedProjectsView.vue'),
      },
      {
        path: 'employees',
        name: 'restricted-employees',
        meta: {
          shell: 'restricted',
          requiresAuth: true,
          identityOnly: true,
          requiresEmployeeManage: true,
        },
        component: () => import('@/views/restricted/RestrictedEmployeesView.vue'),
      },
      {
        path: 'account',
        name: 'restricted-account',
        meta: { shell: 'restricted', requiresAuth: true, identityOnly: true },
        component: () => import('@/views/account/AccountView.vue'),
      },
    ],
  },

  // -------------------- 壳 ②：企业主业务工作台 --------------------
  {
    path: '/',
    component: () => import('@/layouts/WorkbenchShell.vue'),
    meta: { shell: 'workbench', requiresAuth: true },
    children: [
      {
        path: '',
        name: 'workspace-root',
        redirect: ROUTES.TODAY,
      },
      {
        path: 'today',
        name: 'workbench-today',
        meta: { shell: 'workbench', titleKey: 'nav.items.today', featureLocale: 'today' as FeatureLocaleKey },
        component: () => import('@/views/today/TodayView.vue'),
      },
      {
        path: 'customers',
        name: 'workbench-customers',
        meta: { shell: 'workbench', titleKey: 'nav.items.customers' },
        component: () => import('@/views/customers/CustomersView.vue'),
      },
      {
        path: 'customers/company/:companyId',
        name: 'workbench-customer-company',
        meta: { shell: 'workbench', requiresAdmin: true, titleKey: 'nav.items.customers' },
        props: { mode: 'company' as const },
        component: () => import('@/views/customers/CustomerDetailView.vue'),
      },
      {
        path: 'customers/lead/:leadId',
        name: 'workbench-customer-lead',
        meta: { shell: 'workbench', titleKey: 'nav.items.customers' },
        props: { mode: 'lead' as const },
        component: () => import('@/views/customers/CustomerDetailView.vue'),
      },
      {
        path: 'sourcing',
        name: 'workbench-sourcing',
        meta: { shell: 'workbench', titleKey: 'nav.items.sourcing', featureLocale: 'sourcing' as FeatureLocaleKey },
        props: { initialTab: 'leads' as const },
        component: () => import('@/views/sourcing/SourcingView.vue'),
      },
      {
        path: 'sourcing/leads',
        name: 'workbench-sourcing-leads',
        meta: { shell: 'workbench', titleKey: 'nav.sourcing.leads', featureLocale: 'sourcing' as FeatureLocaleKey },
        props: { initialTab: 'leads' as const },
        component: () => import('@/views/sourcing/SourcingView.vue'),
      },
      {
        path: 'sourcing/tasks',
        name: 'workbench-sourcing-tasks',
        meta: { shell: 'workbench', titleKey: 'nav.sourcing.tasks', featureLocale: 'sourcing' as FeatureLocaleKey },
        props: { initialTab: 'tasks' as const },
        component: () => import('@/views/sourcing/SourcingView.vue'),
      },
      {
        path: 'sourcing/strategy',
        name: 'workbench-sourcing-strategy',
        meta: { shell: 'workbench', titleKey: 'nav.sourcing.strategy', featureLocale: 'sourcing' as FeatureLocaleKey },
        props: { initialTab: 'strategy' as const },
        component: () => import('@/views/sourcing/SourcingView.vue'),
      },
      {
        path: 'inbox',
        name: 'workbench-inbox',
        meta: {
          shell: 'workbench',
          titleKey: 'nav.items.inbox',
          needsChannelsSse: true,
          featureLocale: 'inbox' as FeatureLocaleKey,
        },
        component: () => import('@/views/inbox/InboxView.vue'),
      },
      {
        path: 'purchases',
        name: 'workbench-purchases',
        meta: {
          shell: 'workbench',
          titleKey: 'nav.items.purchases',
          featureLocale: 'purchases' as FeatureLocaleKey,
        },
        component: () => import('@/views/purchases/PurchasesView.vue'),
      },
      {
        path: 'purchases/:projectId/quotes',
        name: 'workbench-purchase-quotes',
        meta: {
          shell: 'workbench',
          titleKey: 'nav.items.purchases',
          featureLocale: 'purchases' as FeatureLocaleKey,
        },
        component: () => import('@/views/purchases/PurchasesView.vue'),
      },
      {
        path: 'catalog',
        name: 'workbench-catalog',
        meta: { shell: 'workbench', titleKey: 'nav.items.catalog', featureLocale: 'catalog' as FeatureLocaleKey },
        component: () => import('@/views/catalog/CatalogView.vue'),
      },
      {
        path: 'social',
        name: 'workbench-social',
        meta: {
          shell: 'workbench',
          titleKey: 'nav.items.social',
          needsChannelsSse: true,
          featureLocale: 'social' as FeatureLocaleKey,
        },
        component: () => import('@/views/social/SocialView.vue'),
      },
      {
        path: 'analytics',
        name: 'workbench-analytics',
        meta: {
          shell: 'workbench',
          titleKey: 'nav.items.analytics',
          requiresAdmin: true,
          featureLocale: 'analytics' as FeatureLocaleKey,
        },
        component: () => import('@/views/analytics/AnalyticsView.vue'),
      },
      {
        path: 'settings/:section?',
        name: 'workbench-settings',
        meta: {
          shell: 'workbench',
          titleKey: 'nav.items.settings',
          requiresAdmin: true,
          featureLocale: 'settings' as FeatureLocaleKey,
        },
        component: () => import('@/views/settings/SettingsView.vue'),
      },
      {
        path: 'account',
        name: 'workbench-account',
        meta: { shell: 'workbench', titleKey: 'nav.items.account' },
        component: () => import('@/views/account/AccountView.vue'),
      },
    ],
  },

  // -------------------- 壳 ③：物理独立内部运营域 /ops/* --------------------
  {
    path: ROUTES.OPS_ROOT,
    redirect: ROUTES.OPS_LOGIN,
  },
  {
    path: ROUTES.OPS_LOGIN,
    name: 'ops-login',
    meta: { shell: 'ops', requiresAuth: false },
    component: () => import('@/views/ops/OpsShellView.vue'),
  },
  {
    path: ROUTES.OPS_DISPATCH_REVIEW,
    name: 'ops-dispatch-review',
    meta: { shell: 'ops', requiresAuth: false },
    component: () => import('@/views/ops/OpsShellView.vue'),
  },

  { path: '/ops/:pathMatch(.*)*', redirect: ROUTES.OPS_LOGIN },
  // -------------------- 兜底承接旧书签 / 退订 / 未知路径 --------------------
  {
    path: '/:pathMatch(.*)*',
    name: 'fallback-route',
    meta: { shell: 'public', requiresAuth: false },
    component: () => import('@/views/public/LoginView.vue'),
  },
];

export const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) return savedPosition;
    if (to.path !== from.path && (to.meta.shell === 'public' || from.meta.shell === 'public')) {
      return { top: 0, left: 0 };
    }
    return false;
  },
});

// 单飞会话探测与后台工作空间上下文补全（上下文加载态绑定至 sessionStore，登出/换号自动清零）
let inflightSessionHydration: Promise<void> | null = null;
let inflightContextKey: string | null = null;

function sessionDataToSnapshot(data: SessionData, prev?: SessionSnapshot | null): SessionSnapshot {
  const email = data.user.email ?? prev?.email ?? '';
  const sameWorkspace = prev?.workspaceId === data.workspace.id;
  const matchedWs = data.workspaces?.find((w) => w.id === data.workspace.id);
  return {
    userId: data.user.id,
    email,
    displayName:
      prev && prev.userId === data.user.id && prev.displayName
        ? prev.displayName
        : email.split('@')[0] || 'GainOS',
    workspaceId: data.workspace.id,
    workspaceName: matchedWs?.name ?? (sameWorkspace ? prev?.workspaceName ?? null : null),
    companyId: sameWorkspace ? prev?.companyId ?? null : null,
    role: data.workspace.role === 'admin' ? 'admin' : 'member',
    identityOnly: data.workspace.identityOnly === true,
    position: data.workspace.position ?? null,
    canManageEmployees: data.workspace.canManageEmployees === true,
    purchaseMode: sameWorkspace ? prev?.purchaseMode ?? 'modern' : 'modern',
  };
}

export function snapshotToRouteSession(snap: SessionSnapshot | null): RouteSession | null {
  if (!snap || !snap.userId || !snap.workspaceId) return null;
  return {
    user: { id: snap.userId, email: snap.email },
    features: { socialEnabled: import.meta.env.VITE_FEATURE_SOCIAL !== 'false' },
    workspace: {
      id: snap.workspaceId,
      role: snap.role,
      identityOnly: snap.identityOnly,
      position: snap.position,
      canManageEmployees: snap.canManageEmployees,
    },
  };
}

async function hydrateSessionOnce(sessionStore: ReturnType<typeof useSessionStore>): Promise<void> {
  if (sessionStore.hydrated) return;
  if (!inflightSessionHydration) {
    const generation = sessionStore.sessionGeneration;
    inflightSessionHydration = (async () => {
      try {
        const { fetchSession } = await import('@/api/domains/auth');
        if (generation !== sessionStore.sessionGeneration) return;
        const data = await fetchSession();
        if (generation !== sessionStore.sessionGeneration) return;
        sessionStore.setSession(sessionDataToSnapshot(data, sessionStore.snapshot));
      } catch {
        // 401 或网络不可达一律视为未登录，标 hydrated=true，绝不抛未捕获异常
        if (generation === sessionStore.sessionGeneration) sessionStore.clearSession();
      } finally {
        inflightSessionHydration = null;
      }
    })();
  }
  await inflightSessionHydration;
}

/**
 * 仅主工作台（非 identityOnly）后台懒加载一次 GET /api/workspace/context，
 * 补全 companyId / workspaceName，严禁在公开壳或受限壳调用。
 */
function hydrateWorkspaceContextInBackground(
  sessionStore: ReturnType<typeof useSessionStore>,
): void {
  const generation = sessionStore.sessionGeneration;
  const snap = sessionStore.snapshot;
  if (!snap || snap.identityOnly || !snap.workspaceId) return;
  const contextKey = generation + ':' + snap.workspaceId;
  if (
    sessionStore.contextLoadedWorkspaceId === snap.workspaceId ||
    inflightContextKey === contextKey
  ) {
    return;
  }
  const targetWorkspaceId = snap.workspaceId;
  const targetUserId = snap.userId;
  inflightContextKey = contextKey;

  void import('@/api/domains/workspace').then(({ fetchWorkspaceContext }) => {
    if (generation !== sessionStore.sessionGeneration) return;
    return fetchWorkspaceContext({ identityOnly: false });
  })
    .then((ctx) => {
      if (!ctx) return;
      if (
        generation !== sessionStore.sessionGeneration ||
        sessionStore.snapshot?.workspaceId !== targetWorkspaceId ||
        sessionStore.snapshot?.userId !== targetUserId
      ) {
        return;
      }
      sessionStore.markContextLoaded(targetWorkspaceId);
      sessionStore.patchWorkspaceContext({
        companyId: ctx.onboarding.companyId,
        workspaceName: ctx.workspace.name,
      });
    })
    .catch(() => {
      // 上下文补全失败不阻断工作台首屏渲染
    })
    .finally(() => {
      if (inflightContextKey === contextKey) {
        inflightContextKey = null;
      }
    });
}

// Only the current, authorized navigation may mark a destination as loading.
// An older lazy import can finish after the user has picked a different page.
export const pendingPage = shallowRef<RouteLocationNormalized>();
router.afterEach((_to, _from, failure) => {
  // Clicking the current page skips beforeEach. A cancelled earlier navigation,
  // however, must leave the more recent destination alone.
  if (isNavigationFailure(failure, NavigationFailureType.duplicated | NavigationFailureType.aborted)) {
    pendingPage.value = undefined;
  }
});
const opsDocument = /^\/ops(?:\/|$)/i.test(window.location.pathname);
router.beforeEach(async (to, from) => {
  pendingPage.value = undefined;
  // A document never changes its authentication realm in place.
  const opsTarget = /^\/ops(?:\/|$)/i.test(to.path);
  if (opsDocument !== opsTarget) {
    window.location.assign(router.resolve(to).href);
    return false;
  }
  // 1. 壳 ③ 物理独立内部管理域：直接放行，绝不触发租户 /api/auth/session
  if (opsTarget) {
    return true;
  }

  // 2. 前置处理公共退订硬跳与已退役邀请静态升级页（免会话探测）
  const legacyPrecheck = resolveLegacyRedirect(to.fullPath);
  if (legacyPrecheck?.disposition === 'hard_redirect') {
    if (typeof window !== 'undefined') {
      window.location.replace(legacyPrecheck.target);
    }
    return false;
  }
  if (legacyPrecheck?.disposition === 'retired_upgrade_page') {
    return true;
  }

  const sessionStore = useSessionStore();

  // 3. 首次进入受保护路由、根路径 `/`、或公开登录页时按需单飞探测会话
  const entryPath = legacyPrecheck?.disposition === 'redirect'
    ? router.resolve(legacyPrecheck.target).path
    : to.path;
  const shouldHydrate =
    !sessionStore.hydrated &&
    (entryPath === '/' || entryPath === ROUTES.LOGIN || !isPublicAuthRoute(entryPath));
  if (shouldHydrate) {
    await hydrateSessionOnce(sessionStore);
  }

  const routeSession = snapshotToRouteSession(sessionStore.snapshot);
  const decision = resolveRouteAccess(to.fullPath, routeSession);

  if (decision.action === 'hard_redirect') {
    if (typeof window !== 'undefined') {
      window.location.replace(decision.url);
    }
    return false;
  }

  if (decision.action === 'render_retired_upgrade') {
    return true;
  }

  if (decision.action === 'redirect') {
    if (decision.toastKey) {
      if (!i18n.global.te(decision.toastKey)) {
        const uiPrefs = useUiPrefsStore();
        await loadLocaleMessages(uiPrefs.locale);
      }
      if (i18n.global.te(decision.toastKey)) toast.info(i18n.global.t(decision.toastKey));
    }
    if (decision.to === to.fullPath) {
      return true;
    }
    // 使用 router.resolve 完整拆解 path / query / hash，杜绝吞掉 ?next= 与旧书签 ?tab= / ?panel=
    const resolved = router.resolve(decision.to);
    return {
      path: resolved.path,
      query: resolved.query,
      hash: resolved.hash,
      replace: decision.replace,
    };
  }

  // 4. 放行进入壳 ② 主工作台前：按需合并 workbench 与对应业务域语种块 + 后台补全 workspace context
  if (decision.shell === 'workspace') {
    const attemptId = to.query.attemptId;
    if (sessionStore.isAdmin && routeSession?.features?.socialEnabled !== false
      && to.path === ROUTES.SETTINGS_CHANNELS && typeof attemptId === 'string'
      && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(attemptId)) {
      return { path: ROUTES.SOCIAL, query: { tab: 'accounts', attemptId }, replace: true };
    }
    if (to.name === 'fallback-route') return { path: ROUTES.TODAY, replace: true };
    const featureLocale = to.meta.featureLocale as FeatureLocaleKey | undefined;
    // Start page code and translations together, strictly after access checks.
    // Already resolved views (including filter and drawer URLs) need no import.
    const cold = to.matched.some(record => typeof record.components?.default === 'function');
    if (cold && from.meta.shell === 'workbench') pendingPage.value = to;
    try {
      await Promise.all([
        ensureWorkbenchLocale(),
        featureLocale && ensureFeatureLocale(featureLocale),
        cold && loadRouteLocation(to),
      ]);
      hydrateWorkspaceContextInBackground(sessionStore);
    } finally {
      if (pendingPage.value === to) pendingPage.value = undefined;
    }
  }

  return true;
});

export default router;
