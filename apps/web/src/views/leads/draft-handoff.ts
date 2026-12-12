import type { DraftHandoff, HandoffRecipient, OutreachDraftInput } from '#/api/gainos';
import { failureText, gainosApi } from '#/api/gainos';
import { $t } from '#/locales';

export type DraftChoice = {
  handoff: DraftHandoff;
  recipient: HandoffRecipient;
  confirmedProductDigest?: string;
};

export function sourceDraftFields(choice: DraftChoice) {
  const { handoff, recipient } = choice;
  const { selected, source } = handoff;
  if (handoff.issue || !selected || !source || selected.qualifiedLeadId !== source.qualifiedLeadId ||
      (source.productIcpVersion !== undefined && choice.confirmedProductDigest !== source.productDigest) ||
      source.leadId !== handoff.leadId || !handoff.candidates.some(candidate =>
        candidate.contactRef === recipient.contactRef && candidate.contactPointId === recipient.contactPointId &&
        candidate.email === recipient.email && candidate.kind === recipient.kind)) return null;
  return {
    origin: 'delivery' as const,
    ...(choice.confirmedProductDigest ? { confirmedProductDigest: choice.confirmedProductDigest } : {}),
    source,
    deliveryId: selected.deliveryId,
    engagementId: selected.engagementId,
    contactRef: recipient.contactRef,
    recipientEmail: recipient.email,
    ...(recipient.kind === 'contact' && recipient.contactPointId
      ? { contactId: recipient.contactRef, contactPointId: recipient.contactPointId } : {}),
    ...(handoff.companyName ? { companyName: handoff.companyName } : {}),
    ...(handoff.countryCode ? { countryCode: handoff.countryCode } : {}),
  } satisfies Partial<OutreachDraftInput>;
}

export function sourceDraftFailure(error: unknown) {
  const failure = failureText(error);
  switch (failure.code) {
    case 'FOLLOWUP_DRAFT_RECIPIENT_CHANGED': return $t('followup.changedRecipient');
    case 'FOLLOWUP_SOURCE_REQUIRED': return $t('followup.requiresSource');
    case 'FOLLOWUP_DELIVERY_NOT_VERIFIED': return $t('followup.recheck');
    case 'OUTREACH_DRAFT_DUPLICATE_CONTACT': return $t('followup.duplicate');
    default: return failure.title;
  }
}

export function outreachRoute(lead: string, qualifiedLeadId?: string) {
  return {
    path: '/outreach',
    query: { tab: 'batches', lead, ...(qualifiedLeadId ? { qualifiedLeadId } : {}) },
  };
}

// The bulk dialog can open a full page of leads. Bound concurrent package and DNC reads.
const waiting: (() => void)[] = [];
let slots = 4;
export async function loadDraftHandoff(leadId: string, selected: string | undefined, current: () => boolean) {
  if (slots > 0) slots--;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    if (current()) return await gainosApi.draftHandoff(leadId, selected);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else slots++;
  }
}
