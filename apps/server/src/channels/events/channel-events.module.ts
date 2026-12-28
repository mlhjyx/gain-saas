import { Module } from '@nestjs/common';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelChanges } from './channel-changes.service.js';
import { ChannelEventPublisher } from './channel-event-publisher.service.js';

// Shared publishers only. The Web-only ChannelsModule owns the Redis-to-SSE subscriber.
@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule],
  providers: [ChannelEventPublisher, ChannelChanges],
  exports: [ChannelChanges],
})
export class ChannelEventsModule {}
