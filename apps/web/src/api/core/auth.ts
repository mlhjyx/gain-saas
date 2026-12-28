/**
 * 认证 API 适配层(gain-saas 对接):
 * 后端合同 = POST /api/auth/login {email,password} → 信封 {data:{user,workspace,role}},
 * 会话凭据是 httpOnly Cookie(无 accessToken);vben 端用占位 token 满足其内部状态机,
 * 真实鉴权一律由 Cookie 完成(同源请求自动携带)。
 * 术语与文案见 packages/shared(PRD §14.2)。
 */
import { preferences } from '@vben/preferences';

import { baseRequestClient } from '#/api/request';
import { newAttemptId } from '#/utils/attempt-id';

export const AUTH_SESSION_CHANGING_KEY = 'gainos.auth.session-changing';

export const AUTH_SESSION_SETTLED_KEY = 'gainos.auth.session-settled';

function announceAuthChange(key: string, attempt: string): void {
  try {
    window.localStorage.setItem(key, attempt);
  } catch {
    // 浏览器在受限存储环境下仍可正常登录。
  }
}

// Announce completion even on a rejected login. Other tabs must verify the actual
// cookie session before either resuming or discarding local publishing work.
async function changingSession<T>(request: () => Promise<T>): Promise<T> {
  const attempt = newAttemptId();
  announceAuthChange(AUTH_SESSION_CHANGING_KEY, attempt);
  try {
    return await request();
  } finally {
    announceAuthChange(AUTH_SESSION_SETTLED_KEY, attempt);
  }
}

export async function readChannelSession() {
  const { status, data } = await baseRequestClient.get<{
    status: number;
    data: { data?: {
      user?: { id?: string };
      workspace?: { id?: string; role?: string; identityOnly?: boolean };
    } };
  }>('/auth/session', {
    timeout: 8_000,
    validateStatus: (code) => code === 200 || code === 401,
  });
  if (status === 401) return null;
  const session = data?.data;
  if (status !== 200 || !session?.user?.id || !session.workspace?.id || !session.workspace.role) {
    throw new Error('Unconfirmed session');
  }
  return {
    workspaceId: session.workspace.id, userId: session.user.id,
    role: session.workspace.identityOnly ? null : session.workspace.role,
  };
}

export namespace AuthApi {
  /** 登录接口参数(界面 username 字段即邮箱) */
  export interface LoginParams {
    password?: string;
    username?: string;
  }

  /** vben 内部状态机需要 accessToken;gain-saas 为 Cookie 会话，给占位值 */
  export interface LoginResult {
    accessToken: string;
  }

  export interface RefreshTokenResult {
    data: string;
    status: number;
  }
}

/**
 * 登录(Cookie 会话)。必须走 baseRequestClient：登录失败返回的 401
 * 不能经过 authenticateResponseInterceptor，否则会被当成“会话过期”触发
 * refresh→logout→再次 401 的递归，页面一直停在提交中。
 */
export async function loginApi(data: AuthApi.LoginParams) {
  await changingSession(() => baseRequestClient.post('/auth/login', {
    email: data.username,
    password: data.password,
  }, { headers: { 'Accept-Language': preferences.app.locale } }));
  return { accessToken: 'cookie-session' } as AuthApi.LoginResult;
}

/** 刷新 token:gain-saas 无此概念(滑动续期在服务端),保留占位不被登录流程调用 */
export async function refreshTokenApi() {
  return baseRequestClient.post<AuthApi.RefreshTokenResult>(
    '/auth/refresh',
    undefined,
    { withCredentials: true },
  );
}

/** 退出登录(撤销服务端会话)。同样绕开会话过期拦截器，避免登出失败时递归。 */
export async function logoutApi() {
  return changingSession(() => baseRequestClient.post('/auth/logout'));
}

/**
 * 改密：校验旧密码，保留当前会话并撤销其他设备会话。
 * 必须走 baseRequestClient：输错旧密码时服务端返回 HTTP 401，不能经过 requestClient
 * 的会话过期拦截器，否则会把用户直接踢回登录页（Review Focus #7）。
 */
export async function changePasswordApi(data: { currentPassword: string; newPassword: string }) {
  return baseRequestClient.post('/auth/password', data, {
    headers: { 'Accept-Language': preferences.app.locale },
    withCredentials: true,
  });
}

export interface RegistrationProgress {
  reference: string;
  status: 'received' | 'reviewing' | 'needs_info' | 'closed';
  submittedAt: string;
  supplementCount: number;
  supplementPrompt?: string;
}

interface RegistrationContact {
  reference: string;
  email: string;
}

// 公开核实流程不切换会话。验证码失败的 401 也不能触发全局过期登出。
async function postPublicAuth<T>(path: string, input: object, expectedStatus: number) {
  const response = await baseRequestClient.post<{
    status: number;
    data: { data: T; error?: unknown };
  }>(path, input, { headers: { 'Accept-Language': preferences.app.locale } });
  if (response.status !== expectedStatus || response.data.error || !response.data.data) {
    throw new Error('Invalid public auth response');
  }
  return response.data.data;
}

const activation = {
  owner: { path: '/auth/owner-activation', receipt: 'OWNER_ACTIVATED' },
  employee: { path: '/auth/employee-activation', receipt: 'EMPLOYEE_ACTIVATED' },
} as const;

export type ActivationKind = keyof typeof activation;

export async function activationAvailableApi(kind: ActivationKind) {
  const response = await baseRequestClient.get<{
    status: number;
    data: { data?: { verificationAvailable?: boolean }; error?: unknown };
  }>(`${activation[kind].path}/policy`, { headers: { 'Accept-Language': preferences.app.locale } });
  return response.status === 200 && !response.data.error &&
    response.data.data?.verificationAvailable === true;
}

export async function requestActivationCodeApi(kind: ActivationKind, email: string) {
  const result = await postPublicAuth<{ code: string }>(`${activation[kind].path}/code`, { email }, 202);
  if (result.code !== 'VERIFICATION_REQUESTED') throw new Error('Unexpected verification response');
}

export async function verifyActivationCodeApi(kind: ActivationKind, email: string, code: string) {
  const result = await postPublicAuth<{ ticket: string }>(`${activation[kind].path}/verify`, { email, code }, 200);
  if (typeof result.ticket !== 'string' || !result.ticket.trim()) throw new Error('Missing activation ticket');
  return result.ticket;
}

export async function completeActivationApi(
  kind: ActivationKind,
  email: string,
  ticket: string,
  password: string,
) {
  const result = await postPublicAuth<{ code: string }>(
    `${activation[kind].path}/complete`, { email, ticket, password }, 200,
  );
  if (result.code !== activation[kind].receipt) throw new Error('Unexpected activation response');
}

export async function registerApi(data: {
  requestId: string;
  companyName: string;
  email: string;
  region?: string;
  registrationNumber?: string;
  inviteCode?: string;
}) {
  const result = await postPublicAuth<{ code: 'APPLICATION_RECEIVED'; reference: string }>(
    '/auth/register', data, 202,
  );
  if (result.code !== 'APPLICATION_RECEIVED' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(result.reference)) {
    throw new Error('Missing application receipt');
  }
  return result;
}

export async function requestRegistrationCodeApi(
  data: RegistrationContact & { purpose: 'progress' | 'supplement' },
) {
  const result = await postPublicAuth<{ code: 'VERIFICATION_REQUESTED' }>(
    '/auth/registration/code', data, 202,
  );
  if (result.code !== 'VERIFICATION_REQUESTED') throw new Error('Unexpected verification response');
}

async function readProgress(path: string, data: RegistrationContact) {
  const result = await postPublicAuth<RegistrationProgress>(path, data, 200);
  if (
    result.reference !== data.reference.toLowerCase() ||
    !['received', 'reviewing', 'needs_info', 'closed'].includes(result.status) ||
    !Number.isFinite(Date.parse(result.submittedAt)) ||
    !Number.isInteger(result.supplementCount) ||
    result.supplementCount < 0
  ) {
    throw new Error('Invalid registration progress');
  }
  return result;
}

export function registrationProgressApi(data: RegistrationContact & { code: string }) {
  return readProgress('/auth/registration/progress', data);
}

export function registrationSupplementApi(
  data: RegistrationContact & { code: string; requestId: string; text: string },
) {
  return readProgress('/auth/registration/supplement', data);
}
