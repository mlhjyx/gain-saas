import { onMounted, onUnmounted, watch } from 'vue';

import { createRealtimeEventBus } from './use-realtime-events';

export const channelEventBus = createRealtimeEventBus({ url: '/api/channels/events' });

export interface ChannelChange {
  resourceId: string;
  resourceType: 'channel_account' | 'publish_batch' | 'publish_task';
  version: number;
}

export function useChannelRefresh(refresh: () => void | Promise<void>, change: (event: ChannelChange) => void) {
  const versions = new Map<string, number>();
  let unsubscribe: (() => void) | undefined;
  let task: ReturnType<typeof channelEventBus.registerVisibilityTask> | undefined;

  onMounted(() => {
    unsubscribe = channelEventBus.subscribe('channel.resource.updated', ({ data }) => {
      const { resourceId, resourceType, version } = data;
      if (typeof resourceId !== 'string' || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
        || (resourceType !== 'channel_account' && resourceType !== 'publish_batch' && resourceType !== 'publish_task')) return;
      const key = resourceType + ':' + resourceId;
      if (version <= (versions.get(key) ?? 0)) return;
      if (versions.size >= 256) versions.delete(versions.keys().next().value!);
      versions.set(key, version);
      change({ resourceId, resourceType, version });
    });
    task = channelEventBus.registerVisibilityTask({
      name: 'channel-results',
      intervalMs: 20_000,
      disconnectedIntervalMs: 8_000,
      tick: refresh,
    });
  });

  watch(channelEventBus.state, (state) => {
    if (state === 'connected' && unsubscribe) void refresh();
  });

  onUnmounted(() => {
    unsubscribe?.();
    task?.stop();
  });
}
