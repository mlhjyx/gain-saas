import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service.js';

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
