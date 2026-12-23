import type { CompanyPosition } from './core/user';

import { requestClient } from './request';

export type EmployeePosition = Exclude<CompanyPosition, 'owner' | 'member'>;

export interface Employee {
  id: string;
  name: string | null;
  email: string;
  position: CompanyPosition;
  status: 'active' | 'pending_activation' | 'paused';
  accountStatus: string;
  lastLoginAt: string | null;
  canCancel: boolean;
  canResend: boolean;
  canAssign?: boolean;
  needsAssignment?: boolean;
  canPause: boolean;
  canResume: boolean;
  statusVersion: string;
  notification?: EmployeeReceipt['notification'];
}

export interface EmployeeDirectory {
  statusOnly?: boolean;
  seats: { limit: number | null; used: number; reserved: number; available: number | null };
  positions: EmployeePosition[];
  notificationAvailable: boolean;
  employees: Employee[];
}

export type EmployeeAction = { requestId: string } & (
  | { action: 'create'; name: string; email: string; position: EmployeePosition }
  | { action: 'assign'; id: string; statusVersion: string; reason: string; name: string; position: EmployeePosition }
  | { action: 'cancel' | 'resend'; id: string }
  | { action: 'pause' | 'resume'; id: string; statusVersion: string; reason: string }
);

export interface EmployeeReceipt {
  id: string;
  notification: 'unavailable' | 'sent' | 'failed' | 'pending' | 'none';
}

const options = { silentErrorToast: true, timeout: 20_000 };

export async function getEmployees() {
  const result = await requestClient.get<EmployeeDirectory>('/employees', options);
  if (!result?.seats || !Array.isArray(result.positions) || !Array.isArray(result.employees)) {
    throw new Error('Invalid employee list');
  }
  return result;
}

export async function updateEmployee(input: EmployeeAction) {
  const { action, requestId } = input;
  const receipt = input.action === 'create'
    ? await requestClient.post<EmployeeReceipt>('/employees', {
        requestId, name: input.name, email: input.email, position: input.position,
      }, options)
    : await requestClient.post<EmployeeReceipt>(
        `/employees/${encodeURIComponent(input.id)}/${action}`,
        'statusVersion' in input
          ? {
              requestId, statusVersion: input.statusVersion, reason: input.reason,
              ...(input.action === 'assign' && { name: input.name, position: input.position }),
            }
          : { requestId },
        options,
      );
  if (!receipt?.id || (input.action !== 'create' && input.id !== receipt.id) ||
      (action === 'create' || action === 'resend'
        ? !['unavailable', 'sent', 'failed', 'pending'].includes(receipt.notification)
        : receipt.notification !== 'none')) {
    throw new Error('Invalid employee receipt');
  }
  return receipt;
}
