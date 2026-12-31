import { companyContactKey } from '../../../../../packages/shared/src/outreach-t0';
import type { CompanyChannelItem, CustomerTouchInput, SocialProfileItem } from '@/api/domains/customers';
import { safeExternalHref } from '@/utils/url';
import { isSuppressed } from './compliance-gates';
import { pointActions, type ProfileContact } from './customer-presentation';

export interface OutreachTarget {
  channel: CustomerTouchInput['channel'];
  value: string;
  contactRef?: string;
  contactPointId?: string;
  nameDerivedPendingReview?: boolean;
}

export function usableCompanyChannel(item: CompanyChannelItem) {
  // A portal click is navigation, never an outreach target or a recorded touch.
  return item.channel !== 'supplier_portal' && !!item.value?.trim() && !isSuppressed(item.suppression) &&
    !['INVALID', 'BLOCKED'].includes(item.status?.toUpperCase()) && item.review !== 'PENDING' &&
    !['BLOCKED', 'PROFILE_VIEW_ONLY'].includes(String(item.outreach_mode ?? item.outreachMode));
}

// No inference from a generic switchboard number to a WhatsApp account.
export function outreachTargets(
  channels: CompanyChannelItem[], profiles: SocialProfileItem[], contact?: ProfileContact,
): OutreachTarget[] {
  const result: OutreachTarget[] = [];
  const portalKeys = new Set(channels.filter(ch => ch.channel === 'supplier_portal')
    .map(ch => companyContactKey('supplier_portal', ch.value)));
  function add(kind: string, raw: string, person?: ProfileContact, pointId?: string) {
    const channel = kind === 'email' ? 'mailto' : kind === 'form_url' ? 'form' : kind;
    if (channel !== 'mailto' && channel !== 'linkedin' && channel !== 'form' && channel !== 'whatsapp') return;
    const value = raw.trim();
    if (channel === 'form' && portalKeys.has(companyContactKey('supplier_portal', value))) return;
    if (!value || value.length > (channel === 'mailto' ? 320 : 500)) return;
    if ((channel === 'linkedin' || channel === 'form') && !safeExternalHref(value)) return;
    if (result.some(r => r.channel === channel && r.value === value && r.contactRef === person?.id && r.contactPointId === pointId)) return;
    result.push({ channel, value, ...(person && {
      contactRef: person.id, contactPointId: pointId, nameDerivedPendingReview: !!person.nameDerivedPendingReview,
    }) });
  }
  if (contact && !isSuppressed(contact.suppression)) {
    for (const point of contact.contactPoints ?? []) {
      const actions = pointActions(contact, point);
      if (!actions.canTarget || !point.id || !contact.id) continue;
      add(point.type.toLowerCase(), actions.copyValue, contact, point.id);
    }
  }
  for (const ch of channels) if (usableCompanyChannel(ch)) add(ch.channel.toLowerCase(), ch.value);
  for (const profile of profiles) {
    if (profile.platform?.toLowerCase() === 'linkedin' && profile.url) add('linkedin', profile.url);
  }
  return result;
}

export function targetFields(target: OutreachTarget) {
  const field = { mailto: 'email', form: 'formUrl', whatsapp: 'whatsappUrl', linkedin: 'linkedinUrl' }[target.channel];
  return {
    [field]: target.value,
    ...(target.contactRef && {
      contactRef: target.contactRef, nameDerivedPendingReview: target.nameDerivedPendingReview,
    }),
  };
}

// The general check covers the first available destination per channel. An
// explicitly selected person must never inherit a company or colleague's address.
export function primaryTargets(targets: OutreachTarget[], companyName: string, selectedContact?: ProfileContact) {
  const sameSubject = targets.filter(item => item.contactRef === selectedContact?.id);
  const seen = new Set<OutreachTarget['channel']>();
  const fields: Record<string, string | boolean> = {};
  for (const item of sameSubject) {
    if (seen.has(item.channel)) continue;
    Object.assign(fields, targetFields(item));
    seen.add(item.channel);
  }
  return {
    ...fields,
    ...(companyName && { companyName: companyName.slice(0, 200) }),
    ...(selectedContact && { contactRef: selectedContact.id, nameDerivedPendingReview: !!selectedContact.nameDerivedPendingReview }),
  };
}
