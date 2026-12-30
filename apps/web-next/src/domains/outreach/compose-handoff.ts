import { createUuidV4 } from '@/utils/id';
export { requiresOutreachSourceNotice } from '../../../../../packages/shared/src/outreach-t0';

export const COMPOSE_TTL_MS = 60 * 60_000;
export const CONFIRMED_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED'];
const prefix = 'gainos:web-next:compose:';

export interface ComposeHandoff {
  workspaceId: string;
  userId: string;
  leadId: string;
  subject: string;
  body: string;
  internalDraft: boolean;
  recipientEmail?: string;
  qualifiedLeadId?: string;
  contactRef?: string;
  contactPointId?: string;
  countryCode?: string;
}

function validDeliveryRefs(input: ComposeHandoff) {
  const ref = (value: unknown) => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  return (input.qualifiedLeadId === undefined || ref(input.qualifiedLeadId)) &&
    ((input.contactRef === undefined && input.contactPointId === undefined) ||
      (ref(input.contactRef) && ref(input.contactPointId)));
}

export function isConfirmedRecommendedLead(lead?: { status?: string; queue?: string } | null) {
  return lead?.queue === 'recommended' && CONFIRMED_STATUSES.includes(lead.status ?? '');
}

export function saveOutreachComposeHandoff(input: ComposeHandoff) {
  if (!input.leadId || !input.workspaceId || !input.userId || !validDeliveryRefs(input)) return;
  try {
    const token = createUuidV4();
    sessionStorage.setItem(prefix + token, JSON.stringify({ ...input, createdAt: Date.now() }));
    return token;
  } catch { return; }
}

export function consumeOutreachComposeHandoff(token: string, expected: Pick<ComposeHandoff, 'workspaceId' | 'userId' | 'leadId'>): ComposeHandoff | null {
  if (!token || !expected.workspaceId || !expected.userId || !expected.leadId) return null;
  try {
    const key = prefix + token;
    const raw = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    if (!raw) return null;
    const data = JSON.parse(raw);
    const age = Date.now() - data.createdAt;
    if (!validDeliveryRefs(data) || typeof data.createdAt !== 'number' || age < 0 || age > COMPOSE_TTL_MS ||
        data.workspaceId !== expected.workspaceId || data.userId !== expected.userId || data.leadId !== expected.leadId ||
        typeof data.subject !== 'string' || typeof data.body !== 'string' || typeof data.internalDraft !== 'boolean') return null;
    return { ...expected, subject: data.subject, body: data.body, internalDraft: data.internalDraft,
      ...(data.qualifiedLeadId && { qualifiedLeadId: data.qualifiedLeadId }),
      ...(data.contactRef && { contactRef: data.contactRef, contactPointId: data.contactPointId }),
      recipientEmail: typeof data.recipientEmail === 'string' ? data.recipientEmail : undefined,
      countryCode: typeof data.countryCode === 'string' ? data.countryCode : undefined };
  } catch { return null; }
}

export function restoreTarget(preferred: string | undefined, current: string[], confirmed: boolean) {
  if (!confirmed || !preferred || !current.includes(preferred)) return { requireManualSelection: true, recipient: '' };
  return { requireManualSelection: false, recipient: preferred };
}
