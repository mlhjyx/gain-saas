/**
 * identityOnly 受限企业壳 4 组白名单域 API 客户端。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/tenant/employee-projects.controller.ts (GET/POST /api/employees/projects)
 *  - apps/server/src/tenant/employees.controller.ts (GET/POST /api/employees & :id/{cancel,resend,pause,resume,assign})
 *
 * 关键红线：
 *  - 严禁调用 GET /api/workspace/context，严禁建立业务 SSE；
 *  - GET /api/employees/projects 严禁携带 ?format 导出参数（后端直接 403 forbidden）；
 *  - pause / resume / assign 必带 64 位十六进制 SHA-256 statusVersion，遇 409 EMPLOYEE_CHANGED 须刷新列表重取；
 *  - notificationAvailable=false 时前端须禁点重发按钮防 503。
 */

import { httpGet, httpPost } from '../http';
import type { EmployeePosition } from './auth';

export interface RestrictedEmployeeProjectItem {
  id: string;
  title: string;
  state: string;
  version: number;
  nextStep: string;
  canEdit: boolean;
}

export interface RestrictedEmployeeProjectsData {
  items: RestrictedEmployeeProjectItem[];
  total: number;
  position: EmployeePosition | string;
  scope: 'self' | 'department' | 'enterprise' | string;
  nextCursor: string | null;
}

export interface RestrictedEmployeeProjectsQuery {
  projectId?: string;
  cursor?: string;
  limit?: number;
  /** 严禁传 format 导出参数（后端直接 403 forbidden）。 */
  format?: never;
}

export interface UpdateEmployeeProjectProgressInput {
  projectId: string;
  version: number;
  commandId: string;
  nextStep: string;
}

export interface EmployeeProjectProgressReceipt {
  projectId: string;
  commandId: string;
  version: number;
}

export interface EmployeeSeatQuota {
  limit: number | null;
  reserved: number;
  used: number;
  available: number | null;
}

export interface EmployeeDirectoryItem {
  userId?: string;
  id: string;
  name: string | null;
  email: string;
  position: EmployeePosition | string;
  status: string;
  accountStatus: string;
  lastLoginAt: string | null;
  canCancel: boolean;
  needsAssignment?: boolean;
  canAssign?: boolean;
  canPause: boolean;
  canResume: boolean;
  /** 64 位十六进制 SHA-256 乐观锁哈希；遇 409 EMPLOYEE_CHANGED 须刷新列表重取。 */
  statusVersion: string;
  notification?: string;
  canResend: boolean;
}

export interface EmployeeDirectoryData {
  positions: Array<'sales' | 'supervisor' | 'admin'>;
  notificationAvailable: boolean;
  statusOnly?: boolean;
  seats: EmployeeSeatQuota;
  employees: EmployeeDirectoryItem[];
}

export interface CreateEmployeeInput {
  requestId: string;
  name: string;
  email: string;
  position?: 'sales' | 'supervisor' | 'admin';
}

export interface EmployeeActionInput {
  requestId: string;
}

export interface EmployeeStatusChangeInput {
  requestId: string;
  reason: string;
  statusVersion: string;
}

export interface EmployeeAssignInput extends EmployeeStatusChangeInput {
  name: string;
  position: 'sales' | 'supervisor' | 'admin';
}

export interface EmployeeOperationReceipt {
  id: string;
  notification: string;
}

/** GET /api/employees/projects（白名单 1；严禁携带 format 参数）。 */
export function fetchEmployeeProjects(
  params?: RestrictedEmployeeProjectsQuery,
  signal?: AbortSignal,
): Promise<RestrictedEmployeeProjectsData> {
  return httpGet<RestrictedEmployeeProjectsData>('/employees/projects', {
    params: params
      ? {
          ...(params.projectId ? { projectId: params.projectId } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        }
      : undefined,
    noStore: true,
    signal,
  });
}

/** POST /api/employees/projects（白名单 1；won/lost 禁改，409 PURCHASE_VERSION_CONFLICT 需合并刷新）。 */
export function updateEmployeeProjectProgress(
  input: UpdateEmployeeProjectProgressInput,
): Promise<EmployeeProjectProgressReceipt> {
  return httpPost<EmployeeProjectProgressReceipt>('/employees/projects', input, { noStore: true, requiredReceiptId: 'commandId' });
}

/** GET /api/employees（白名单 2；仅 identityOnly && canManageEmployees 或正式 Admin 可调）。 */
export function fetchEmployees(signal?: AbortSignal): Promise<EmployeeDirectoryData> {
  return httpGet<EmployeeDirectoryData>('/employees', { noStore: true, signal });
}

/** POST /api/employees（白名单 2；开通员工账号，返回 { id, notification }）。 */
export function createEmployee(input: CreateEmployeeInput): Promise<EmployeeOperationReceipt> {
  return httpPost<EmployeeOperationReceipt>('/employees', input, { requiredReceiptId: 'id' });
}

/** POST /api/employees/:id/cancel（白名单 3；撤销待激活员工占座）。 */
export function cancelEmployee(id: string, input: EmployeeActionInput): Promise<EmployeeOperationReceipt> {
  return httpPost<EmployeeOperationReceipt>(`/employees/${encodeURIComponent(id)}/cancel`, input, { requiredReceiptId: 'id' });
}

/** POST /api/employees/:id/resend（白名单 3；notificationAvailable=false 时前端须禁点防 503）。 */
export function resendEmployeeNotice(id: string, input: EmployeeActionInput): Promise<EmployeeOperationReceipt> {
  return httpPost<EmployeeOperationReceipt>(`/employees/${encodeURIComponent(id)}/resend`, input, { requiredReceiptId: 'id' });
}

/** POST /api/employees/:id/pause（白名单 4；停权即刻吊销会话并断 SSE，必带 64 位 statusVersion）。 */
export function pauseEmployee(id: string, input: EmployeeStatusChangeInput): Promise<EmployeeOperationReceipt> {
  return httpPost<EmployeeOperationReceipt>(`/employees/${encodeURIComponent(id)}/pause`, input, { requiredReceiptId: 'id' });
}

/** POST /api/employees/:id/resume（白名单 4；恢复员工，必带 64 位 statusVersion）。 */
export function resumeEmployee(id: string, input: EmployeeStatusChangeInput): Promise<EmployeeOperationReceipt> {
  return httpPost<EmployeeOperationReceipt>(`/employees/${encodeURIComponent(id)}/resume`, input, { requiredReceiptId: 'id' });
}

/** POST /api/employees/:id/assign（白名单 4；仅 owner 可调，定岗并断开旧权 SSE）。 */
export function assignEmployee(id: string, input: EmployeeAssignInput): Promise<EmployeeOperationReceipt> {
  return httpPost<EmployeeOperationReceipt>(`/employees/${encodeURIComponent(id)}/assign`, input, { requiredReceiptId: 'id' });
}

// The enterprise shell must never fall back to ordinary member or canonical reads.
const customerPath = '/employees/customers';
export const restrictedCustomers = {
  list(cursor: string | undefined, signal: AbortSignal) {
    return httpGet<{ items: { leadId: string; companyName: string }[]; nextCursor: string | null }>(
      customerPath, { params: cursor ? { cursor } : {}, noStore: true, signal });
  },
  detail(leadId: string, signal: AbortSignal) {
    return httpGet<{ leadId: string; deliveries?: { qualifiedLeadId: string; deliveredAt: string }[] }>(
      customerPath + '/' + encodeURIComponent(leadId), { noStore: true, signal });
  },
  delivery(leadId: string, qualifiedLeadId: string, signal: AbortSignal) {
    return httpGet<{ leadId: string; qualifiedLeadId: string; companyChannels: { kind: string; value: string }[] }>(
      customerPath + '/' + encodeURIComponent(leadId) + '/deliveries/' + encodeURIComponent(qualifiedLeadId),
      { noStore: true, signal });
  },
};
