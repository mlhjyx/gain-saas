import { computed, shallowReactive } from 'vue';
import { useSessionStore } from '@/stores/session';

// Save only the opaque selection for this lead and buyer in the current session.
// Returning to a profile must not pick a different delivery if the selection expires.
export function useDeliverySelection(leadId: () => string, companyId: () => string) {
  const session = useSessionStore();
  const choices = session.sessionResource('customer-delivery-selection',
    () => shallowReactive(new Map<string, string>()));
  const key = computed(() => JSON.stringify([leadId(), companyId()]));
  return computed({
    get: () => choices.get(key.value) ?? '',
    set: (id: string) => {
      if (!leadId() || !companyId()) return;
      if (id) choices.set(key.value, id);
      else choices.delete(key.value);
    },
  });
}
