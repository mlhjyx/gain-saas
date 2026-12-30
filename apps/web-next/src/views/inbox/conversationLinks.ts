import type { ChatConversationView } from '@/api/domains/inbox';
import type { PurchaseProjectView, PurchaseQuoteVersionView, PurchaseSourceView, PurchasesBoardResponse, readPurchaseSourceMessage } from '@/api/domains/purchases';
import { inboxObjectId, projectFromChat } from '@/domains/inbox/navigation';

export function knownPeer(chat: ChatConversationView) {
  const peer = chat.peer;
  return !!peer?.title?.trim() && !peer.unverified &&
    (peer.titleSource === 'confirmed_buyer' || peer.titleSource === 'manual_buyer');
}

export function peerName(chat: ChatConversationView, fallback: string) {
  const peer = chat.peer;
  // A sending account belongs to us. Never substitute it for the recipient.
  return peer?.title?.trim() || peer?.maskedIdentifier?.trim() || peer?.stableShortCode?.trim() || fallback;
}

export function peerCompany(chat: ChatConversationView) {
  const company = chat.peer?.companyName?.trim();
  return knownPeer(chat) && company !== chat.peer?.title.trim() ? company : undefined;
}

export function canWriteChatProject(board: PurchasesBoardResponse, project: PurchaseProjectView) {
  return board.mode === 'active' && project.relatedConversation === true && project.needsHandover === false &&
    (board.canManage === true || (!!board.membershipId && project.ownerMembershipId === board.membershipId));
}

export function matchesQuoteProject(board: PurchasesBoardResponse, quote: PurchaseQuoteVersionView) {
  return board.projects.some(project => project.id === quote.projectId && canWriteChatProject(board, project) &&
    !!project.buyerId && project.buyerId === quote.buyerId &&
    !!project.sellerCompanyId && project.sellerCompanyId === quote.sellerCompanyId);
}

export function chatInquirySources(board: PurchasesBoardResponse, conversationId: string, projectId: string) {
  const project = board.projects.find(item => item.id === projectId && item.relatedConversation);
  if (!project || board.mode === 'legacy') return [];
  const linked = new Set(project.sourceIds);
  return board.sources.filter(source =>
    source.origin === 'chat' && source.kind === 'whatsapp' && source.threadId === conversationId &&
    linked.has(source.id) && source.projectIds.includes(projectId) && !!inboxObjectId(source.externalId));
}

export function originalForChat(
  result: Awaited<ReturnType<typeof readPurchaseSourceMessage>>,
  source: PurchaseSourceView,
  conversationId: string,
) {
  const message = result.message;
  const id = inboxObjectId(message?.id);
  if (!result.verified || result.conversationId !== conversationId || !message || !id ||
      message.direction !== 'incoming' || source.threadId !== conversationId ||
      inboxObjectId(source.externalId) !== id) return null;
  return {
    id, text: typeof message.content === 'string' ? message.content : '',
    at: typeof message.sentAt === 'string' ? message.sentAt : source.occurredAt,
  };
}

export function inquiryRoute(projectId: string, conversationId: string, sourceId?: string) {
  const target = projectFromChat(projectId, conversationId);
  return sourceId ? { ...target, query: { ...target.query, sourceId } } : target;
}
