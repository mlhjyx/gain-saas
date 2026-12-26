import type { EmployeeDirectoryData } from '@/api/domains/restricted';

export function mayCreateEmployee(directory?: EmployeeDirectoryData | null) {
  return !!directory && !directory.statusOnly && !!directory.positions?.length &&
    typeof directory.seats?.available === 'number' && directory.seats.available > 0;
}

export function selfMembership(rows: { id: string; userId?: string }[], userId?: string) {
  return userId ? rows.find(row => (row.userId ?? row.id) === userId)?.id : undefined;
}
