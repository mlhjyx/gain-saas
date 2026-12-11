import type { ChannelCapabilities } from '#/api/channels';

import { computed, shallowRef } from 'vue';
import { useUserStore } from '@vben/stores';
import { defineStore } from 'pinia';

import { channelsApi } from '#/api/channels';

const useChannelCapabilityStore = defineStore('gainos-channel-capabilities', () => {
  const scope = shallowRef('');
  const data = shallowRef<ChannelCapabilities | null>(null);
  let pending: Promise<ChannelCapabilities | null> | undefined;
  let sequence = 0;

  function load(key: string, force: boolean): Promise<ChannelCapabilities | null> {
    if (key !== scope.value) {
      scope.value = key;
      data.value = null;
      pending = undefined;
      sequence += 1;
    }
    if (!key) return Promise.resolve(null);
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

  return { data, load, scope };
});

export function useChannelCapabilities() {
  const userStore = useUserStore();
  const store = useChannelCapabilityStore();
  const identity = computed(() => {
    const info = userStore.userInfo;
    return info?.userId ? [info.userId, ...(info.roles ?? []).slice().sort()].join(':') : '';
  });
  const capabilities = computed(() => store.scope === identity.value ? store.data : null);
  const providers = computed(() => capabilities.value?.publishing.providers ?? []);
  const publishing = computed(() => capabilities.value?.publishing.enabled === true);
  const personalWhatsApp = computed(() => capabilities.value?.personalWhatsApp ?? { enabled: false, state: '' });
  const settings = computed(() => publishing.value || personalWhatsApp.value.enabled);
  const maxTargetsOf = (provider: string | undefined) => {
    const maxTargets = providers.value.find((item) => item.provider === provider)?.limits.maxTargets;
    return typeof maxTargets === 'number' && Number.isSafeInteger(maxTargets) && maxTargets > 1 ? maxTargets : 1;
  };
  const refresh = (force = false) => store.load(identity.value, force);
  return { capabilities, identity, maxTargetsOf, personalWhatsApp, providers, publishing, refresh, settings };
}
