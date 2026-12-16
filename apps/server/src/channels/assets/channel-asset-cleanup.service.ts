import { Injectable, Logger } from '@nestjs/common';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { ChannelPublishStorage } from '../runtime/channel-publish-storage.js';
import { ChannelAssetRepository } from './channel-asset.repository.js';

@Injectable()
export class ChannelAssetCleanup {
  private readonly logger = new Logger(ChannelAssetCleanup.name);

  constructor(
    private readonly repository: ChannelAssetRepository,
    private readonly storage: ChannelPublishStorage,
  ) {}

  async tick(): Promise<void> {
    if (!this.storage.configured) return;
    // 先检查是否有超过宽限期的无引用孤立已校验素材，标记后统一走下方安全清理流。
    try {
      await this.repository.markOrphanVerifiedForCleanup();
    } catch (error) {
      this.logger.warn('孤立素材延迟回收扫描失败 ' + channelDatabaseErrorCode(error));
    }
    const claim = await this.repository.claimCleanup();
    if (!claim) return;
    try {
      await this.storage.delete(claim.workspace_id, claim.object_id);
    } catch {
      await this.repository.recordCleanupFailure(claim, 'ASSET_OBJECT_DELETE_FAILED');
      return;
    }
    await this.repository.completeCleanup(claim);
  }
}
