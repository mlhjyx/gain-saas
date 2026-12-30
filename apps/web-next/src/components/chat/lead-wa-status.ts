import { useQuery, useQueryClient, type QueryClient } from '@tanstack/vue-query';
import { computed, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { fetchLeadWhatsAppProgress, type LeadWhatsAppProgressItem } from '@/api/domains/lead-whatsapp';
import { getChannelCapabilities } from '@/api/domains/social';
import { queryKeys } from '@/api/query-keys';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import { useSessionStore } from '@/stores/session';
import { isUuid } from '@/utils/id';

export interface LeadWhatsAppProgressCandidate {
  leadId: string;
  status: string;
}

export function invalidateLeadWhatsAppProgress(client: QueryClient, workspaceId: string, userId: string, leadId: string) {
  return client.invalidateQueries({
    queryKey: queryKeys.inbox.leadWhatsAppScope(workspaceId, userId),
    predicate: ({ queryKey }) =>
      queryKey[4] === 'progress' && Array.isArray(queryKey[5]) && queryKey[5].includes(leadId.toLowerCase()),
  });
}

/** Pass only eligible lead IDs, or pass lead/status pairs to filter within the composable. */
export function useLeadWhatsAppProgress(
  leadIdsRef: MaybeRefOrGetter<readonly (string | LeadWhatsAppProgressCandidate)[]>,
) {
  const session = useSessionStore();
  const client = useQueryClient();
  const scope = computed(() => ({
    workspaceId: session.snapshot?.identityOnly ? '' : session.workspaceId ?? '',
    userId: session.snapshot?.userId ?? '',
    generation: session.sessionGeneration,
  }));
  const hasScope = computed(() => Boolean(scope.value.workspaceId && scope.value.userId));
  const ids = computed(() => [...new Set(toValue(leadIdsRef).flatMap(lead => {
    const id = typeof lead === 'string' ? lead : CONFIRMED_STATUSES.includes(lead.status) ? lead.leadId : '';
    return isUuid(id) ? [id.toLowerCase()] : [];
  }))].sort());

  watch(scope, (current, previous) => {
    if (previous.workspaceId && previous.userId && current.generation !== previous.generation) {
      client.removeQueries({ queryKey: queryKeys.inbox.leadWhatsAppScope(previous.workspaceId, previous.userId) });
    }
  }, { flush: 'sync' });

  const capability = useQuery(computed(() => {
    const { workspaceId, userId, generation } = scope.value;
    return {
      queryKey: [...queryKeys.inbox.leadWhatsAppCapability(workspaceId, userId), generation] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const result = await getChannelCapabilities(signal);
        return { generation, enabled: result?.personalWhatsApp?.enabled === true };
      },
      enabled: hasScope.value,
      retry: false,
      staleTime: 60_000,
    };
  }));
  const isAvailable = computed(() => hasScope.value && !capability.isError.value
    && capability.data.value?.generation === scope.value.generation
    && capability.data.value.enabled);
  const progress = useQuery(computed(() => {
    const { workspaceId, userId, generation } = scope.value;
    const key = queryKeys.inbox.leadWhatsAppProgress(workspaceId, userId, ids.value);
    return {
      queryKey: [...key, generation] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }) => ({
        generation, ids: key[5], result: await fetchLeadWhatsAppProgress(key[5], signal),
      }),
      enabled: isAvailable.value && Boolean(key[5].length),
      retry: false,
      refetchOnWindowFocus: true,
      refetchInterval: 60_000,
    };
  }));

  const currentProgress = computed(() => {
    const data = progress.data.value;
    if (!isAvailable.value || progress.isError.value || data?.generation !== scope.value.generation
      || data.ids.length !== ids.value.length || data.ids.some((id, index) => id !== ids.value[index])) return;
    return data.result;
  });
  const allowed = computed(() => new Set(currentProgress.value?.allowedLeadIds));
  const latest = computed(() => {
    const byLead = new Map<string, LeadWhatsAppProgressItem>();
    const time = (item: LeadWhatsAppProgressItem) => (item.at && Date.parse(item.at)) || 0;
    for (const item of currentProgress.value?.items ?? []) {
      const previous = byLead.get(item.leadId);
      if (!previous || time(item) > time(previous)) byLead.set(item.leadId, item);
    }
    return byLead;
  });

  return {
    isAvailable,
    isLoading: computed(() => hasScope.value && (capability.isLoading.value
      || (isAvailable.value && ids.value.length > 0 && progress.isLoading.value))),
    isUnavailable: computed(() => !hasScope.value || capability.isError.value || progress.isError.value
      || (capability.isSuccess.value && !isAvailable.value)),
    getLatestProgress: (leadId: string) => latest.value.get(leadId.toLowerCase()),
    isLeadAllowed: (leadId: string) => allowed.value.has(leadId.toLowerCase()),
    async refreshProgress() {
      const generation = scope.value.generation;
      if (!hasScope.value) return;
      await capability.refetch({ cancelRefetch: false });
      if (generation === scope.value.generation && isAvailable.value && ids.value.length) {
        await progress.refetch({ cancelRefetch: false });
      }
    },
    invalidateLeadProgress(leadId: string) {
      const { workspaceId, userId } = scope.value;
      if (hasScope.value) return invalidateLeadWhatsAppProgress(client, workspaceId, userId, leadId);
    },
  };
}
