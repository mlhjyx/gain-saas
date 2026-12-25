import type { ChannelCapabilities } from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';

import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import { useUserStore } from '@vben/stores';
import { defineStore } from 'pinia';

import { channelsApi } from '#/api/channels';

const useChannelCapabilityStore = defineStore('gainos-channel-capabilities', () => {
  const userStore = useUserStore();
  const identity = computed(() => {
    const info = userStore.userInfo as GainosUserInfo | null;
    return info?.userId && info.workspaceId
      ? JSON.stringify([info.userId, info.workspaceId, [...(info.roles ?? [])].sort()])
      : '';
  });
  const data = shallowRef<ChannelCapabilities | null>(null);
  let pending: {
    controller: AbortController;
    owners: Set<symbol>;
    result: Promise<ChannelCapabilities | null>;
  } | undefined;

  function $reset() {
    pending?.controller.abort();
    pending = undefined;
    data.value = null;
  }

  watch(identity, $reset, { flush: 'sync' });

  // 菜单、设置与发布页可能共享同一请求。只有最后一个调用方离开才取消。
  function release(owner: symbol) {
    if (!pending?.owners.delete(owner) || pending.owners.size) return;
    pending.controller.abort();
    pending = undefined;
  }

  function load(force: boolean, owner: symbol): Promise<ChannelCapabilities | null> {
    if (!identity.value) return Promise.resolve(null);
    if (pending) {
      pending.owners.add(owner);
      return pending.result;
    }
    if (!force && data.value) return Promise.resolve(data.value);

    const controller = new AbortController();
    const result = channelsApi.capabilities({ signal: controller.signal }).then((value) => {
      if (controller.signal.aborted) return null;
      data.value = value;
      return value;
    }).catch(() => null).finally(() => {
      if (pending?.controller === controller) pending = undefined;
    });
    pending = { controller, owners: new Set([owner]), result };
    return result;
  }

  return { $reset, data, identity, load, release };
});

export function useChannelCapabilities() {
  const store = useChannelCapabilityStore();
  const identity = computed(() => store.identity);
  const capabilities = computed(() => store.data);
  const providers = computed(() => capabilities.value?.publishing.providers ?? []);
  const publishing = computed(() => capabilities.value?.publishing.enabled === true);
  const draftsAvailable = computed(() => capabilities.value?.publishing.draftsAvailable === true);
  const historyAvailable = computed(() =>
    capabilities.value?.publishing.historyAvailable === true || publishing.value,
  );
  const personalWhatsApp = computed(() => capabilities.value?.personalWhatsApp ?? { enabled: false, state: '' });
  const settings = computed(() => publishing.value || personalWhatsApp.value.enabled);
  const maxTargetsOf = (provider: string | undefined) => {
    const maxTargets = providers.value.find((item) => item.provider === provider)?.limits.maxTargets;
    return typeof maxTargets === 'number' && Number.isSafeInteger(maxTargets) && maxTargets > 1 ? maxTargets : 1;
  };
  const owner = Symbol();
  onScopeDispose(() => store.release(owner));
  const refresh = (force = false) => store.load(force, owner);
  return {
    capabilities,
    draftsAvailable,
    historyAvailable,
    identity,
    maxTargetsOf,
    personalWhatsApp,
    providers,
    publishing,
    refresh,
    settings,
  };
}
