import type { QueryClient } from '@tanstack/vue-query';
import { z } from 'zod';
import { queryKeys } from '@/api/query-keys';
import type { EmployeeDirectoryData, EmployeeDirectoryItem } from '@/api/domains/restricted';
import type { TeamMemberItem } from '@/api/domains/settings';

export function mayCreateEmployee(directory?: EmployeeDirectoryData | null) {
  return !!directory && !directory.statusOnly && !!directory.positions?.length &&
    typeof directory.seats?.available === 'number' && directory.seats.available > 0;
}

// /auth/session and /members both return the same unique User.email.
// /employees masks that field, so join its row only by the membership ID.
// A cached purchase board can corroborate the result but is never required.
export function currentAdminMembership(
  client: QueryClient, email: string | undefined, members: readonly TeamMemberItem[],
): string | undefined {
  const ids = new Set<string>();
  if (email && !/[*•…\s]/u.test(email) && /^[^@]+@[^@]+\.[^@]+$/.test(email)) {
    const matching = members.filter(member => member.email === email);
    if (matching.length > 1) return;
    const account = matching[0];
    if (account) {
      if (account.role !== 'admin' || !z.uuid().safeParse(account.id).success) return;
      ids.add(account.id);
    }
  }
  for (const { queryKey, state } of client.getQueryCache().findAll({ queryKey: queryKeys.purchases.list() })) {
    if (state.status !== 'success' || state.isInvalidated || state.fetchStatus !== 'idle') continue;
    const data = state.data;
    if (!data || typeof data !== 'object') continue;
    const boards: unknown[] = queryKey.at(-1) === 'pages' && 'pages' in data && Array.isArray(data.pages)
      ? data.pages : queryKey.at(-1) === 'inbox' && 'board' in data ? [data.board] : [];
    for (const board of boards) {
      if (!board || typeof board !== 'object' || !('canManage' in board) || board.canManage !== true ||
          !('membershipId' in board)) return;
      const id = z.uuid().safeParse(board.membershipId);
      if (!id.success) return;
      ids.add(id.data);
    }
  }
  return ids.size === 1 ? ids.values().next().value : undefined;
}

// Membership and login account must both be active. The directory uses masked emails.
export function employeeStatus(row?: EmployeeDirectoryItem) {
  if (!row) return 'unknown';
  const status = row.status?.toLowerCase();
  return (status === 'active' ? row.accountStatus?.toLowerCase() : status) || 'unknown';
}

export function canResendNotice(directory: EmployeeDirectoryData | undefined, target: EmployeeDirectoryItem) {
  if (!directory?.notificationAvailable || directory.statusOnly) return false;
  const row = directory.employees.find(emp => emp.id === target.id);
  return !!row && row.canResend === true && row.status === 'pending_activation' &&
    row.accountStatus === 'pending_activation' && row.notification !== 'pending' &&
    row.email === target.email && row.name === target.name && row.position === target.position &&
    row.notification === target.notification;
}
