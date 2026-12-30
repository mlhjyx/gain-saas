import { useInfiniteQuery } from '@tanstack/vue-query';
import { computed, type Ref } from 'vue';
import { listInboundThreads, listOutreachReplies, type ChatConversationView } from '@/api/domains/inbox';
import { queryKeys } from '@/api/query-keys';
import type { ContactAvatarRef } from '@/domains/customers/contact-avatar';

type InboxRow =
  | { type: 'whatsapp'; id: string; time: string; chat: ChatConversationView }
  | {
      type: 'inbound' | 'replies'; id: string; time: string; title: string | null;
      subject: string | null; snippet: string | null; held: boolean;
      contactAvatar?: ContactAvatarRef | null;
    };

// "All" is opt-in. Use the same paged keys and shapes as the email workspace.
// No mail bodies, sync actions or account changes are needed for this list.
export function useInboxRows(
  conversations: Ref<ChatConversationView[]>, includeMail: Ref<boolean>, search: Ref<string>,
) {
  const replies = useInfiniteQuery({
    queryKey: queryKeys.inbox.replies(),
    enabled: includeMail,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listOutreachReplies(pageParam),
    getNextPageParam: (page, _pages, before) => {
      const lastId = page.at(-1)?.id;
      return page.length === 100 && lastId !== before ? lastId : undefined;
    },
  });
  const inbound = useInfiniteQuery({
    queryKey: queryKeys.inbox.inboundThreads({ status: 'all', q: '' }),
    enabled: includeMail,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => listInboundThreads({ status: 'all', limit: 30, offset: pageParam }),
    getNextPageParam: page => page.hasMore && page.items.length && page.offset + page.items.length <= 10_000
      ? page.offset + page.items.length : undefined,
  });
  const rows = computed(() => {
    const result: InboxRow[] = conversations.value.map(chat => ({
      id: chat.id, time: chat.lastMessageAt ?? chat.updatedAt, chat, type: 'whatsapp',
    }));
    if (!includeMail.value) return result;
    const q = search.value.trim().toLowerCase();
    const seen = new Set<string>();
    for (const page of replies.data.value?.pages ?? []) {
      for (const row of page) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        if (q && ![row.recipientEmail, row.snippet, row.subject].join(' ').toLowerCase().includes(q)) continue;
        result.push({
          type: 'replies', id: row.id, title: row.recipientEmail, time: row.receivedAt, subject: row.subject,
          snippet: row.snippet, held: row.kind !== 'REPLY' || row.classification === 'DELETION_REQUEST',
          // contactRef can identify the company. Only the service resolves the individual sender.
          contactAvatar: row.kind === 'REPLY' ? row.contactAvatar : null,
        });
      }
    }
    seen.clear();
    for (const page of inbound.data.value?.pages ?? []) {
      for (const thread of page.items) {
        if (seen.has(thread.id)) continue;
        seen.add(thread.id);
        if (q && ![thread.senderName, thread.senderEmail, thread.latestSnippet, thread.subject].join(' ').toLowerCase().includes(q)) continue;
        result.push({
          type: 'inbound', id: thread.id, title: thread.senderName || thread.senderEmail, time: thread.latestMessageAt,
          subject: thread.subject, snippet: thread.latestSnippet, held: thread.workspaceSuppressed ||
            thread.latestKind !== 'REPLY' || thread.latestClassification === 'DELETION_REQUEST',
          contactAvatar: thread.workspaceSuppressed ? null : thread.contactAvatar,
        });
      }
    }
    return result.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  });

  return {
    rows,
    mailPending: computed(() => includeMail.value && (inbound.isLoading.value || replies.isLoading.value)),
    mailFailed: computed(() => includeMail.value && (inbound.isError.value || replies.isError.value)),
    refreshMail() {
      if (includeMail.value) {
        void replies.refetch();
        void inbound.refetch();
      }
    },
  };
}
