import type { ChannelCapabilities } from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';

import { computed, shallowRef, watch } from 'vue';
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
  let pending: Promise<ChannelCapabilities | null> | undefined;
  let sequence = 0;

  function $reset() {
    sequence += 1;
    pending = undefined;
    data.value = null;
  }

  watch(identity, $reset, { flush: 'sync' });

  function load(force: boolean): Promise<ChannelCapabilities | null> {
    if (!identity.value) return Promise.resolve(null);
    if (pending) return pending;
    if (!force && data.value) return Promise.resolve(data.value);

    const request = ++sequence;
    pending = channelsApi.capabilities().then((value) => {
      if (sequence !== request) return null;
      data.value = value;
      return value;
    }).catch(() => null).finally(() => {
      if (sequence === request) pending = undefined;
    });
    return pending;
  }

  return { $reset, data, identity, load };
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
  const refresh = (force = false) => store.load(force);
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
