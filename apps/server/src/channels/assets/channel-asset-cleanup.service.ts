import { Injectable } from '@nestjs/common';
import { ChannelPublishStorage } from '../runtime/channel-publish-storage.js';
import { ChannelAssetRepository } from './channel-asset.repository.js';

@Injectable()
export class ChannelAssetCleanup {
  constructor(
    private readonly repository: ChannelAssetRepository,
    private readonly storage: ChannelPublishStorage,
  ) {}

  async tick(): Promise<void> {
    if (!this.storage.configured) return;
    // 先检查是否有超过宽限期的无引用孤立已校验素材，标记后统一走下方安全清理流。
    await this.repository.markOrphanVerifiedForCleanup().catch(() => false);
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
