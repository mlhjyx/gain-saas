/**
 * 认证、会话、改密、登出与安全深链域 API 客户端（并完整 re-export 入驻与首次激活子域）。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/tenant/auth.controller.ts
 *  - apps/server/src/tenant/auth.service.ts
 *
 * 关键红线：
 *  - login() 后必须链式调用 fetchSession() 拿完整 identityOnly / canManageEmployees 再分流；
 *  - login / session / password / registration* / owner-activation* / employee-activation* 全部在 http.ts 401 豁免名单内；
 *  - 忘记密码 /reset-password 无公开后端接口，此处刻意不暴露任何重置密码 POST。
 */

import { broadcastAuthSync } from '../../realtime/auth-sync';
import {
  getDefaultHomeRoute,
  resolvePostLoginTarget,
  type RouteSession,
} from '../../router/navigation';
import { ApiError, httpGet, httpPost, resetSessionInvalidationState } from '../http';

export * from './registration';
export * from './activation';

export type WorkspaceRole = 'admin' | 'member';
export type EmployeePosition = 'owner' | 'admin' | 'supervisor' | 'sales';

export interface LoginInput {
  email: string;
  password: string;
}

/** POST /api/auth/login 真实返回结构（不含 identityOnly / canManageEmployees）。 */
export interface LoginResult {
  user: {
    id: string;
    email: string;
  };
  workspace: {
    id: string;
    role: WorkspaceRole;
  };
}

/** GET /api/auth/session 真实返回结构（verified: auth.controller.ts:154-184）。 */
export interface SessionWorkspace {
  id: string;
  role: WorkspaceRole;
  identityOnly?: true;
  position?: EmployeePosition | string | null;
  canManageEmployees?: boolean;
}

export interface SessionData {
  user: {
    id: string;
    email?: string;
  };
  workspace: SessionWorkspace;
  workspaces: Array<{
    id: string;
    name: string;
    role: WorkspaceRole | string;
  }>;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

/** POST /api/auth/login（401 豁免；5次/15m 限流，429 无 retryAfterSeconds 与 Retry-After 头）。 */
export function login(input: LoginInput, signal?: AbortSignal): Promise<LoginResult> {
  return httpPost<LoginResult>('/auth/login', input, { signal });
}

/** GET /api/auth/session（401 豁免，no-store；拿到完整 identityOnly / position / canManageEmployees）。 */
export function fetchSession(signal?: AbortSignal, deferRecovery = false): Promise<SessionData> {
  return httpGet<SessionData>('/auth/session', { noStore: true, signal, deferRecovery });
}

/**
 * 权威登录两段式定壳入口（严守 00-权威口径总表）：
 * 1) POST /api/auth/login 建立 HttpOnly saas_session Cookie；
 * 2) 强制紧接调用 GET /api/auth/session 获取全量上下文（identityOnly / canManageEmployees）；
 * 3) 重置本地 401 单飞锁并经 BroadcastChannel 广播 AUTH_ACCOUNT_CHANGED 清洗同源旧 Tab。
 */
export async function loginAndFetchSession(input: LoginInput, signal?: AbortSignal, current = () => true): Promise<SessionData> {
  await login(input, signal);
  const session = await fetchSession(signal).catch((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) {
      throw new ApiError({ status: 401, code: 'LOGIN_SESSION_UNAVAILABLE', message: err.message });
    }
    throw err;
  });
  if (!current()) return session;
  resetSessionInvalidationState();
  broadcastAuthSync({
    type: 'AUTH_ACCOUNT_CHANGED',
    userId: session.user.id,
    workspaceId: session.workspace.id,
    role: session.workspace.role,
    identityOnly: session.workspace.identityOnly === true,
    canManageEmployees: session.workspace.canManageEmployees === true,
  });
  return session;
}

/** POST /api/auth/password（401 豁免：错密 401 AUTH_FAILED，格式错/同旧密 401 VALIDATION_ERROR，绝不踢登出）。 */
export function changePassword(input: ChangePasswordInput, signal?: AbortSignal): Promise<{ ok: true }> {
  return httpPost<{ ok: true }>('/auth/password', input, { signal });
}

/** POST /api/auth/logout（吊销当前 jti、断 SSE、清 Cookie，并自动广播 AUTH_LOGOUT 给同源 Tab）。 */
export async function logout(userId?: string | null, current = () => true): Promise<{ ok: true }> {
  try {
    return await httpPost<{ ok: true }>('/auth/logout', {});
  } finally {
    if (current()) broadcastAuthSync({ type: 'AUTH_LOGOUT', userId: userId ?? null });
  }
}

// ── 深链安全分流工具（统一委派至 router/navigation 唯一真值） ──

function toRouteSession(
  session: Pick<SessionData, 'workspace'> & { user?: { id?: string; email?: string | null } },
): RouteSession {
  return {
    user: {
      id: session.user?.id ?? 'session',
      email: session.user?.email ?? null,
    },
    workspace: session.workspace,
  };
}

export function defaultHomeForSession(
  session: Pick<SessionData, 'workspace'> & { user?: { id?: string; email?: string | null } },
): string {
  return getDefaultHomeRoute(toRouteSession(session));
}

/** 校验 ?next= 同源相对深链并按壳①/壳②与角色裁剪，统一委派给 navigation.resolvePostLoginTarget（sanitizeNextPath）。 */
export function validateSafeNext(
  rawNext: string | null | undefined,
  session: Pick<SessionData, 'workspace'> & { user?: { id?: string; email?: string | null } },
): string {
  return resolvePostLoginTarget(rawNext, toRouteSession(session));
}
