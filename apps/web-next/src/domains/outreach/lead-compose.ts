import { ROUTES } from '@/router/navigation';
import { saveOutreachComposeHandoff, type ComposeHandoff } from './compose-handoff';

export type LeadEmailComposeParams = Omit<ComposeHandoff, 'subject' | 'body' | 'internalDraft'> &
  Partial<Pick<ComposeHandoff, 'subject' | 'body' | 'internalDraft'>>;

export function buildLeadEmailComposeRoute(params: LeadEmailComposeParams) {
  const { leadId, subject = '', body = '' } = params;
  const internalDraft = params.internalDraft === true || !params.recipientEmail?.trim();
  const compose = saveOutreachComposeHandoff({ ...params, subject, body, internalDraft });
  if (!compose) return undefined;
  return { path: ROUTES.INBOX, query: { tab: 'email', compose, leadId } };
}
