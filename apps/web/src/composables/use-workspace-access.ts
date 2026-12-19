import type { GainosUserInfo } from '#/api/core/user';
import type { WorkspaceContextView } from '#/api/gainos';

import { computed, shallowRef, watch } from 'vue';

import { useUserStore } from '@vben/stores';
import { defineStore } from 'pinia';

import { gainosApi } from '#/api/gainos';

export type WorkspaceRole = 'admin' | 'member';

const useWorkspaceAccessStore = defineStore('gainos-workspace-access', () => {
  const userStore = useUserStore();
  const identityKey = computed(() => {
    const info = userStore.userInfo as GainosUserInfo | null;
    if (!info) return '';
    const roles = Array.isArray(info.roles) ? [...info.roles].sort() : [];
    return JSON.stringify([info.userId, info.workspaceId, roles]);
  });

  const snapshot = shallowRef<{ key: string; context: WorkspaceContextView | null } | null>(null);
  const loaded = computed(() => snapshot.value?.key === identityKey.value);
  const context = computed(() => loaded.value ? snapshot.value?.context ?? null : null);
  let inFlight: Promise<WorkspaceContextView | null> | null = null;
  let inFlightKey: string | null = null;
  let requestSeq = 0;

  async function ensureLoaded(force = false): Promise<WorkspaceContextView | null> {
    const key = identityKey.value;
    if (!userStore.userInfo?.userId) return null;
    if (!force && context.value) {
      return context.value;
    }
    if (!force && inFlight && inFlightKey === key) {
      return inFlight;
    }

    const seq = ++requestSeq;
    const request = (async () => {
      let nextContext: WorkspaceContextView | null = null;
      try {
        const res = await gainosApi.workspaceContext();
        const info = userStore.userInfo as GainosUserInfo | null;
        if (info?.userId && res?.user?.id === info.userId && typeof res.workspace?.id === 'string' && res.workspace.id.trim()
          && (info.workspaceId === undefined || res.workspace.id === info.workspaceId)) {
          nextContext = res;
        }
      } catch {
        nextContext = null;
      } finally {
        if (seq === requestSeq) {
          inFlight = null;
          inFlightKey = null;
          // Publish once. Synchronous consumers may immediately start another request.
          snapshot.value = { key, context: nextContext };
        }
      }
      return seq === requestSeq && key === identityKey.value ? context.value : null;
    })();

    inFlight = request;
    inFlightKey = key;
    return request;
  }

  function $reset(): void {
    requestSeq += 1;
    inFlight = null;
    inFlightKey = null;
    snapshot.value = null;
  }

  watch(identityKey, (key) => {
    // An earlier synchronous watcher may already have requested the new identity.
    if (inFlightKey === key) snapshot.value = null;
    else $reset();
  }, { flush: 'sync' });
  return {
    $reset,
    context,
    ensureLoaded,
    loaded,
    snapshot,
  };
});

/**
 * 工作空间角色与能力组合式函数（PR-A2）：
 * - `isAdmin` 以 `userStore.userInfo?.roles` 与 `/api/workspace/context` 双重一致为准；
 * - 上下文未加载完成、接口异常或角色不一致时严格 fail-closed（写能力一律返回 false）；
 * - `can(action)` 消费服务端 `allowedActions`，为波次 C M9 解锁 member 起草能力预留接口。
 */
export function useWorkspaceAccess() {
  const userStore = useUserStore();
  const store = useWorkspaceAccessStore();

  const loaded = computed(() => store.loaded);

  const effectiveContext = computed<WorkspaceContextView | null>(() =>
    loaded.value ? store.context : null,
  );

  const sessionRoles = computed<string[]>(() =>
    Array.isArray(userStore.userInfo?.roles) ? userStore.userInfo.roles : [],
  );

  const role = computed<WorkspaceRole | null>(() => {
    const ctx = effectiveContext.value;
    if (!ctx) return null;
    const contextRole = ctx.workspace?.role;
    const sessionIsAdmin = sessionRoles.value.includes('admin');
    const sessionIsMember = sessionRoles.value.includes('member');
    if (sessionIsAdmin && contextRole === 'admin') {
      return 'admin';
    }
    if (contextRole === 'member' || sessionIsMember) {
      return 'member';
    }
    return null;
  });

  const isAdmin = computed<boolean>(() => role.value === 'admin');

  const allowedActions = computed<readonly string[]>(() => {
    const ctx = effectiveContext.value;
    if (!ctx) return [];
    // 若服务端返回 admin 上下文但当前会话角色并非 admin，按 fail-closed 拒绝全部动作。
    if (ctx.workspace?.role === 'admin' && !sessionRoles.value.includes('admin')) {
      return [];
    }
    return Array.isArray(ctx.allowedActions) ? ctx.allowedActions : [];
  });

  function can(action: string): boolean {
    if (!loaded.value || !effectiveContext.value) return false;
    return allowedActions.value.includes(action);
  }

  function ensureLoaded(force = false): Promise<WorkspaceContextView | null> {
    return store.ensureLoaded(force);
  }

  return {
    context: effectiveContext,
    workspaceId: computed(() => effectiveContext.value?.workspace.id ?? null),
    allowedActions,
    can,
    ensureLoaded,
    isAdmin,
    loaded,
    role,
  };
}
