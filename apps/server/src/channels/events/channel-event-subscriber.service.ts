import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type Redis from 'ioredis';
import { defer, fromEvent, retry, Subscription, switchMap, takeUntil, timer } from 'rxjs';
import { recoveryConfigured } from '../../shared/recovery-hold.js';
import { RealtimeEventsService } from '../../tenant/realtime-events.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { channelEventTopic, readChannelEvent } from './channel-event.js';
import { channelRedisConnection } from './channel-event-publisher.service.js';

@Injectable()
export class ChannelEventSubscriber implements OnModuleDestroy {
  private readonly connection: Redis | undefined;
  private readonly listeners = new Subscription();
  private readonly logger = new Logger(ChannelEventSubscriber.name);

  constructor(
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
    private readonly events: RealtimeEventsService,
  ) {
    if (recoveryConfigured()) return;
    const connection = channelRedisConnection(config.redisUrl, ChannelEventSubscriber.name);
    this.connection = connection;
    if (!connection) return;

    this.listeners.add(fromEvent<[string, string]>(connection, 'message').subscribe(([topic, raw]) => {
      if (topic !== channelEventTopic) return;
      const event = readChannelEvent(raw);
      if (!event) return;
      const { eventId, workspaceId, ...change } = event;
      this.events.publishChannel(workspaceId, eventId, change);
    }));

    // The shared client disables offline queueing and automatic resubscription.
    // Only the Web process subscribes. Each ready connection owns one subscription.
    this.listeners.add(fromEvent(connection, 'ready').pipe(
      switchMap(() => defer(() => connection.subscribe(channelEventTopic)).pipe(
        retry({
          delay: (_error, attempt) => {
            if (attempt === 1) this.logger.warn('渠道实时事件订阅失败，保留页面定时刷新并稍后重试');
            return timer(30_000);
          },
        }),
        takeUntil(fromEvent(connection, 'close')),
      )),
    ).subscribe());
  }

  onModuleDestroy(): void {
    this.listeners.unsubscribe();
    this.connection?.disconnect();
  }
}
