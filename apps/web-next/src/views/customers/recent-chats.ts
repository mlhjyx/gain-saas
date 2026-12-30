import type { ChatContextLinks, ChatConversationView } from '@/api/domains/inbox';
import { inboxObjectId } from '@/domains/inbox/navigation';

/** The WhatsApp title can identify a company, a person, a nickname or even just an account. */
export function chatIdentity(chat: ChatConversationView) {
  const peer = chat.peer;
  const title = peer?.title?.trim();
  const unconfirmed = !title || peer?.unverified !== false ||
    !['confirmed_buyer', 'manual_buyer'].includes(peer.titleSource);
  const company = unconfirmed ? '' : peer?.companyName?.trim() ?? '';
  return {
    title: title || peer?.maskedIdentifier || peer?.stableShortCode,
    unconfirmed,
    isNickname: peer?.titleSource === 'push_name_unverified',
    company,
    companyTitle: !!company && title === company,
    subtitle: company !== title ? company : '',
  };
}

/** qualifiedLeadId identifies a delivery. Only the explicit lead binding can open a profile. */
export function chatCompanyLead(chat: ChatConversationView, context?: ChatContextLinks) {
  if (chatIdentity(chat).unconfirmed || context?.conversationId !== chat.id) return null;
  const lead = context.buyerLead;
  return lead?.source === 'confirmed' && context.leadRef === lead.id ? inboxObjectId(lead.id) : null;
}

export function chatProjects(chat: ChatConversationView) {
  const seen = new Set<string>();
  return (chat.relatedProjects ?? []).filter((project) => {
    const key = inboxObjectId(project.id);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
