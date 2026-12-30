/**
 * GainOS 全局运行时接线模块（供 main.ts 一键调用 `initGainosRuntime`）。
 *
 * 职责闭环（严格对齐 00-权威口径总表 & 08-时序契约 & 11-边缘闭环规范）：
 *  1) HTTP 拦截器接线：注入 Accept-Language、401 单飞失效清理 + 跨 Tab 广播 + 路由重定位、503 RECOVERY_HOLD 维护盾；
 *  2) 跨 Tab 同步接线：订阅 gainos-auth-sync（SESSION_INVALIDATED / AUTH_LOGOUT / AUTH_ACCOUNT_CHANGED / WORKSPACE_MODE_CHANGED / PREFERENCES_CHANGED），
 *     在登出 / 401 踢出 / 换号时立刻中止并清空所有在途分片上传与 240s 长请求（bgTasksStore.abortAllAndClear）；
 *  3) 单轨 SSE 按需动态加载与生命周期接线：通过动态 `import('./sse-bus')` 将 SSE 总线完全剥离公开壳与受限壳首包，
 *     仅在正式主工作台登录态按 workspaceId 启动并按路由按需管理 channels 流，250ms 批量去重精准 invalidate TanStack Vue Query；
 *  4) 只读观测钩子：挂载冻结对象 `window.__GAINOS_SSE_DEBUG__`，供 G4 压测脚本与联调排查只读观测与探针验证。
 */

import { watch } from 'vue';
import type { QueryClient, QueryKey } from '@tanstack/vue-query';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';
import { fetchSession, type SessionData } from '../api/domains/auth';
import { configureHttp, resetSessionInvalidationState } from '../api/http';
import { queryKeys } from '../api/query-keys';
import { loadLocaleMessages } from '../i18n';
import { resolvePostLoginTarget } from '../router/navigation';
import { useBgTasksStore } from '../stores/bgTasks';
import type { RealtimeAudience, RealtimeHealth, useRealtimeStore } from '../stores/realtime';
import type { PurchaseMode, SessionSnapshot, useSessionStore } from '../stores/session';
import type { SupportedLocale, ThemeMode, useUiPrefsStore } from '../stores/uiPrefs';
import { authSync, getTabId, type AuthSyncEvent, type ThemePreference } from './auth-sync';
import { channelUpdate } from './channel-update';
import type {
  RealtimeEventEnvelope,
  SseBusConnectionState,
  SseBusSnapshot,
} from './sse-bus';

export type SessionStore = ReturnType<typeof useSessionStore>;
export type UiPrefsStore = ReturnType<typeof useUiPrefsStore>;
export type RealtimeStore = ReturnType<typeof useRealtimeStore>;
export type BgTasksStore = ReturnType<typeof useBgTasksStore>;

export interface GainosRuntimeDeps {
  router: Router;
  queryClient: QueryClient;
  sessionStore: SessionStore;
  uiPrefsStore: UiPrefsStore;
  realtimeStore: RealtimeStore;
  bgTasksStore?: BgTasksStore;
}

export type SyncableSession = SessionSnapshot | SessionData | null | undefined;

export interface GainosRuntimeHandle {
  syncSseWithSession: (session: SyncableSession, currentRoutePath?: string) => void;
  dispose: () => void;
}

export interface GainosSseDebugSnapshot extends SseBusSnapshot {
  readonly health: RealtimeHealth;
  readonly isLeader: boolean;
  readonly activeAudiences: readonly RealtimeAudience[];
  readonly lastEventAt: number | null;
  readonly routePath: string;
}

export interface GainosSseDebugHandle {
  readonly getSnapshot: () => Readonly<GainosSseDebugSnapshot>;
  readonly acquireChannelsStream?: () => () => void;
}

declare global {
  interface Window {
    __GAINOS_SSE_DEBUG__?: GainosSseDebugHandle;
  }
}

type SseBusInstance = typeof import('./sse-bus')['sseBus'];

const INVALIDATE_BATCH_MS = 250;
const PUBLIC_OR_ISOLATED_PREFIXES = ['/login', '/register', '/reset-password', '/activate', '/oauth', '/ops'];
const CHANNELS_ROUTE_PREFIXES = ['/inbox', '/social'];

let loadedSseBus: SseBusInstance | null = null;
let sseBusLoadPromise: Promise<SseBusInstance> | null = null;
let sseSyncSeq = 0;
let activeBusBinder: ((bus: SseBusInstance) => void) | null = null;
let activeChannelsRelease: (() => void) | null = null;
let activeDispose: (() => void) | null = null;

function loadSseBus(): Promise<SseBusInstance> {
  if (loadedSseBus) return Promise.resolve(loadedSseBus);
  if (!sseBusLoadPromise) {
    sseBusLoadPromise = import('./sse-bus').then((mod) => {
      loadedSseBus = mod.sseBus;
      return mod.sseBus;
    });
  }
  return sseBusLoadPromise;
}

function stopLoadedSseBus(): void {
  sseSyncSeq += 1;
  releaseRouteChannelsStream();
  loadedSseBus?.stop();
}

function releaseRouteChannelsStream(): void {
  if (!activeChannelsRelease) return;
  const release = activeChannelsRelease;
  activeChannelsRelease = null;
  release();
}

function normalizePath(path?: string): string {
  if (!path) return '/';
  const cleaned = path.split(/[?#]/)[0] ?? '/';
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

function matchesPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function isPublicOrOpsRoute(route?: RouteLocationNormalizedLoaded, rawPath?: string): boolean {
  const shell = route?.meta?.shell;
  if (shell === 'public' || shell === 'ops' || route?.meta?.requiresAuth === false) return true;
  const pathname = normalizePath(rawPath ?? route?.path);
  return matchesPrefix(pathname, PUBLIC_OR_ISOLATED_PREFIXES);
}

function isOpsRoute(route?: RouteLocationNormalizedLoaded, rawPath?: string): boolean {
  if (route?.meta?.shell === 'ops') return true;
  const pathname = normalizePath(rawPath ?? route?.path);
  return pathname === '/ops' || pathname.startsWith('/ops/');
}

function isZeroSsePath(rawPath?: string): boolean {
  if (!rawPath) return false;
  const pathname = normalizePath(rawPath);
  return (
    matchesPrefix(pathname, PUBLIC_OR_ISOLATED_PREFIXES) ||
    pathname === '/restricted' ||
    pathname.startsWith('/restricted/')
  );
}

function needsChannelsStreamForPath(rawPath?: string): boolean {
  if (!rawPath) return false;
  return matchesPrefix(normalizePath(rawPath), CHANNELS_ROUTE_PREFIXES);
}

function extractSseSessionState(session: SyncableSession): {
  authenticated: boolean;
  identityOnly: boolean;
  workspaceId: string | null;
} {
  if (!session) {
    return { authenticated: false, identityOnly: false, workspaceId: null };
  }
  if ('workspace' in session) {
    return {
      authenticated: true,
      identityOnly: session.workspace.identityOnly === true,
      workspaceId: session.workspace.id ?? null,
    };
  }
  return {
    authenticated: true,
    identityOnly: session.identityOnly === true,
    workspaceId: session.workspaceId ?? null,
  };
}

function applyBusForWorkspace(bus: SseBusInstance, workspaceId: string, currentRoutePath?: string): void {
  activeBusBinder?.(bus);
  bus.start({
    authenticated: true,
    identityOnly: false,
    workspaceId,
  });

  if (needsChannelsStreamForPath(currentRoutePath)) {
    if (!activeChannelsRelease) {
      activeChannelsRelease = bus.acquireChannelsStream();
    }
  } else {
    releaseRouteChannelsStream();
  }
}

/**
 * 统一将当前会话与路由路径同步至单轨 SSE 总线（动态按需加载 sse-bus）：
 * - 未登录、identityOnly=true、无 workspaceId 或位于公开/受限/ops 路由时绝不加载 sse-bus（强制 0 连接、0 额外首包体积）；
 * - 正式主工作台已登录时才异步加载并启动 workbench 流，并按当前路由自动申请/释放 channels 流（离开 15s 后自动回收）。
 */
export function syncSseWithSession(session: SyncableSession, currentRoutePath?: string): void {
  const { authenticated, identityOnly, workspaceId } = extractSseSessionState(session);

  if (!authenticated || identityOnly || !workspaceId || isZeroSsePath(currentRoutePath)) {
    stopLoadedSseBus();
    return;
  }

  const seq = ++sseSyncSeq;
  if (loadedSseBus) {
    applyBusForWorkspace(loadedSseBus, workspaceId, currentRoutePath);
    return;
  }

  void loadSseBus().then((bus) => {
    if (seq !== sseSyncSeq) return;
    applyBusForWorkspace(bus, workspaceId, currentRoutePath);
  });
}

function mapBusStateToHealth(state: SseBusConnectionState): RealtimeHealth {
  switch (state) {
    case 'connected':
      return 'connected';
    case 'connecting':
      return 'reconnecting';
    case 'degraded-polling':
      return 'degraded';
    case 'recovery-hold':
      return 'maintenance';
    case 'idle':
    case 'auth-revoked':
    default:
      return 'idle';
  }
}

function resolveThemeMode(theme: ThemePreference): ThemeMode {
  if (theme === 'dark' || theme === 'light') return theme;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

function toSessionSnapshot(session: SessionData, prev?: SessionSnapshot | null): SessionSnapshot {
  const email = session.user.email ?? prev?.email ?? '';
  const sameWorkspace = prev?.workspaceId === session.workspace.id;
  return {
    userId: session.user.id,
    email,
    displayName: prev && prev.userId === session.user.id && prev.displayName ? prev.displayName : email.split('@')[0] ?? '',
    workspaceId: session.workspace.id,
    companyId: sameWorkspace ? (prev?.companyId ?? null) : null,
    role: session.workspace.role === 'admin' ? 'admin' : 'member',
    identityOnly: session.workspace.identityOnly === true,
    position: session.workspace.position ?? null,
    canManageEmployees: session.workspace.canManageEmployees === true,
    purchaseMode: sameWorkspace ? (prev?.purchaseMode ?? 'modern') : 'modern',
  };
}

function collectQueryKeysForEvent(ev: RealtimeEventEnvelope): QueryKey[] {
  const keys: QueryKey[] = [];
  const data = ev.data ?? {};
  const str = (field: string): string | null =>
    typeof data[field] === 'string' && data[field].length > 0 ? data[field] : null;

  switch (ev.type) {
    case 'discovery.progress': {
      const runId = str('runId');
      if (runId) {
        keys.push(queryKeys.sourcing.discoveryProgress(runId), queryKeys.sourcing.discoveryResultView(runId));
      }
      keys.push(queryKeys.sourcing.tasks(), queryKeys.sourcing.tasksSummary(), queryKeys.today.tasksSummary());
      break;
    }
    case 'document.status': {
      const docId = str('documentId');
      const companyId = str('companyId');
      if (docId) keys.push(queryKeys.catalog.sellerDocumentDetail(docId));
      if (companyId) {
        keys.push(
          queryKeys.catalog.sellerDocuments(companyId),
          queryKeys.catalog.claimsGroups(companyId),
          queryKeys.catalog.conflicts(companyId),
        );
      } else {
        keys.push(queryKeys.catalog.all);
      }
      break;
    }
    case 'notification.created': {
      keys.push(queryKeys.notifications.list(), queryKeys.today.all);
      break;
    }
    case 'enrichment.ready': {
      const companyId = str('companyId');
      const leadId = str('leadId');
      if (companyId) {
        keys.push(queryKeys.customers.canonicalDetail(companyId), queryKeys.customers.enrichmentResults(companyId));
      }
      if (leadId) {
        keys.push(queryKeys.customers.leadPackage(leadId), queryKeys.customers.memberContacts(leadId));
      }
      keys.push(queryKeys.customers.lookupRequests(), queryKeys.today.lookupRequests());
      break;
    }
    case 'channel.resource.updated': {
      const { type, id, conversationId, publishing, legacySocial } = channelUpdate(data);
      if (conversationId) {
        keys.push(queryKeys.inbox.messages(conversationId), queryKeys.inbox.context(conversationId));
      }
      // The stream can outlive the social page. Invalidate once here: active
      // queries refresh, while inactive history is marked stale for the next visit.
      if (legacySocial) {
        keys.push(queryKeys.social.all);
        break;
      }
      const unscoped = !type && !conversationId;
      if (unscoped || type === 'channel_account') keys.push(queryKeys.social.accounts());
      if (unscoped || type === 'publish_draft') {
        keys.push(queryKeys.social.drafts(), ['social', 'drafts-query']);
      }
      if (unscoped || type === 'publish_task' || type === 'publish_batch') {
        keys.push(['social', 'publish-tasks'], ['social', 'batch']);
        if (unscoped || !id) {
          keys.push(['social', 'publish-task'], ['social', 'post-analytics'], ['social', 'post-comments']);
        } else if (type === 'publish_task') {
          keys.push(queryKeys.social.publishTaskDetail(id), queryKeys.social.postAnalytics(id), queryKeys.social.postComments(id));
        }
      }
      if (!publishing) {
        keys.push(queryKeys.inbox.conversations(), queryKeys.inbox.reminders(), queryKeys.today.reminders());
      }
      break;
    }
    default:
      break;
  }

  return keys;
}

function collectFallbackPollKeys(pathname: string): QueryKey[] {
  if (pathname.startsWith('/today')) return [queryKeys.today.all, queryKeys.notifications.list()];
  if (pathname.startsWith('/inbox')) return [queryKeys.inbox.all];
  if (pathname.startsWith('/sourcing')) return [queryKeys.sourcing.all];
  if (pathname.startsWith('/customers')) return [queryKeys.customers.all];
  if (pathname.startsWith('/purchases')) return [queryKeys.purchases.all];
  if (pathname.startsWith('/catalog')) return [queryKeys.catalog.all];
  if (pathname.startsWith('/social')) return [queryKeys.social.all];
  return [queryKeys.notifications.list()];
}

/**
 * 一键初始化 GainOS 全局运行时接线（HTTP 401/503、跨 Tab authSync、按需动态单轨 SSE 投影、250ms 批量失效与只读观测钩子）。
 * 支持幂等重入：重复调用前自动释放上一份订阅句柄。
 */
export function initGainosRuntime(deps: GainosRuntimeDeps): GainosRuntimeHandle {
  activeDispose?.();
  if (isOpsRoute(deps.router.currentRoute.value) ||
      (typeof window !== 'undefined' && isOpsRoute(undefined, window.location?.pathname))) {
    return { syncSseWithSession() {}, dispose() {} };
  }

  const { router, queryClient, sessionStore, uiPrefsStore, realtimeStore } = deps;
  const bgTasksStore = deps.bgTasksStore ?? useBgTasksStore();
  let disposed = false;
  let accountSyncSeq = 0;

  // 250ms 批量精准失效缓冲区（按 JSON.stringify(queryKey) 去重，防止高频事件引发刷新风暴）
  const pendingInvalidations = new Map<string, QueryKey>();
  let invalidateTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleInvalidateKeys = (keys: readonly QueryKey[]): void => {
    if (disposed || keys.length === 0) return;
    for (const key of keys) {
      pendingInvalidations.set(JSON.stringify(key), key);
    }
    if (invalidateTimer) return;
    invalidateTimer = setTimeout(() => {
      invalidateTimer = null;
      if (disposed || pendingInvalidations.size === 0) return;
      const batch = [...pendingInvalidations.values()];
      pendingInvalidations.clear();
      for (const queryKey of batch) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }, INVALIDATE_BATCH_MS);
  };

  const clearPendingInvalidations = (): void => {
    if (invalidateTimer) {
      clearTimeout(invalidateTimer);
      invalidateTimer = null;
    }
    pendingInvalidations.clear();
  };

  // All identity changes (including active logout and role changes) run this
  // synchronously, before any new session can mount or a stale probe can resolve.
  const stopTeardown = watch(() => sessionStore.sessionGeneration, () => {
    ++accountSyncSeq;
    resetSessionInvalidationState();
    bgTasksStore.abortAllAndClear();
    clearPendingInvalidations();
    stopLoadedSseBus();
    queryClient.clear();
    sessionStore.setMaintenanceHold(null);
    realtimeStore.reset();
  }, { flush: 'sync' });

  const clearLocalSessionState = (options: {
    broadcastInvalidated?: boolean;
    reason?: string;
    redirectReason?: 'session_expired' | 'logout';
  }): void => {
    const prevWorkspaceId = sessionStore.workspaceId;
    const wasAuthenticated = sessionStore.isAuthenticated;

    sessionStore.clearSession();

    if (options.broadcastInvalidated) {
      authSync.broadcast('SESSION_INVALIDATED', {
        reason: options.reason ?? 'SESSION_EXPIRED',
        workspaceId: prevWorkspaceId,
      });
    }

    const currentRoute = router.currentRoute.value;
    if (!isPublicOrOpsRoute(currentRoute) && (wasAuthenticated || currentRoute.meta?.requiresAuth !== false)) {
      if (options.redirectReason === 'session_expired') {
        void router.replace({ path: '/login', query: { reason: 'session_expired' } });
      } else {
        void router.replace({ path: '/login' });
      }
    }
  };

  // ── 1. HTTP 客户端全局接线（Accept-Language / 401 单飞失效 / 503 RECOVERY_HOLD） ──
  configureHttp({
    getLocale: () => uiPrefsStore.locale,
    onSessionInvalidated: (reason) => {
      clearLocalSessionState({
        broadcastInvalidated: true,
        reason,
        redirectReason: 'session_expired',
      });
    },
    onRecoveryHold: (retryAfterSeconds) => {
      stopLoadedSseBus();
      sessionStore.setMaintenanceHold(retryAfterSeconds);
      realtimeStore.setHealth('maintenance');
      realtimeStore.setLeader(false);
      realtimeStore.setActiveAudiences([]);
    },
  });

  // ── 2. 跨 Tab authSync 事件订阅 ──
  const handleAccountChanged = async (): Promise<void> => {
    sessionStore.clearSession();
    let seq = accountSyncSeq;
    try {
      const latest = await fetchSession();
      if (disposed || seq !== accountSyncSeq) return;
      const nextSnapshot = toSessionSnapshot(latest, sessionStore.snapshot);
      sessionStore.setSession(nextSnapshot);
      seq = accountSyncSeq;

      const currentRoute = router.currentRoute.value;
      if (!isOpsRoute(currentRoute)) {
        const target = resolvePostLoginTarget(
          isPublicOrOpsRoute(currentRoute) ? null : currentRoute.fullPath,
          latest,
        );
        if (target !== currentRoute.fullPath && target !== currentRoute.path) {
          await router.replace(target);
        } else if (currentRoute.meta.shell === 'workbench') {
          // Re-run access and context hydration even if both members can open this URL.
          await router.replace({ path: currentRoute.path, query: currentRoute.query, hash: currentRoute.hash, force: true });
        }
      }
      if (!disposed && seq === accountSyncSeq) {
        syncSseWithSession(sessionStore.snapshot, router.currentRoute.value.path);
      }
    } catch {
      if (disposed || seq !== accountSyncSeq) return;
      clearLocalSessionState({ redirectReason: 'logout' });
    }
  };

  const unsubscribeAuthSync = authSync.subscribe((event: AuthSyncEvent) => {
    if (disposed || isOpsRoute(router.currentRoute.value)) return;

    switch (event.type) {
      case 'SESSION_INVALIDATED': {
        clearLocalSessionState({ redirectReason: 'session_expired' });
        break;
      }
      case 'AUTH_LOGOUT': {
        clearLocalSessionState({ redirectReason: 'logout' });
        break;
      }
      case 'AUTH_ACCOUNT_CHANGED': {
        void handleAccountChanged();
        break;
      }
      case 'WORKSPACE_MODE_CHANGED': {
        const current = sessionStore.snapshot;
        if (current && (!event.workspaceId || event.workspaceId === current.workspaceId)) {
          sessionStore.observeMode(event.mode);
          const nextMode: PurchaseMode = event.mode === 'legacy' ? 'legacy' : 'modern';
          if (current.purchaseMode !== nextMode) {
            sessionStore.setSession({ ...current, purchaseMode: nextMode });
          }
          scheduleInvalidateKeys([queryKeys.workspace.all, queryKeys.purchases.all]);
        }
        break;
      }
      case 'PREFERENCES_CHANGED': {
        if (event.locale === 'zh-CN' || event.locale === 'en-US') {
          const nextLocale: SupportedLocale = event.locale;
          if (uiPrefsStore.locale !== nextLocale) {
            uiPrefsStore.setLocale(nextLocale, false);
          }
          void loadLocaleMessages(nextLocale);
        }
        if (event.theme) {
          const nextTheme = resolveThemeMode(event.theme);
          if (uiPrefsStore.theme !== nextTheme) {
            uiPrefsStore.setTheme(nextTheme, false);
          }
        }
        break;
      }
    }
  });

  // ── 3. 单轨 SSE 延迟绑定（仅在动态加载 sse-bus 后绑定一次，公开页与受限页零下载） ──
  const sseUnsubscribers: Array<() => void> = [];
  let sseListenersBound = false;

  const bindSseListenersOnce = (bus: SseBusInstance): void => {
    if (disposed || sseListenersBound) return;
    sseListenersBound = true;

    sseUnsubscribers.push(
      bus.subscribeState((snap) => {
        if (disposed) return;
        const heldIdle = sessionStore.maintenanceHoldSeconds !== null && snap.state === 'idle';
        realtimeStore.setHealth(heldIdle ? 'maintenance' : mapBusStateToHealth(snap.state));
        realtimeStore.setLeader(snap.role === 'leader');
        realtimeStore.setActiveAudiences([...snap.activeStreams]);
        if (snap.state === 'connected' && sessionStore.maintenanceHoldSeconds !== null) {
          sessionStore.setMaintenanceHold(null);
        }
      }),
      bus.subscribeEvents((events) => {
        if (disposed || events.length === 0) return;
        realtimeStore.markEvent();
        const keys: QueryKey[] = [];
        for (const ev of events) {
          keys.push(...collectQueryKeysForEvent(ev));
        }
        scheduleInvalidateKeys(keys);
      }),
      bus.onFallbackPoll(() => {
        if (disposed || !sessionStore.isAuthenticated || sessionStore.isIdentityOnly) return;
        if (sessionStore.maintenanceHoldSeconds !== null) return;
        const pathname = normalizePath(router.currentRoute.value.path);
        if (isZeroSsePath(pathname)) return;
        scheduleInvalidateKeys(collectFallbackPollKeys(pathname));
      }),
      bus.onRecoveryHold((retryAfterSeconds) => {
        if (disposed) return;
        sessionStore.setMaintenanceHold(retryAfterSeconds);
        realtimeStore.setHealth('maintenance');
      }),
      bus.onSessionRevoked(() => {
        if (disposed) return;
        // sseBus 内部已广播 SESSION_INVALIDATED，此处仅执行本 Tab 彻底清理与路由重定位
        clearLocalSessionState({ redirectReason: 'session_expired' });
      }),
    );
  };

  activeBusBinder = bindSseListenersOnce;
  if (loadedSseBus) {
    bindSseListenersOnce(loadedSseBus);
  }

  const syncSseIfNotHeld = (routePath: string): void => {
    if (sessionStore.maintenanceHoldSeconds !== null) {
      stopLoadedSseBus();
      realtimeStore.setHealth('maintenance');
      realtimeStore.setLeader(false);
      realtimeStore.setActiveAudiences([]);
      return;
    }
    syncSseWithSession(sessionStore.snapshot, routePath);
  };

  // 路由切换与会话变更自动同步 SSE（含 channels 按需启停与维护盾保护）
  const removeAfterEach = router.afterEach((to) => {
    if (disposed) return;
    syncSseIfNotHeld(to.path);
  });

  let lastTrackedSseKey = '';
  const unsubscribeSessionStore = sessionStore.$subscribe(() => {
    if (disposed) return;
    const snap = sessionStore.snapshot;
    const key = [
      sessionStore.sessionGeneration,
      snap ? '1' : '0',
      snap?.workspaceId ?? '',
      snap?.identityOnly ? '1' : '0',
      sessionStore.maintenanceHoldSeconds === null ? 'ok' : 'hold',
    ].join('|');
    if (key === lastTrackedSseKey) return;
    lastTrackedSseKey = key;
    syncSseIfNotHeld(router.currentRoute.value.path);
  });

  if (sessionStore.hydrated) {
    syncSseIfNotHeld(router.currentRoute.value.path);
  }

  // ── 4. 只读观测钩子 window.__GAINOS_SSE_DEBUG__（绝不触发公开页下载 sse-bus） ──
  if (typeof window !== 'undefined') {
    const debugHandle: GainosSseDebugHandle = Object.freeze({
      getSnapshot: () => {
        const busSnap: SseBusSnapshot = loadedSseBus
          ? loadedSseBus.getSnapshot()
          : {
              tabId: getTabId(),
              role: 'idle',
              workspaceId: null,
              state: 'idle',
              activeStreams: [],
              channelsDemandCount: 0,
              degradedPolling: false,
            };
        return Object.freeze({
          ...busSnap,
          activeStreams: Object.freeze([...busSnap.activeStreams]),
          health: realtimeStore.health,
          isLeader: realtimeStore.isLeader,
          activeAudiences: Object.freeze([...realtimeStore.activeAudiences]),
          lastEventAt: realtimeStore.lastEventAt,
          routePath: router.currentRoute.value.path,
        });
      },
      ...(import.meta.env.DEV ? { acquireChannelsStream: () => {
        if (loadedSseBus) return loadedSseBus.acquireChannelsStream();
        let released = false;
        let innerRelease: (() => void) | null = null;
        void loadSseBus().then((bus) => {
          if (disposed) return;
          bindSseListenersOnce(bus);
          if (!released) {
            innerRelease = bus.acquireChannelsStream();
          }
        });
        return () => {
          released = true;
          innerRelease?.();
          innerRelease = null;
        };
      } } : {}),
    });
    window.__GAINOS_SSE_DEBUG__ = debugHandle;
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearPendingInvalidations();
    unsubscribeAuthSync();
    for (const unsub of sseUnsubscribers.splice(0)) {
      unsub();
    }
    sseListenersBound = false;
    if (activeBusBinder === bindSseListenersOnce) {
      activeBusBinder = null;
    }
    removeAfterEach();
    stopTeardown();
    unsubscribeSessionStore();
    stopLoadedSseBus();
    if (typeof window !== 'undefined' && window.__GAINOS_SSE_DEBUG__) {
      delete window.__GAINOS_SSE_DEBUG__;
    }
    if (activeDispose === dispose) {
      activeDispose = null;
    }
  };

  activeDispose = dispose;

  return {
    syncSseWithSession,
    dispose,
  };
}
