import type { Lead } from '#/api/gainos';
import type { LeadWhatsAppConversation } from '#/api/lead-whatsapp';
import type { InjectionKey, Ref } from 'vue';

import { computed, onScopeDispose, provide, ref, watch } from 'vue';
import { useEventListener, useIntervalFn } from '@vueuse/core';
import { useUserStore } from '@vben/stores';
import { channelsApi } from '#/api/channels';
import { requestClient } from '#/api/request';

type State = 'none' | LeadWhatsAppConversation['status'];
type Bucket = 'none' | 'waiting' | 'replied' | 'attention' | 'sending' | 'all';
type Recent = { status: State; at: string | null };
type Results = { allowedLeadIds: string[]; items: (LeadWhatsAppConversation & { leadId: string })[] };
export const waListKey: InjectionKey<{ latest: Ref<Map<string, Recent>>; reload: () => void }> = Symbol('lead-wa-list');

function bucket(status: State): Bucket {
  switch (status) {
    case 'sent': case 'delivered': case 'read': case 'submitted': return 'waiting';
    case 'incoming': case 'replied': return 'replied';
    case 'failed': case 'unknown': return 'attention';
    case 'sending': return 'sending';
    default: return 'none';
  }
}

export function useLeadWaList(leads: Ref<Lead[]>) {
  const user = useUserStore();
  const latest = ref(new Map<string, Recent>());
  const filter = ref<Bucket>('all');
  const enabled = ref(false);
  const failed = ref(false);
  const ids = computed(() => leads.value.filter(l => ['QUALIFIED','CONTACTED','CONVERTED'].includes(l.status ?? '')).map(l => l.id));
  let sequence = 0;
  let loading = false;
  async function reload() {
    const request = ++sequence;
    const current = ids.value;
    if (!current.length) return;
    loading = true;
    try {
      const capability = await channelsApi.capabilities();
      if (sequence !== request) return;
      enabled.value = capability.personalWhatsApp.enabled;
      if (!enabled.value) {
        latest.value = new Map();
        filter.value = 'all';
        return;
      }
      const next = new Map<string, Recent>();
      for (let i = 0; i < current.length; i += 100) {
        const leadIds = current.slice(i, i + 100);
        const data = await requestClient.post<Results>('/channels/chat/leads/whatsapp-progress', { leadIds }, { silentErrorToast: true } as Record<string, unknown>);
        if (sequence !== request) return;
        for (const id of data.allowedLeadIds) {
          if (!leadIds.includes(id)) continue;
          const recent = data.items.find(row => row.leadId === id);
          next.set(id, recent ? { status: recent.status, at: recent.at } : { status: 'none', at: null });
        }
      }
      failed.value = false;
      latest.value = next;
    } catch {
      if (sequence !== request) return;
      failed.value = true;
      latest.value = new Map();
      filter.value = 'all';
    } finally {
      if (sequence === request) loading = false;
    }
  }
  watch([ids, () => user.userInfo], () => {
    latest.value = new Map();
    failed.value = enabled.value = loading = false;
    filter.value = 'all';
    void reload();
  }, { immediate: true, flush: 'sync' });
  const refresh = () => {
    if (!document.hidden && !loading && ids.value.length) void reload();
  };
  useEventListener(window, 'focus', refresh);
  useIntervalFn(refresh, 60_000);
  onScopeDispose(() => { sequence++; });
  provide(waListKey, { latest, reload });
  return { filter, enabled, failed, reload, matches(id: string) {
    const recent = latest.value.get(id);
    return filter.value === 'all' || Boolean(recent && bucket(recent.status) === filter.value);
  } };
}
