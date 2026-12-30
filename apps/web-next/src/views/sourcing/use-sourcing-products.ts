import { useQuery } from '@tanstack/vue-query';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { CatalogOffering } from '@/api/domains/catalog';
import { queryKeys } from '@/api/query-keys';
import { selectedOfferings } from '../catalog/catalog-products';
import { maxProducts } from './scope';

function options(rows: readonly CatalogOffering[]) {
  return selectedOfferings(rows).filter(item => item.id && item.name?.trim());
}

// Never turn removed products into free-text searches, guess an ID from a
// label, or send a subset of what was reviewed. An empty raw catalog is distinct
// from a populated catalog whose products were all deselected.
function matches(rows: readonly CatalogOffering[], ids: readonly string[], names: readonly string[]) {
  if (!rows.length) return !ids.length && names.length <= maxProducts;
  if (!ids.length || ids.length > maxProducts || new Set(ids).size !== ids.length || ids.length !== names.length) return false;
  const current = new Map(options(rows).map(item => [item.id, item.name.trim()]));
  return ids.every((id, index) => current.get(id) === names[index]?.trim());
}

export function useSourcingProducts(company: () => string | null, visible: () => boolean) {
  const offerings = useQuery({
    queryKey: computed(() => queryKeys.catalog.offerings(company() ?? '__none__')),
    enabled: computed(() => Boolean(company()) && visible()),
    queryFn: async ({ signal, queryKey }) => {
      const { catalogApi } = await import('@/api/domains/catalog');
      const rows = await catalogApi.listOfferings(queryKey[2], signal);
      if (!Array.isArray(rows)) throw new Error('Missing product catalog');
      return rows;
    },
    staleTime: 30_000,
    retry: false,
  });
  const products = computed(() => offerings.isSuccess.value ? options(offerings.data.value ?? []) : []);
  const manualAllowed = computed(() => offerings.isSuccess.value && offerings.data.value?.length === 0);
  const checking = ref(false);
  let revision = 0;
  const invalidate = () => { revision++; checking.value = false; };
  watch([company, visible], invalidate, { flush: 'sync' });
  onBeforeUnmount(invalidate);

  function inScope(ids: readonly string[], names: readonly string[]) {
    const rows = offerings.data.value;
    return !!rows && offerings.isSuccess.value && matches(rows, ids, names);
  }
  async function confirmProducts(ids: readonly string[], names: readonly string[]) {
    if (!company() || !visible() || checking.value || !inScope(ids, names)) return false;
    const request = ++revision;
    checking.value = true;
    try {
      const result = await offerings.refetch({ cancelRefetch: false });
      return request === revision && result.isSuccess && !!result.data && matches(result.data, ids, names);
    } finally {
      if (request === revision) checking.value = false;
    }
  }
  return { offerings, products, manualAllowed, checking, inScope, confirmProducts };
}
