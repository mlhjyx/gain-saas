import { ApiError } from '@/api/http';
import { i18n } from '@/i18n';
import { useSessionStore } from '@/stores/session';
import { createWriteIntents } from '@/utils/id';

export function useWriteIntent() {
  const session = useSessionStore();
  const generation = session.sessionGeneration;
  const write = session.sessionResource('write-intents', () =>
    createWriteIntents(() => new ApiError({
      status: 0, code: 'RESULT_UNKNOWN', message: i18n.global.t('common.pendingWrite'),
    })));
  return async function run<P, R>(slot: string, body: P, send: (snapshot: P, key: string, startedAt: string) => Promise<R>) {
    if (generation !== session.sessionGeneration) throw new DOMException('Session changed', 'AbortError');
    return write(slot, body, send);
  };
}
