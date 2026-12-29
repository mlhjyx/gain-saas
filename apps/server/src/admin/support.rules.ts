import type { AdminMemberStorageSnapshot } from '@prisma/client';

export interface SupportMember {
  membershipId: string;
  userId: string;
  email: string;
  role: string;
  status: string;
  accountStatus: string;
  joinedAt: Date;
}

type Snapshot = AdminMemberStorageSnapshot;
const nonnegative = (n: bigint) => n < 0n ? 0n : n;

export function quotaView(row: Snapshot | undefined) {
  if (!row) return {
    source: 'unknown', mode: 'unknown', limitBytes: null, usedBytes: null, reservedBytes: null,
    guaranteedBytes: null, remainingBytes: null, snapshotId: null, observedAt: null, validUntil: null,
  };
  const effective = row.mode === 'disabled' ? 0n : row.limitBytes;
  return {
    mode: row.mode, source: row.source, snapshotId: row.id, observedAt: row.observedAt, validUntil: row.validUntil,
    limitBytes: effective?.toString() ?? null, usedBytes: row.usedBytes.toString(),
    reservedBytes: row.reservedBytes.toString(), guaranteedBytes: row.guaranteedBytes.toString(),
    remainingBytes: effective === null ? null : nonnegative(effective - row.usedBytes - row.reservedBytes).toString(),
  };
}
