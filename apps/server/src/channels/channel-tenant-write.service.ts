import { isRecoveryHeld } from '../shared/recovery-hold.js';
import { ForbiddenException, HttpException, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PoolClient } from 'pg';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { ChannelDatabase, channelDatabaseErrorCode } from './persistence/channel-database.js';

export type ChannelWriteActor = Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'jti' | 'exp'>;
export type ActiveBinding = { publishing_enabled: boolean; status: string; actorRole: string };

@Injectable()
export class ChannelTenantWrite {
  private readonly logger = new Logger(ChannelTenantWrite.name);

  constructor(private readonly prisma: PrismaService, private readonly database: ChannelDatabase) {}

  async run<T>(
    actor: ChannelWriteActor,
    write: (client: PoolClient, binding: ActiveBinding, main: Prisma.TransactionClient) => Promise<T>,
    options: { requireAdmin?: boolean; disabled: () => HttpException },
  ): Promise<T> {
    if (isRecoveryHeld(actor.workspaceId)) {
      throw new ServiceUnavailableException({ error: { code: 'RECOVERY_HOLD', message: '恢复核对中，渠道操作已暂停' } });
    }
    if (!this.database.configured) throw options.disabled();
    try {
      return await this.prisma.withWorkspace(actor.workspaceId, async (main) => {
        await lockFollowupClass(main, actor.workspaceId, 'shared');
        const workspace = await main.workspace.findUnique({
          where: { id: actor.workspaceId },
          select: { status: true },
        });
        if (workspace?.status !== 'ACTIVE') {
          throw new ForbiddenException({ error: { code: 'WORKSPACE_DISABLED', message: '当前工作空间已停用' } });
        }

        await main.$executeRaw`
          SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'), hashtext(${actor.workspaceId}))
        `;
        const membership = await main.membership.findFirst({
          where: {
            workspaceId: actor.workspaceId, userId: actor.userId, status: 'active', user: { status: 'active' },
          },
          select: { role: true },
        });
        if (!membership) {
          throw new UnauthorizedException({ error: { code: 'NOT_A_MEMBER', message: '工作空间成员资格已失效' } });
        }
        if (options.requireAdmin && membership.role !== 'admin') {
          throw new ForbiddenException({ error: { code: 'ADMIN_REQUIRED', message: '该操作需要管理员权限' } });
        }

        // Revocation updates this same row. Keep the share lock until the channel write commits.
        const session = await main.$queryRaw<{ jti: string }[]>`
          SELECT jti FROM public.session
           WHERE jti = ${actor.jti} AND realm = 'tenant' AND subject_type = 'user' AND subject_id = ${actor.userId}
             AND (workspace_id = ${actor.workspaceId}::uuid OR workspace_id IS NULL)
             AND revoked_at IS NULL AND (expires_at AT TIME ZONE 'UTC') > clock_timestamp()
             AND ${actor.exp} > extract(epoch FROM clock_timestamp())
           FOR SHARE
        `;
        if (session.length !== 1) {
          throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话已失效，请重新登录' } });
        }

        return this.database.transaction(async (client) => {
          const { rows: [binding] } = await client.query<{ publishing_enabled: boolean; status: string }>(`
            SELECT status, publishing_enabled FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
          `, [actor.workspaceId]);
          if (binding?.status !== 'active') throw options.disabled();
          return write(client, { ...binding, actorRole: membership.role }, main);
        });
      }, { requireTopLevel: true, timeout: 12_000 });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('渠道事务失败 ' + channelDatabaseErrorCode(error));
      throw new ServiceUnavailableException({ error: { code: 'CHANNEL_STORAGE_UNAVAILABLE', message: '渠道存储暂不可用' } });
    }
  }
}
