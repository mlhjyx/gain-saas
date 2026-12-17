import { newAttemptId } from '#/utils/attempt-id';
import { communicationHeaders } from '#/api/communication';
import { requestClient } from '#/api/request';

export interface Source {
  messageId: string;
  textVersion: string;
}

export interface Translation extends Source {
  status: 'translated' | 'pending' | 'failed' | 'unavailable' | 'source_changed' | 'ineligible';
  translation?: string;
  code?: string;
}

export type Suggestion =
  | { kind: 'needs_language' }
  | { kind: 'suggestion'; reply: string; displayReply: string; language: string; coverage?: string };

function post<T>(id: string, action: string, payload: object, signal?: AbortSignal) {
  const options = { headers: communicationHeaders(), silentErrorToast: true, ...(signal ? { signal } : {}) };
  return requestClient.post<T>(
    `/channels/chat/conversations/${encodeURIComponent(id)}/${action}`,
    { requestId: newAttemptId(), startedAt: new Date().toISOString(), ...payload },
    options,
  );
}

export function translate(
  id: string, items: Source[], targetLanguage: string, retryFailed: boolean, signal?: AbortSignal,
) {
  return post<{ items: Translation[] }>(id, 'translations', {
    items, targetLanguage, ...(retryFailed ? { retryFailed } : {}),
  }, signal);
}

export function suggest(id: string, userIntent: string, targetLanguage: string, signal?: AbortSignal) {
  return post<Suggestion>(id, 'reply-suggestion', {
    ...(userIntent.trim() ? { userIntent: userIntent.trim() } : {}),
    ...(targetLanguage ? { targetLanguage } : {}),
  }, signal);
}
