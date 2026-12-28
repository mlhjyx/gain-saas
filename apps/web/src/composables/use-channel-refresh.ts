import { nextTick, onMounted, onUnmounted, type Ref, watch } from 'vue';

import { createRealtimeEventBus } from './use-realtime-events';

export const channelEventBus = createRealtimeEventBus({ url: '/api/channels/events' });

export interface ChannelChange {
  resourceId: string;
  resourceType: 'channel_account' | 'publish_batch' | 'publish_task';
  version: number;
}

export function useChannelRefresh(
  refresh: () => void | Promise<void>,
  change: (event: ChannelChange) => void,
  options?: { initialLoadFor: Ref<string> },
) {
  const versions = new Map<string, { eventId: string; version: number }>();
  let unsubscribe: (() => void) | undefined;
  let task: ReturnType<typeof channelEventBus.registerVisibilityTask> | undefined;

  let fallback: ReturnType<typeof setTimeout> | undefined;
  function sync() {
    clearTimeout(fallback);
    return refresh();
  }

  if (options) {
    watch(options.initialLoadFor, async (identity) => {
      versions.clear();
      // 先让各调用方清理旧身份，单次更新内退出再登录同一身份也要重新加载。
      await nextTick();
      if (identity && unsubscribe && identity === options.initialLoadFor.value) void sync();
    }, { flush: 'sync' });
  }

  onMounted(() => {
    unsubscribe = channelEventBus.subscribe('channel.resource.updated', ({ data, id }) => {
      const { resourceId, resourceType, version } = data;
      if (typeof resourceId !== 'string' || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
        || (resourceType !== 'channel_account' && resourceType !== 'publish_batch' && resourceType !== 'publish_task')) return;
      const key = resourceType + ':' + resourceId;
      const previous = versions.get(key);
      if (previous && version < previous.version) return;
      // A comment or metrics edit sends a fresh event without changing the successful publish task.
      if (previous?.version === version
        && (resourceType !== 'publish_task' || data.status !== 'succeeded' || !id || previous.eventId === id)) return;
      if (!previous && versions.size >= 256) versions.delete(versions.keys().next().value!);
      versions.set(key, { eventId: id, version });
      change({ resourceId, resourceType, version });
    });
    task = channelEventBus.registerVisibilityTask({
      name: 'channel-results',
      intervalMs: 20_000,
      disconnectedIntervalMs: 8_000,
      tick: sync,
    });
    // 首次订阅后再取快照，减少建连前的变更窗口。慢连接或断网不阻塞首屏。
    if (options) {
      if (channelEventBus.state.value === 'connecting') fallback = setTimeout(sync, 150);
      else void sync();
    }
  });

  watch(channelEventBus.state, (state) => {
    if (state === 'connected' && unsubscribe) void sync();
  });

  onUnmounted(() => {
    clearTimeout(fallback);
    unsubscribe?.();
    unsubscribe = undefined;
    task?.stop();
  });
}
