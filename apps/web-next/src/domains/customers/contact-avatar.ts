import { isUuid } from '@/utils/id';

/** Only the service that resolved the participant may supply this object. */
export interface ContactAvatarRef {
  contactId: string;
  fullName: string;
  avatarUrl: string | null;
}

const unavailable = new Set([
  'BLOCKED', 'INVALID', 'SUPPRESSED', 'REJECTED', 'FAILED', 'BOUNCED', 'INACTIVE', 'DELETED', 'UNSUBSCRIBED', 'OPT_OUT',
]);

/** Shared by canonical contacts and sourcing previews. Unknown affiliation codes are not current. */
export function canShowContactPhoto(contact: object): boolean {
  const row = contact as Record<string, unknown>;
  const status = String(row.status ?? '').trim().toUpperCase();
  const affiliation = String(row.affiliationStatus ?? row.affiliation_status ?? '').trim().toUpperCase();
  const uncertain = [row.provenance, row.source, row.verificationStatus, status]
    .some(value => typeof value === 'string' && /infer|guess|pending|unverified/i.test(value));
  return (!affiliation || affiliation === 'CURRENT' || affiliation === 'CONCURRENT') && !unavailable.has(status) && !uncertain &&
    !row.nameDerivedPendingReview && !row.inferred && !row.guessed && !row.isInferred && !row.suppressed;
}

/** A missing photo is valid. A malformed or misbound reference invalidates the name as well. */
export function isBoundContactAvatar(
  person: ContactAvatarRef | null | undefined, expectedId?: string,
): person is ContactAvatarRef {
  if (!person || typeof person.fullName !== 'string' || !person.fullName.trim() || !isUuid(person.contactId)) return false;
  const id = person.contactId.toLowerCase();
  if (expectedId !== undefined && (!isUuid(expectedId) || expectedId.toLowerCase() !== id)) return false;
  if (person.avatarUrl === null) return true;
  const prefix = '/api/contact-avatars/';
  if (typeof person.avatarUrl !== 'string' || !person.avatarUrl.startsWith(prefix)) return false;
  const segments = person.avatarUrl.slice(prefix.length).split('/');
  return segments.length === 2 && isUuid(segments[0]) && segments[0].toLowerCase() === id && isUuid(segments[1]);
}

export function hasDisplayableAvatar(
  person: ContactAvatarRef | null | undefined, expectedId?: string,
): boolean {
  return isBoundContactAvatar(person, expectedId) && typeof person.avatarUrl === 'string' && person.avatarUrl.length > 0;
}
