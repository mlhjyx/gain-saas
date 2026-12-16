import { recoveryConfigured } from '../../shared/recovery-hold.js';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type Redis from 'ioredis';
import { RealtimeEventsService } from '../../tenant/realtime-events.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { channelEventTopic, readChannelEvent } from './channel-event.js';
import { channelRedisConnection } from './channel-event-publisher.service.js';

@Injectable()
export class ChannelEventSubscriber implements OnModuleDestroy {
  private readonly connection: Redis | undefined;

  constructor(
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
    private readonly events: RealtimeEventsService,
  ) {
    if (recoveryConfigured()) return;
    const connection = channelRedisConnection(config.redisUrl, ChannelEventSubscriber.name);
    this.connection = connection;
    if (!connection) return;

    connection.on('message', (topic, raw) => {
      if (topic !== channelEventTopic) return;
      const event = readChannelEvent(raw);
      if (!event) return;
      const { eventId, workspaceId, ...change } = event;
      this.events.publishChannel(workspaceId, eventId, change);
    });
    connection.on('ready', () => {
      void connection.subscribe(channelEventTopic).catch(() => undefined);
    });
  }

  onModuleDestroy(): void {
    this.connection?.disconnect();
  }
}
