import { Module } from '@nestjs/common';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelsRuntimeModule } from '../runtime/channels-runtime.module.js';
import { ChannelAssetCleanup } from './channel-asset-cleanup.service.js';
import { ChannelAssetRepository } from './channel-asset.repository.js';
import { ChannelAssetService } from './channel-asset.service.js';

@Module({
  imports: [ChannelsPersistenceModule, ChannelsRuntimeModule],
  providers: [ChannelAssetRepository, ChannelAssetService, ChannelAssetCleanup],
  exports: [ChannelAssetService, ChannelAssetCleanup],
})
export class ChannelAssetsModule {}
