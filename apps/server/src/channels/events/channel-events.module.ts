import { Module } from '@nestjs/common';
import { RealtimeEventsModule } from '../../tenant/realtime-events.module.js';
import { ChannelConfigModule } from '../channel-config.js';
import { ChannelsPersistenceModule } from '../persistence/channels-persistence.module.js';
import { ChannelChanges } from './channel-changes.service.js';
import { ChannelEventPublisher } from './channel-event-publisher.service.js';
import { ChannelRealtimeBridge } from './channel-realtime.bridge.js';

@Module({
  imports: [ChannelConfigModule, ChannelsPersistenceModule, RealtimeEventsModule],
  providers: [ChannelEventPublisher, ChannelChanges, ChannelRealtimeBridge],
  exports: [ChannelChanges],
})
export class ChannelEventsModule {}
