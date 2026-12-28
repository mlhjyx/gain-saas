import type { ChatConversationView } from '#/api/channels';
import type { OutreachReplyView } from '#/api/gainos';
import type { InboundThreadSummaryView } from '#/api/outreach-inbound-threads';

function conversationTimestamp(conv: ChatConversationView): string {
  return conv.lastMessageAt ?? conv.lastMessage?.at ?? conv.updatedAt;
}

export type InboxMail = {
  id: string;
  at: string;
  name: string;
  sender: string;
  subject: string;
  text: string;
  event: string;
  answered?: boolean;
  history?: OutreachReplyView['externalHistory'];
  lead?: string | null;
  reply?: OutreachReplyView;
  inbound?: InboundThreadSummaryView;
};

export type ReplyAccess = 'checking' | 'error' | 'disabled' | 'readOnly' | 'ready';

export function canStartMailReply(mail: InboxMail) {
  return !!mail.reply && mail.event === 'REPLY' && !mail.answered &&
    !['NEGATIVE', 'DELETION_REQUEST', 'OUT_OF_OFFICE'].includes(mail.reply.classification);
}

export function mailItems(replies: OutreachReplyView[], threads: InboundThreadSummaryView[]): InboxMail[] {
  return [
    ...replies.map(reply => ({
      id: 'reply:' + reply.id, answered: reply.externallyAnswered, history: reply.externalHistory,
      at: reply.receivedAt, name: reply.recipientEmail || '邮件',
      sender: reply.recipientEmail || '', subject: reply.subject || '无主题',
      text: reply.snippet || '', event: reply.kind, lead: reply.qualifiedLeadId, reply,
    })),
    ...threads.map(inbound => ({
      id: 'inbound:' + inbound.id, answered: inbound.externallyAnswered, history: inbound.externalHistory,
      at: inbound.latestMessageAt, name: inbound.senderName || inbound.senderEmail || '入站邮件',
      sender: inbound.senderEmail || '', subject: inbound.subject || '无主题',
      text: inbound.latestSnippet || '', event: inbound.latestKind,
      lead: inbound.attribution.targetKind === 'qualified_lead' && inbound.attribution.assignedVia === 'sales_manual' && !inbound.isSharedSender && !inbound.headerRefMismatch
        ? inbound.attribution.qualifiedLeadId : null,
      inbound,
    })),
  ].sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
}

export type InboxRow = { id: string; at: string; chat?: ChatConversationView; mail?: InboxMail };

// Only group on a server-confirmed link. Never infer a match from contact text.
export function conversationRows(chats: ChatConversationView[], mail: InboxMail[], showMatchingSubject = false) {
  const links = new Map<string, InboxRow | null>();
  const rows: InboxRow[] = chats.map(chat => {
    const row = { id: 'wa:' + chat.id, at: conversationTimestamp(chat), chat };
    if (chat.qualifiedLeadId) {
      links.set(chat.qualifiedLeadId, links.has(chat.qualifiedLeadId) ? null : row);
    }
    return row;
  });
  for (const item of mail) {
    const match = item.lead && links.get(item.lead);
    if (!match) rows.push({ id: item.id, at: item.at, mail: item });
    else if (Date.parse(item.at) > Date.parse(match.at) || (showMatchingSubject && !match.mail)) {
      match.at = item.at;
      match.mail = item;
    }
  }
  return rows.sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
}

export function mailEvent(kind: string) {
  return ({ BOUNCE: '退信', COMPLAINT: '投诉', UNSUBSCRIBE: '退订', REPLY: '邮件' } as Record<string,string>)[kind] ?? kind;
}
