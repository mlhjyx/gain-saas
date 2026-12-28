interface Limits { maxPerCompany: number; maxPerWorkspace: number }
export type AdminRole = 'super_admin' | 'support' | 'operator' | 'reviewer' | 'finance';
export type AdminConsoleRole = 'super_admin' | 'ops_support' | 'finance_audit';
export type AdminAction =
  | 'diagnose'
  | 'quota.change'
  | 'quota.approve'
  | 'cost.read'
  | 'audit.read'
  | 'high_risk.delete'
  | 'high_risk.finance'
  | 'high_risk.emergency'
  | 'platform.manage';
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
  reason: string;
  snapshot: string;
}
export type Change = Omit<Proposal, 'operationId'> & {
  id: string; own: boolean; state: 'proposed' | 'pending'; createdAt: string; expiresAt: string;
};
export interface Inspection {
  current: Limits & {
    workspaceId: string;
    version: number;
    operationId: string | null;
    workspaceCount: number;
    pendingCount: number;
    observedAt: string;
    companies: { companyId: string; name: string; count: number; pendingCount: number }[];
    recent: Decision[];
    decision: Decision | null;
    matchedDocument: { documentId: string; status: string; version: number } | null;
  };
  configured: { maxDocumentsPerWorkspace: number; maxDocumentsPerCompany: number } | null;
  entitlement: (Limits & { validUntil: string; revision: string }) | null;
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
  constructor(readonly status: number, readonly disabled = false, readonly code?: string) { super(String(status)); }
}

export async function adminRequest<T>(path: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await fetch('/api/admin/v1' + path, {
    signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const body = response.status === 503 || response.status === 409 ? await response.json().catch(() => null) : null;
    throw new ApiError(response.status, body?.code === 'ADMIN_NOT_ENABLED', body?.code ?? body?.error?.code);
  }
  if (path === '/auth/logout') return undefined as T;
  return response.json();
}
