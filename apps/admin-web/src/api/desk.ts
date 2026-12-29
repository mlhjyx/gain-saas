interface Limits { maxPerCompany: number; maxPerWorkspace: number }
export type AdminRole = 'super_admin' | 'support' | 'operator' | 'reviewer' | 'finance';
export type AdminConsoleRole = 'super_admin' | 'ops_support' | 'finance_audit';
export type AdminPlatformRole = 'super_admin' | 'ops_support';
export type AdminPlatformAction =
  | 'platform.cooperation.read'
  | 'platform.cooperation.write'
  | 'platform.cooperation.erase'
  | 'platform.provider_health.read'
  | 'platform.provider_health.refresh'
  | 'platform.workspaces.manage'
  | 'platform.resources.read'
  | 'platform.resources.manage'
  | 'platform.channels.review'
  | 'platform.governance.read'
  | 'platform.governance.manage'
  | 'platform.operations.read'
  | 'platform.operations.export'
  | 'platform.operations.account'
  | 'platform.operations.classify'
  | 'platform.operations.replay';
export type AdminAction =
  | 'diagnose'
  | 'quota.change'
  | 'quota.approve'
  | 'cost.read'
  | 'audit.read'
  | 'high_risk.delete'
  | 'high_risk.finance'
  | 'high_risk.emergency'
  | 'platform.manage'
  | 'dispatch.review';
export interface Grant {
  id: string;
  name: string;
  role: AdminRole;
  consoleRole: AdminConsoleRole;
  actions: AdminAction[];
}
export interface Identity {
  user: { id: string; email: string };
  workspaces: Grant[];
  intakeRole?: 'handler' | 'reviewer';
  platformRole?: AdminPlatformRole;
  platformActions?: AdminPlatformAction[];
  expiresAt: string;
}
export interface Decision extends Limits {
  requestId: string;
  companyId: string;
  operationId: string | null;
  version: number;
  workspaceCount: number;
  companyCount: number;
  workspaceBytes?: string;
  requestedBytes?: string;
  maxBytesPerWorkspace?: string;
  dimension: 'workspace' | 'company' | 'both' | 'bytes';
  decidedAt: string;
}
export interface Proposal extends Limits {
  operationId: string;
  expectedVersion: number;
  maxBytesPerWorkspace?: string;
  reason: string;
  snapshot: string;
}
export type Change = Omit<Proposal, 'operationId' | 'maxBytesPerWorkspace'> & {
  id: string;
  own: boolean;
  mode: 'two_person' | 'direct';
  maxBytesPerWorkspace: string | null;
  state: 'proposed' | 'pending';
  createdAt: string;
  expiresAt: string;
};
export interface Inspection {
  current: Limits & {
    workspaceId: string;
    version: number;
    operationId: string | null;
    maxBytesPerWorkspace: string;
    workspaceCount: number;
    pendingCount: number;
    workspaceBytes: string;
    pendingBytes: string;
    observedAt: string;
    companies: { companyId: string; name: string; count: number; pendingCount: number }[];
    recent: Decision[];
    decision: Decision | null;
    matchedDocument: { documentId: string; status: string; version: number } | null;
  };
  configured: {
    maxDocumentsPerWorkspace: number;
    maxDocumentsPerCompany: number;
    maxBytesPerWorkspace: string;
  } | null;
  entitlement: (Limits & {
    maxBytesPerWorkspace?: string | null;
    validUntil: string;
    revision: string;
  }) | null;
  snapshot: string;
  changes: Change[];
  history: {action: string; operationId: string | null; createdAt: string}[];
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value);
}

export function time(value: string) {
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly disabled = false,
    readonly code?: string,
    readonly requestId?: string,
  ) { super(String(status)); }
}

export async function adminRequest<T>(
  path: string,
  signal: AbortSignal,
  body?: object,
  method?: 'GET' | 'POST' | 'PATCH',
): Promise<T> {
  const httpMethod = method ?? (body !== undefined ? 'POST' : 'GET');
  const response = await fetch('/api/admin/v1' + path, {
    method: httpMethod,
    signal,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (!response.ok) {
    const errBody = await response.json().catch(() => null);
    const code = errBody?.code ?? errBody?.error?.code;
    const requestId = errBody?.requestId ?? errBody?.error?.requestId;
    throw new ApiError(
      response.status,
      code === 'ADMIN_NOT_ENABLED',
      typeof code === 'string' ? code : undefined,
      typeof requestId === 'string' ? requestId : undefined,
    );
  }
  if (path === '/auth/logout') return undefined as T;
  return response.json();
}
