import { HttpException } from '@nestjs/common';
import type { AppConfig } from '../config/configuration.js';

// Both approval and consumption use this rollout check. It grants no access
// by itself and must not depend on the task or organization readers.
export function employeeSharingEnabled(config: AppConfig | undefined, workspaceId: string): boolean {
  return config?.EMPLOYEE_ORGANIZATION_ENABLED === true &&
    Array.isArray(config.EMPLOYEE_ORGANIZATION_WORKSPACES) &&
    config.EMPLOYEE_ORGANIZATION_WORKSPACES.includes(workspaceId) &&
    config.EMPLOYEE_SHARING_ENABLED === true &&
    Array.isArray(config.EMPLOYEE_SHARING_WORKSPACES) &&
    config.EMPLOYEE_SHARING_WORKSPACES.includes(workspaceId);
}

const status = {
  VALIDATION_ERROR: 400,
  AUTH_REQUIRED: 401,
  COMPANY_ACCESS_PENDING: 403,
  EMPLOYEE_SHARING_DENIED: 403,
  NOT_FOUND: 404,
  REQUEST_CONFLICT: 409,
  SHARING_CHANGED: 409,
  EMPLOYEE_SHARING_UNAVAILABLE: 503,
} as const;

export class SharingError extends HttpException {
  constructor(readonly reason: keyof typeof status) {
    super({ error: { code: reason } }, status[reason]);
  }
}

export function rejectSharing(reason: keyof typeof status): never {
  throw new SharingError(reason);
}
