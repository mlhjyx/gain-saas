import { Injectable, Logger } from '@nestjs/common';
import { ChatCommandRepository } from './chat-command.repository.js';
import { ChannelChatStagingStorage } from './channel-chat-staging.storage.js';

/** CH-23 暂存清理债务处理器：按原 workspace/objectKey 重试删除，失败指数退避。 */
@Injectable()
export class ChatCommandStagingCleanup {
  private readonly logger = new Logger(ChatCommandStagingCleanup.name);
  private lastLegacySweepAt = 0;

  constructor(
    private readonly repository: ChatCommandRepository,
    private readonly staging: ChannelChatStagingStorage,
  ) {}

  async tick(): Promise<{ cleaned: number; failed: number }> {
    if (!this.staging.configured) return { cleaned: 0, failed: 0 };
    await this.repository.recordStaleStagingOrphans(7).catch(() => 0);
    // CH-R07：每 30 秒兜底扫描聊天暂存前缀，回收上传后、命令前崩溃留下的无主对象。
    if (Date.now() - this.lastLegacySweepAt >= 30_000) {
      this.lastLegacySweepAt = Date.now();
      const olderThan = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const workspaces = await this.repository.chatStagingWorkspaceIds(20).catch(() => []);
      for (const workspaceId of workspaces) {
        const stale = await this.staging.listStaleObjects(workspaceId, olderThan).catch(() => []);
        for (const object of stale) {
          await this.repository.recordStagingOrphanIfAbsent(workspaceId, object.key, 'cleanup_retry').catch(() => false);
        }
      }
    }
    const orphans = await this.repository.claimStagingOrphans(20);
    let cleaned = 0;
    let failed = 0;
    for (const orphan of orphans) {
      try {
        await this.staging.deleteObject(orphan.workspace_id, orphan.object_key);
        await this.repository.markStagingOrphanCleaned(orphan.id);
        cleaned += 1;
      } catch {
        await this.repository.markStagingOrphanFailed(orphan.id, 'CHAT_STAGING_DELETE_FAILED').catch(() => undefined);
        failed += 1;
      }
    }
    if (failed) this.logger.warn('聊天暂存清理仍有债务 ' + failed);
    return { cleaned, failed };
  }
}
