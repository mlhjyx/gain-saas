import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

export type WorkspaceRole = 'admin' | 'member';
export type PurchaseMode = 'modern' | 'legacy';

export interface SessionSnapshot {
  userId: string;
  email: string;
  displayName: string;
  workspaceId: string | null;
  workspaceName?: string | null;
  companyId: string | null;
  role: WorkspaceRole;
  identityOnly: boolean;
  position: string | null;
  canManageEmployees: boolean;
  purchaseMode: PurchaseMode;
}

/**
 * 极薄会话投影 Store：
 * - 登录成功后必须再调 GET /api/auth/session 获取完整状态后再分流
 * - 严禁存放业务列表、实体详情或查询缓存副本
 */
export const useSessionStore = defineStore('session', () => {
  const sessionGeneration = ref(0);
  // Per-generation in-memory state survives modal/route disposal. Old callbacks
  // retain only the detached object and cannot write into the new generation.
  const resources = new Map<string, unknown>();
  function sessionResource<T>(name: string, init: () => T): T {
    if (!resources.has(name)) resources.set(name, init());
    return resources.get(name) as T;
  }

  const modeFence = ref<'paused' | 'legacy' | null>(null);
  let modeEpoch = 0;
  function observeMode(mode: 'paused' | 'legacy' | 'active') {
    ++modeEpoch;
    modeFence.value = mode === 'active' ? null : mode;
  }
  function boardRead() {
    const epoch = modeEpoch;
    return (mode: 'paused' | 'legacy' | 'active') => {
      if (epoch === modeEpoch) modeFence.value = mode === 'active' ? null : mode;
    };
  }

  const snapshot = ref<SessionSnapshot | null>(null);
  const hydrated = ref(false);
  const maintenanceHoldSeconds = ref<number | null>(null);
  const contextLoadedWorkspaceId = ref<string | null>(null);

  const isAuthenticated = computed(() => snapshot.value !== null);
  const isAdmin = computed(() => snapshot.value?.role === 'admin' && !snapshot.value.identityOnly);
  const isIdentityOnly = computed(() => snapshot.value?.identityOnly === true);
  const canManageEmployees = computed(() => snapshot.value?.canManageEmployees === true);
  const workspaceId = computed(() => snapshot.value?.workspaceId ?? null);
  const workspaceName = computed(() => snapshot.value?.workspaceName ?? null);
  const companyId = computed(() => snapshot.value?.companyId ?? null);

  function setSession(next: SessionSnapshot | null) {
    const prev = snapshot.value;
    const sessionChanged =
      !prev ||
      !next ||
      prev.userId !== next.userId ||
      prev.workspaceId !== next.workspaceId ||
      prev.role !== next.role ||
      prev.position !== next.position ||
      prev.canManageEmployees !== next.canManageEmployees ||
      prev.identityOnly !== next.identityOnly;
    if (sessionChanged) {
      resources.clear();
      observeMode('active');
      sessionGeneration.value++;
      contextLoadedWorkspaceId.value = null;
    }
    snapshot.value = next;
    hydrated.value = true;
  }

  function markContextLoaded(wsId: string | null) {
    contextLoadedWorkspaceId.value = wsId;
  }

  function patchWorkspaceContext(patch: {
    companyId?: string | null;
    workspaceName?: string | null;
  }) {
    if (!snapshot.value) return;
    snapshot.value = {
      ...snapshot.value,
      ...(patch.companyId !== undefined ? { companyId: patch.companyId } : {}),
      ...(patch.workspaceName !== undefined ? { workspaceName: patch.workspaceName } : {}),
    };
  }

  function clearSession() {
    setSession(null);
  }

  function setMaintenanceHold(seconds: number | null) {
    maintenanceHoldSeconds.value = seconds;
  }

  return {
    modeFence, observeMode, boardRead,
    sessionGeneration,
    sessionResource,
    snapshot,
    hydrated,
    maintenanceHoldSeconds,
    contextLoadedWorkspaceId,
    isAuthenticated,
    isAdmin,
    isIdentityOnly,
    canManageEmployees,
    workspaceId,
    workspaceName,
    companyId,
    setSession,
    markContextLoaded,
    patchWorkspaceContext,
    clearSession,
    setMaintenanceHold,
  };
});
