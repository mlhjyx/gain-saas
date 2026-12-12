import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelTenantWrite, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { accountPlatform, type ChannelProvider } from './account-platforms.js';
import { accountError } from './channel-account-errors.js';

export type AccountActor = ChannelWriteActor;

/**
 * 账号写入口：管理员会话 + 工作空间绑定 + 平台开关。
 * provider 为 null 时（账号级操作在事务内才确定平台）按“工作空间已启用任一平台”校验。
 */
@Injectable()
export class AccountAccess {
  constructor(private readonly tenantWrite: ChannelTenantWrite) {}

  write<T>(
    actor: AccountActor,
    provider: ChannelProvider | null,
    write: (client: PoolClient) => Promise<T>,
    requireEnabled = true,
  ): Promise<T> {
    const label = provider ? accountPlatform(provider).label : '当前渠道平台';
    const disabled = () => accountError(409, 'CHANNEL_PLATFORM_DISABLED', '当前工作空间未启用 ' + label);
    return this.tenantWrite.run(actor, async (client, binding) => {
      if (requireEnabled) {
        const { rows: [flag] } = provider
          ? await client.query<{ enabled: boolean }>(
            'SELECT enabled FROM channels.platform_flags WHERE workspace_id = $1 AND provider = $2',
            [actor.workspaceId, provider],
          )
          : await client.query<{ enabled: boolean }>(
            'SELECT EXISTS (SELECT 1 FROM channels.platform_flags WHERE workspace_id = $1 AND enabled) AS enabled',
            [actor.workspaceId],
          );
        if (!binding.publishing_enabled || !flag?.enabled) throw disabled();
      }
      return write(client);
    }, { requireAdmin: true, disabled });
  }
}
