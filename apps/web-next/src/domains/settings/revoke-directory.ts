import type { QueryClient } from '@tanstack/vue-query';
import { queryKeys } from '@/api/query-keys';

export async function purgeDirectory(client: QueryClient) {
  const filter = { queryKey: queryKeys.restricted.employees() };
  await client.cancelQueries(filter);
  client.removeQueries(filter);
}
