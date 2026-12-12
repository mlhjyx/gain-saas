import { Module } from '@nestjs/common';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelPublishStorage } from './channel-publish-storage.js';
import { ChannelReadinessService } from './channel-readiness.service.js';
import { ChannelRuntimeRepository } from './channel-runtime.repository.js';

@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule],
  providers: [ChannelRuntimeRepository, ChannelPublishStorage, ChannelReadinessService],
  exports: [ChannelRuntimeRepository, ChannelReadinessService, ChannelPublishStorage],
})
export class ChannelsRuntimeModule {}
