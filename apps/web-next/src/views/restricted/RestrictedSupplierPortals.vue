<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { restrictedCustomers } from '@/api/domains/restricted';
import { queryKeys } from '@/api/query-keys';
import { useSessionStore } from '@/stores/session';
import { isSupplierPortalUrl } from '../../../../../packages/shared/src/qualified-delivery';

const { t, locale } = useI18n();
const session = useSessionStore();
const open = ref(false);
const cursor = ref<string>();
const lead = ref('');
const delivery = ref('');
const enabled = computed(() => session.isIdentityOnly && open.value);
const options = { retry: false, staleTime: 0, gcTime: 0 } as const;
const customers = useQuery({
  ...options, enabled,
  queryKey: computed(() => queryKeys.restricted.portalCustomers(session.sessionGeneration, cursor.value)),
  queryFn: ({ signal }) => restrictedCustomers.list(cursor.value, signal),
});
const page = computed(() => enabled.value && customers.isSuccess.value && !customers.isFetching.value
  ? customers.data.value : undefined);
const currentLead = computed(() => page.value?.items.some(item => item.leadId === lead.value) ? lead.value : '');
const detail = useQuery({
  ...options, enabled: computed(() => !!currentLead.value),
  queryKey: computed(() => queryKeys.restricted.portalLead(session.sessionGeneration, currentLead.value)),
  queryFn: ({ signal }) => restrictedCustomers.detail(currentLead.value, signal),
});
const deliveries = computed(() => currentLead.value && detail.isSuccess.value && !detail.isFetching.value &&
  detail.data.value?.leadId === currentLead.value ? detail.data.value.deliveries ?? [] : []);
const currentDelivery = computed(() => deliveries.value.some(row => row.qualifiedLeadId === delivery.value) ? delivery.value : '');
const channels = useQuery({
  ...options, enabled: computed(() => !!currentDelivery.value),
  queryKey: computed(() => queryKeys.restricted.portalDelivery(session.sessionGeneration, currentLead.value, currentDelivery.value)),
  queryFn: ({ signal }) => restrictedCustomers.delivery(currentLead.value, currentDelivery.value, signal),
});
const portals = computed(() => {
  const data = channels.data.value;
  if (!currentDelivery.value || !channels.isSuccess.value || channels.isFetching.value ||
    data?.leadId !== currentLead.value || data.qualifiedLeadId !== currentDelivery.value) return;
  return data.companyChannels.filter(item => item.kind === 'supplier_portal' && isSupplierPortalUrl(item.value));
});
watch(() => session.sessionGeneration, () => { open.value = false; });
watch(open, () => { cursor.value = undefined; lead.value = ''; delivery.value = ''; });
watch(cursor, () => { lead.value = ''; });
watch(lead, () => { delivery.value = ''; });
</script>

<template>
  <section class="space-y-3 rounded-xl border border-border-subtle p-4 text-sm" data-gs="restricted-portals">
    <button type="button" class="font-medium text-brand-ink" :aria-expanded="open" @click="open = !open">
      {{ t('restricted.portals.title') }}
    </button>
    <div v-if="enabled" class="flex flex-wrap items-center gap-3">
      <select v-if="page?.items.length" v-model="lead" class="max-w-full rounded-lg border border-border-subtle p-2"
        :aria-label="t('restricted.portals.customer')">
        <option value="">{{ t('restricted.portals.customer') }}</option>
        <option v-for="item in page.items" :key="item.leadId" :value="item.leadId">{{ item.companyName }}</option>
      </select>
      <button v-if="page?.nextCursor" type="button" @click="cursor = page.nextCursor">{{ t('restricted.portals.next') }}</button>
      <select v-if="deliveries.length" v-model="delivery" class="max-w-full rounded-lg border border-border-subtle p-2"
        :aria-label="t('restricted.portals.delivery')">
        <option value="">{{ t('restricted.portals.delivery') }}</option>
        <option v-for="row in deliveries" :key="row.qualifiedLeadId" :value="row.qualifiedLeadId">
          {{ new Date(row.deliveredAt).toLocaleString(locale) }}
        </option>
      </select>
      <span v-if="customers.isFetching.value || detail.isFetching.value || channels.isFetching.value">{{ t('common.loading') }}</span>
      <span v-else-if="customers.isError.value || detail.isError.value || channels.isError.value">{{ t('restricted.portals.unavailable') }}</span>
      <span v-else-if="!page?.items.length || (currentLead && !deliveries.length) || portals?.length === 0">{{ t('restricted.portals.empty') }}</span>
      <a v-for="item in portals" :key="item.value" :href="item.value" target="_blank" rel="noopener noreferrer"
        class="break-all text-brand-ink underline">{{ item.value }}</a>
    </div>
  </section>
</template>
