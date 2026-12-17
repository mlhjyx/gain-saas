import type { Ref } from 'vue';
import type { ChatMessageView } from '#/api/channels';
import type { Suggestion, Translation } from '#/api/communication-chat';

import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import { preferences } from '@vben/preferences';
import { fetchCommunicationCapabilities } from '#/api/communication';
import { suggest, translate } from '#/api/communication-chat';
import { isIncomingMessage } from './inbox-helpers';

export interface Row extends Translation {
  due: number;
  started?: number;
  retry?: boolean;
  expanded?: boolean;
  source?: ChatMessageView;
}

function status(error: unknown) {
  const e = error as { response?: { status?: number }; status?: number; statusCode?: number };
  return e?.response?.status ?? e?.status ?? e?.statusCode;
}

function errorCode(error: unknown) {
  const e = error as { response?: { data?: { error?: { code?: string }; code?: string } }; code?: string };
  return e?.response?.data?.error?.code ?? e?.response?.data?.code ?? e?.code;
}

export function reason(code?: string) {
  if (/quota|limit|budget|429/i.test(code ?? '')) return 'quota';
  if (/timeout|expired|408|504|ECONNABORTED|ETIMEDOUT/i.test(code ?? '')) return 'timeout';
  if (/disabled|unconfigured/i.test(code ?? '')) return 'disabled';
  return 'failed';
}

export function useInboxCommunication(
  identity: Ref<string>, conversation: Ref<null | string>, messages: Ref<ChatMessageView[]>,
  draft: Ref<string>, busy: Ref<boolean>,
) {
  const locale = computed(() => preferences.app.locale === 'en-US' ? 'en-US' : 'zh-CN');
  const available = ref(false);
  const mailPause = ref(false);
  const enabled = ref(false);
  const rows = reactive(new Map<string, Row>());
  const intent = ref('');
  const language = ref('');
  const suggestion = ref<Extract<Suggestion, { kind: 'suggestion' }>>();
  const generating = ref(false);
  const notice = ref('');
  let generation = 0;
  let view = 0;
  let access = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: { view: number; controller: AbortController } | undefined;
  let suggestController: AbortController | undefined;

  function clearSuggestion() {
    generation++;
    suggestController?.abort();
    suggestController = undefined;
    generating.value = false;
    suggestion.value = undefined;
    notice.value = '';
  }

  function reset() {
    view++;
    clearTimeout(timer);
    timer = undefined;
    inflight?.controller.abort();
    inflight = undefined;
    rows.clear();
  }

  const key = computed(() => `gainos:translation:${identity.value}:${conversation.value}`);

  function deny(error: unknown) {
    if (![401, 403, 404].includes(status(error) ?? 0)) return false;
    access++;
    mailPause.value = available.value = false;
    enabled.value = false;
    try {
      sessionStorage.removeItem(key.value);
    } catch { /* Private browsing may disable session storage. */ }
    reset();
    clearSuggestion();
    intent.value = language.value = '';
    return true;
  }

  function toggle() {
    if (!available.value) return;
    enabled.value = !enabled.value;
    try {
      if (enabled.value) sessionStorage.setItem(key.value, '1');
      else sessionStorage.removeItem(key.value);
    } catch { /* Private browsing may disable session storage. */ }
  }

  watch([identity, conversation, locale], async () => {
    const current = ++access;
    mailPause.value = available.value = enabled.value = false;
    reset();
    clearSuggestion();
    intent.value = language.value = '';
    if (!identity.value || !conversation.value) return;
    const caps = await fetchCommunicationCapabilities().catch(() => null);
    if (current !== access) return;
    mailPause.value = caps?.mailPause === true;
    if (caps?.whatsapp !== true) return;
    available.value = true;
    try {
      enabled.value = sessionStorage.getItem(key.value) === '1';
    } catch { /* Default off. */ }
  }, { immediate: true, flush: 'sync' });

  function reconcile() {
    if (!enabled.value) return;
    const seen = new Set<string>();
    for (const m of messages.value) {
      if (!isIncomingMessage(m) || (m.origin && m.origin !== 'inbound_peer') || m.contentStatus === 'unavailable' ||
          !m.content?.trim() || m.content.trim() === '[附件]') continue;
      seen.add(m.id);
      const textVersion = m.textVersion ?? '';
      const existing = rows.get(m.id);
      const refreshedAfterBatchConflict =
        existing?.status === 'source_changed' && existing.code === '409' && existing.source !== m && !!textVersion;
      if (existing?.textVersion !== textVersion || refreshedAfterBatchConflict) {
        rows.set(m.id, { messageId: m.id, textVersion, due: 0, source: m,
          status: textVersion ? 'pending' : 'unavailable' });
      } else if (existing) {
        existing.source = m;
      }
    }
    for (const id of rows.keys()) if (!seen.has(id)) rows.delete(id);
    void pump();
  }

  watch(enabled, () => { reset(); reconcile(); }, { flush: 'sync' });
  watch(messages, reconcile, { flush: 'sync' });

  async function pump() {
    const id = conversation.value;
    if (inflight?.view === view || !enabled.value || !id) return;
    clearTimeout(timer);
    timer = undefined;
    const now = Date.now();
    const pending = [...rows.values()].filter(row => row.status === 'pending');
    for (const row of pending) {
      if (row.started !== undefined && now - row.started >= 180_000) {
        row.status = 'failed';
        row.code = 'timeout';
      }
    }
    const waiting = pending.filter(row => row.status === 'pending');
    const ready = waiting.filter(row => row.due <= now);
    if (!ready.length) {
      if (waiting.length) timer = setTimeout(pump, Math.max(0, Math.min(...waiting.map(row => row.due)) - now));
      return;
    }
    const retry = !!ready[0]?.retry;
    const batch = ready.filter(row => !!row.retry === retry).slice(0, 10);
    const current = view;
    const controller = new AbortController();
    inflight = { view: current, controller };
    try {
      for (const row of batch) row.started ??= now;
      const result = await translate(id, batch.map(({ messageId, textVersion }) =>
        ({ messageId, textVersion })), locale.value, retry, controller.signal);
      if (current !== view) return;
      for (const row of batch) {
        if (rows.get(row.messageId) !== row) continue;
        const item = result.items.find(i => i.messageId === row.messageId && i.textVersion === row.textVersion);
        row.status = item?.status ?? 'failed';
        if (row.status === 'source_changed' || row.status === 'unavailable' || row.status === 'ineligible') clearSuggestion();
        row.retry = false;
        row.code = item?.code;
        if (row.status === 'translated') {
          if (item?.translation?.trim()) row.translation = item.translation;
          else row.status = 'failed';
        }
        if (row.status === 'pending') {
          row.due = Math.min(Date.now() + 3000, (row.started ?? now) + 180_000);
        }
      }
    } catch (error) {
      if (current !== view || deny(error)) return;
      const http = status(error);
      const code = errorCode(error);
      if (code === 'TASK_RUNNING') {
        for (const row of batch) {
          if (rows.get(row.messageId) !== row) continue;
          row.status = 'pending';
          row.retry = false;
          row.due = Math.min(Date.now() + 3000, (row.started ?? now) + 180_000);
        }
      } else {
        const sourceChanged = http === 409 && !['RESULT_EXPIRED', 'OUTCOME_UNKNOWN', 'REQUEST_CHANGED'].includes(code ?? '');
        if (sourceChanged) clearSuggestion();
        for (const row of batch) {
          if (rows.get(row.messageId) !== row) continue;
          row.status = sourceChanged ? 'source_changed' : 'failed';
          row.retry = false;
          row.code = sourceChanged ? '409' : (code ?? (http !== undefined ? String(http) : undefined));
        }
      }
    } finally {
      if (inflight?.controller === controller) {
        inflight = undefined;
        void pump();
      }
    }
  }

  function retry(id: string) {
    const row = rows.get(id);
    if (!row?.textVersion || !['failed', 'unavailable'].includes(row.status)) return;
    rows.delete(id);
    rows.set(id, { messageId: id, textVersion: row.textVersion, status: 'pending', due: 0, retry: true, source: row.source });
    void pump();
  }

  // An older page does not change the most recent context.
  watch(() => JSON.stringify(messages.value.slice(-20).map(m =>
    [m.id, m.direction, m.origin, m.content, m.textVersion, m.contentStatus, m.resourceVersion])), clearSuggestion, { flush: 'sync' });
  watch([intent, language], clearSuggestion, { flush: 'sync' });

  async function generate() {
    const id = conversation.value;
    if (!available.value || !id || generating.value) return;
    clearSuggestion();
    const current = generation;
    const controller = new AbortController();
    suggestController = controller;
    generating.value = true;
    try {
      const requestedLanguage = language.value;
      const result = await suggest(id, intent.value, requestedLanguage, controller.signal);
      if (current !== generation) return;
      if (result.kind === 'needs_language') notice.value = requestedLanguage ? 'failed' : 'choose';
      else if (
        result.kind === 'suggestion' &&
        result.reply?.trim() &&
        result.displayReply?.trim() &&
        typeof result.language === 'string' &&
        result.language.trim() &&
        result.language !== 'und' &&
        (!requestedLanguage || result.language === requestedLanguage)
      ) {
        suggestion.value = result;
      } else notice.value = 'failed';
    } catch (error) {
      if (current === generation && !deny(error)) {
        const http = status(error);
        notice.value = reason(errorCode(error) ?? (http !== undefined ? String(http) : undefined));
      }
    } finally {
      if (current === generation) {
        suggestController = undefined;
        generating.value = false;
      }
    }
  }

  function adopt(confirmReplace: () => boolean) {
    const result = suggestion.value;
    if (!available.value || busy.value || !result?.reply?.trim()) return;
    if (draft.value && !confirmReplace()) return;
    if (available.value && !busy.value && result === suggestion.value && result.reply.trim()) {
      draft.value = result.reply;
    }
  }

  onScopeDispose(() => {
    access++;
    enabled.value = false;
    reset();
    clearSuggestion();
  });
  return { available, mailPause, enabled, toggle, rows, retry, deny, intent, language, suggestion,
    notice, generating, generate, adopt, locale };
}
