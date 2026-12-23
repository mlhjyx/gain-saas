import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service.js';

// These ops events point to an approval or purge receipt by ID. Legacy purge
// events with a free-text detail are still eligible for privacy erasure.
export const WORKSPACE_PURGE_AUDIT_REFERENCES = {
  realm: 'ops',
  action: { in: [
    'workspace.purge.approval_requested',
    'workspace.purge.approval_granted',
    'workspace.purge.started',
    'workspace.purge.retried',
    'workspace.purge.failed',
    'workspace.purge',
  ] },
  target: { not: null },
  detail: { equals: Prisma.DbNull },
} satisfies Prisma.AuditLogWhereInput;

/**
 * 控制面审计(A7):注册/登录/登出/邀请/角色变更/移除/工作空间创建与切换全量留痕。
 * SaaS 自查库,不依赖引擎。
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(input: {
    realm: 'tenant' | 'ops' | 'service';
    actorId: string;
    workspaceId?: string | null;
    action: string;
    target?: string;
    detail?: Record<string, unknown>;
  }, onFailure?: () => void): Promise<void> {
    await this.prisma.auditLog
      .create({
        data: {
          // Login audit timestamps are read as UTC by Prisma. Do not let a
          // non-UTC database default shift the time displayed in the roster.
          ...(input.realm === 'tenant' && input.action === 'auth.login' && { at: new Date() }),
          realm: input.realm,
          actorId: input.actorId,
          ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
          action: input.action,
          target: input.realm === 'ops' && /[^\s@]+@[^\s@]+\.[^\s@]+/u.test(input.target ?? '')
            ? null
            : input.target,
          detail: input.detail as Prisma.InputJsonValue | undefined,
        },
      })
      .catch(() => onFailure?.()); // 审计失败不阻断业务，调用方可记后备日志。
  }
}
