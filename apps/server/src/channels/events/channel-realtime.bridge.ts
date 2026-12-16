import { recoveryConfigured } from '../../shared/recovery-hold.js';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type Redis from 'ioredis';
import { RealtimeEventsService } from '../../tenant/realtime-events.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { channelEventTopic, readChannelEvent } from './channel-event.js';
import { channelRedisConnection } from './channel-event-publisher.service.js';

/** CH-25：把渠道 Redis 资源事件桥接到租户 SSE（REST 仍是权威对账源）。 */
@Injectable()
export class ChannelRealtimeBridge implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChannelRealtimeBridge.name);
  private subscriber: Redis | undefined;

  constructor(
    private readonly realtime: RealtimeEventsService,
    @Inject(CHANNEL_CONFIG) private readonly config: ChannelConfig,
  ) {}

  onModuleInit(): void {
    if (recoveryConfigured()) return;
    if (!this.config.redisUrl) return;
    const connection = channelRedisConnection(this.config.redisUrl, ChannelRealtimeBridge.name);
    if (!connection) return;
    this.subscriber = connection;
    void connection.subscribe(channelEventTopic).catch(() => {
      this.logger.warn('渠道实时事件订阅不可用');
    });
    connection.on('message', (topic: string, raw: string) => {
      if (topic !== channelEventTopic) return;
      const event = readChannelEvent(raw);
      if (!event) return;
      this.realtime.publishChannel(event.workspaceId, event.eventId, {
        resourceType: event.resourceType, resourceId: event.resourceId,
        status: event.status, version: event.version,
      });
    });
  }

  onModuleDestroy(): void {
    this.subscriber?.disconnect();
    this.subscriber = undefined;
  }
}