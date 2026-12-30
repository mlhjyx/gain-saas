import { computed, shallowReactive, type Ref } from 'vue';
import dayjs from 'dayjs';
import type { ChatConversationView, ChatMessageView } from '@/api/domains/inbox';
import { useSessionStore } from '@/stores/session';
import { createUuidV4 } from '@/utils/id';

export interface PendingAttachmentItem {
  id: string;
  file: File;
  name: string;
  size: number;
  mimeType: string;
}

/** Never reuse a draft if either the sender or the verified recipient changes. */
export function conversationScope(chat: ChatConversationView |
  { conversationId: string; channelAccountId: string; recipientBindingHash?: string }) {
  return 'id' in chat ? [chat.id, chat.channelAccountId, chat.peer?.recipientBindingHash ?? ''].join(':')
    : [chat.conversationId, chat.channelAccountId, chat.recipientBindingHash ?? ''].join(':');
}

export function emptyReply() {
  return {
    key: createUuidV4(),
    text: '',
    attachments: [] as PendingAttachmentItem[],
    reference: null as Pick<ChatMessageView, 'id' | 'content'> | null,
  };
}

export function defaultReminderTime() {
  return dayjs().add(1, 'day').hour(10).minute(0).format('YYYY-MM-DDTHH:mm');
}

function newDraft(conversationId = '') {
  return shallowReactive({
    conversationId,
    ...emptyReply(),
    internalNote: '',
    projectTitle: '',
    projectNextStep: '',
    reminder: '',
    dueLocal: defaultReminderTime(),
  });
}

type ConversationDraft = ReturnType<typeof newDraft>;

/** In memory only, cleared by the session store on identity or role change. */
export function useConversationDraft(conversation: Ref<ChatConversationView | null>) {
  const drafts = useSessionStore().sessionResource('inbox-conversation-drafts', () =>
    shallowReactive(new Map<string, ConversationDraft>()));
  const blank = newDraft();
  const draft = computed(() => {
    const chat = conversation.value;
    if (!chat) return blank;
    const key = conversationScope(chat);
    const saved = drafts.get(key);
    if (saved) return saved;
    const first = newDraft(chat.id);
    drafts.set(key, first);
    return first;
  });
  function field<K extends keyof ConversationDraft>(key: K) {
    return computed({
      get: () => draft.value[key],
      set: (value: ConversationDraft[K]) => { draft.value[key] = value; },
    });
  }
  return { draft, field, drafts };
}
