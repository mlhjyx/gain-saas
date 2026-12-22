import { createHash } from 'node:crypto';
import type { AdminMemberStorageSnapshot } from '@prisma/client';
import { allowedActionsForRole } from '../shared/workspace-actions.js';

export interface SupportMember {
  membershipId: string;
  userId: string;
  email: string;
  role: string;
  status: string;
  accountStatus: string;
  joinedAt: Date;
}

export interface Trial {
  userId: string;
  bytes: string;
  draftLimitBytes?: string;
  categoryRemainingBytes?: string;
  snapshotId?: string;
}

type Snapshot = AdminMemberStorageSnapshot;
const nonnegative = (n: bigint) => n < 0n ? 0n : n;
const min = (a: bigint, b: bigint) => a < b ? a : b;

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

/** Arithmetic for a member-owned upload only. This is never an execution or reservation decision. */
export function simulateStorage(member: SupportMember, row: Snapshot | undefined, trial: Trial, at: Date) {
  const snapshot = createHash('sha256').update(JSON.stringify([
    'member-storage-v1', member.userId, member.role, member.status, member.accountStatus, row ?? null,
    trial.bytes, trial.categoryRemainingBytes, trial.draftLimitBytes,
  ], (_, v) => typeof v === 'bigint' ? v.toString() : v)).digest('hex');

  function evaluate(draft?: string) {
    const reasons: string[] = [];
    const blocked = (next: string) => ({ decision: 'blocked', availableBytes: '0', reasons, next });
    if (member.accountStatus !== 'active' || member.status !== 'active' ||
        !allowedActionsForRole(member.role).includes('company.materials.upload')) {
      reasons.push('账号或空间成员未启用，或岗位未获资料上传权限。');
      return blocked('先核对当前成员身份和岗位。');
    }
    if (!row) {
      reasons.push('缺少与当前空间额度一致且有效的成员用量、预占和保留量快照。');
      return { decision: 'unknown', availableBytes: null, reasons, next: '向存储服务核对该成员在本空间的计量记录。' };
    }
    if (row.source === 'isolated') reasons.push('隔离样本，仅供演练。');
    if (trial.snapshotId) reasons.push('使用所选历史容量快照，成员权限按当前状态核验。');
    if (row.mode === 'disabled') {
      reasons.push('该成员被明确禁止新增，个人额度草案不能解除限制。');
      return blocked('请授权人核对禁止新增的依据。');
    }
    const cap = draft !== undefined ? BigInt(draft) : row.limitBytes ?? row.workspaceLimitBytes;
    const personalUse = row.usedBytes + row.reservedBytes;
    const spaceUse = row.workspaceUsedBytes + row.workspaceReservedBytes;
    const unused = nonnegative(row.guaranteedBytes - personalUse);
    const free = nonnegative(row.workspaceLimitBytes - spaceUse - row.othersUnusedBytes);
    if (row.guaranteedBytes > cap || spaceUse + unused + row.othersUnusedBytes > row.workspaceLimitBytes) {
      reasons.push('个人上限或空间总额无法兑现已有保留承诺。');
      return blocked('先核对保留容量和在途占用，暂停净新增。');
    }
    const personal = nonnegative(cap - personalUse);
    const amount = BigInt(trial.bytes);
    let available = min(free, personal);
    reasons.push('空间扣除已用、有效预占与其他成员未用保留量后剩余 ' + free + ' B。');
    reasons.push((draft !== undefined ? '草案个人上限' : row.limitBytes !== null ? '个人上限' : '按共享空间总额计算') +
      '扣除本人占用和预占后剩余 ' + personal + ' B。');
    if (trial.categoryRemainingBytes !== undefined) {
      const category = BigInt(trial.categoryRemainingBytes);
      available = min(available, category);
      reasons.push('按本次输入的类别剩余量 ' + category + ' B 取较小值。');
    }
    const over = amount > available;
    if (over) reasons.push('申请超过可用量 ' + (amount - available) + ' B。');
    return {
      decision: over ? 'blocked' : 'within_limit', availableBytes: available.toString(), reasons,
      next: over ? '核对最小的限制项和在途预占，再清理或申请调整。'
        : '仅字节试算通过，提交时仍须核验实时权限、资料份数、文件类型和单文件限制。',
    };
  }

  return {
    snapshot, snapshotId: row?.id ?? null, observedAt: row?.observedAt ?? at, source: row?.source ?? 'unknown',
    action: 'company.materials.upload', current: evaluate(),
    draft: trial.draftLimitBytes === undefined ? null : evaluate(trial.draftLimitBytes), estimatedCost: null,
  };
}
