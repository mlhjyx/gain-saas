import { requestClient } from '#/api/request';
import { $t } from '#/locales';

export type LeadWhatsAppStatus = 'created' | 'sending' | 'sent' | 'delivered' | 'read' | 'replied' | 'incoming' | 'submitted' | 'failed' | 'unknown';

export interface LeadWhatsAppConversation {
  conversationId: string;
  accountId: string;
  contactId?: string;
  phoneMasked: string;
  status: LeadWhatsAppStatus;
  at: string | null;
}

export interface LeadWhatsAppOptions {
  opener?: { en?: string; zh?: string };
  accounts: { id: string; label: string; generation: number }[];
  targets: {
    id: string;
    label: string;
    role?: string;
    unverified?: boolean;
    phone: string;
    kind: 'whatsapp' | 'published' | 'phone';
    sourceUrl?: string | null;
    allowed: boolean;
    reason: string | null;
  }[];
  history: LeadWhatsAppConversation[];
  company: string;
  country: string;
}

export interface LeadWhatsAppStartRequest {
  accountId: string;
  targetId: string;
  generation: number;
  text?: string;
  syncOnly?: true;
  confirmed: true;
  requestId: string;
}

export interface LeadWhatsAppStartResult {
  conversationId: string;
  commandId: string | null;
  existing: boolean;
}

export function leadWhatsAppStatusLabel(status: LeadWhatsAppStatus) {
  const key = `leadWhatsApp.status.${status}` as const;
  const label = $t(key);
  return label === key ? $t('leadWhatsApp.status.unknown') : label;
}

const silent = { silentErrorToast: true } as Record<string, unknown>;
const endpoint = (leadId: string) => '/channels/chat/leads/' + encodeURIComponent(leadId) + '/whatsapp';

export const leadWhatsAppApi = {
  progress: (leadId: string) => requestClient.post<{ items: LeadWhatsAppConversation[] }>(
    '/channels/chat/leads/whatsapp-progress', { leadIds: [leadId] }, silent),
  mail: (leadId: string) => requestClient.get<{ id: string; at: string; direction: 'inbound' | 'outbound' }[]>(
    '/channels/chat/leads/' + encodeURIComponent(leadId) + '/mail-events', silent),
  options: (leadId: string) => requestClient.get<LeadWhatsAppOptions>(endpoint(leadId), silent),
  start: (leadId: string, attempt: LeadWhatsAppStartRequest) =>
    requestClient.post<LeadWhatsAppStartResult>(endpoint(leadId), attempt, silent),
};
