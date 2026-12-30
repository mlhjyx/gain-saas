import { onScopeDispose, watch } from 'vue';
import { useSessionStore } from '@/stores/session';

/** Fence A -> B -> A switches as well as out-of-order results for the same entity. */
export function useEntityGuard(entity: () => string | null) {
  const session = useSessionStore();
  const requests = new Map<string, number>();
  let requestSeq = 0;
  watch(entity, () => requests.clear(), { flush: 'sync' });
  onScopeDispose(() => requests.clear());
  return (action: string) => {
    const entityId = entity();
    const generation = session.sessionGeneration;
    const seq = ++requestSeq;
    requests.set(action, seq);
    return () => entityId === entity() && seq === requests.get(action) && generation === session.sessionGeneration;
  };
}
