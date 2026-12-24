import type { CompanyPosition } from './core/user';
import type { Project } from './purchases';

import { requestClient } from './request';

export type EmployeeProject = Pick<Project, 'id' | 'title' | 'state' | 'nextStep' | 'version'> & {
  canEdit: boolean;
};

export interface EmployeeProjects {
  items: EmployeeProject[];
  total: number;
  nextCursor: string | null;
  position: Exclude<CompanyPosition, 'member'>;
  scope: 'self' | 'department' | 'enterprise';
}

type Receipt = { projectId: string; version: number; commandId: string };
const path = '/employees/projects';
const options = { silentErrorToast: true, timeout: 20_000 };

export async function getEmployeeProjects(position: EmployeeProjects['position'], cursor?: string) {
  const page = await requestClient.get<EmployeeProjects>(path, {
    ...options, params: { limit: 25, cursor },
  });
  if (page?.position !== position || !['self', 'department', 'enterprise'].includes(page.scope) ||
      !Number.isSafeInteger(page.total) || page.total < 0 ||
      !(page.nextCursor === null || (typeof page.nextCursor === 'string' && page.nextCursor)) ||
      !Array.isArray(page.items) || !page.items.every(row =>
        row && typeof row.id === 'string' && row.id && typeof row.title === 'string' &&
        ['pending', 'accepted', 'quoted', 'won', 'lost', 'review'].includes(row.state) &&
        typeof row.nextStep === 'string' && Number.isSafeInteger(row.version) && row.version > 0
      )) {
    throw new Error('Invalid employee project page');
  }
  return page;
}

export async function updateEmployeeProject(input: Receipt & { nextStep: string }) {
  const result = await requestClient.post<Receipt>(path, input, options);
  if (result?.projectId !== input.projectId || result.commandId !== input.commandId ||
      result.version !== input.version + 1) {
    throw new Error('Invalid employee project receipt');
  }
  return result;
}
