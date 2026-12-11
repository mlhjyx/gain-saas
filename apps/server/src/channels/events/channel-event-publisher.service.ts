import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { channelEventTopic, readChannelEvent, type ChannelResourceChange } from './channel-event.js';

export function channelRedisConnection(url: string | undefined, label: string): Redis | undefined {
  if (!url) return undefined;
  const logger = new Logger(label);
  try {
    const endpoint = URL.parse(url);
    if (!endpoint || !['redis:', 'rediss:'].includes(endpoint.protocol) || !endpoint.hostname) {
      logger.warn('渠道 Redis 地址无效');
      return undefined;
    }
    const connection = new Redis(url, {
      connectTimeout: 3_000,
      autoResubscribe: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
    });
    let unavailable = false;
    connection.on('error', () => {
      if (!unavailable) logger.warn('渠道 Redis 暂不可用');
      unavailable = true;
    });
    connection.on('ready', () => { unavailable = false; });
    return connection;
  } catch {
    logger.warn('渠道 Redis 配置无效');
    return undefined;
  }
}

@Injectable()
export class ChannelEventPublisher implements OnModuleDestroy {
  private readonly connection: Redis | undefined;

  constructor(@Inject(CHANNEL_CONFIG) config: ChannelConfig) {
    this.connection = channelRedisConnection(config.redisUrl, ChannelEventPublisher.name);
  }

  get ready(): boolean {
    return this.connection?.status === 'ready';
  }

  publish(workspaceId: string, change: ChannelResourceChange): void {
    if (this.connection?.status !== 'ready') return;
    const raw = JSON.stringify({ eventId: randomUUID(), workspaceId, ...change });
    if (!readChannelEvent(raw)) return;
    void this.connection.publish(channelEventTopic, raw).catch(() => {
      // PostgreSQL and REST remain authoritative during a Redis outage.
    });
  }

  onModuleDestroy(): void {
    this.connection?.disconnect();
  }
}
