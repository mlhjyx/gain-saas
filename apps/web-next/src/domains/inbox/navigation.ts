import { ROUTES, routeBuilders } from '@/router/navigation';

// Only opaque business IDs belong in the URL. Never pass names, addresses or message text.
export function inboxObjectId(raw: unknown): string | null {
  return typeof raw === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
    ? raw.toLowerCase() : null;
}

export function projectFromChat(projectId: string, fromConversationId: string) {
  return { path: ROUTES.PURCHASES, query: { projectId, fromConversationId } };
}

export function leadFromChat(leadId: string, fromConversationId: string) {
  return { path: routeBuilders.customerLead(leadId), query: { fromConversationId } };
}
