import { shallowReactive } from 'vue';
import { useSessionStore } from '@/stores/session';
import { isBoundContactAvatar } from '@/domains/customers/contact-avatar';
import { isSuppressed } from './compliance-gates';
import { profileAvatar, type ProfileContact } from './customer-presentation';

export interface CustomerPreview {
  total: number;
  people: { id: string; fullName: string; title: string; avatarUrl: string }[];
}

// A drawer can outlive a session change. Capture its original resource and
// never let a late response resolve a map belonging to the next workspace.
export function useCustomerPreviews() {
  const session = useSessionStore();
  const generation = session.sessionGeneration;
  const workspace = session.workspaceId;
  const cache = session.sessionResource('customer-directory-previews',
    () => shallowReactive(new Map<string, CustomerPreview>()));
  const rejected = session.sessionResource('rejected-contact-avatars', () => shallowReactive(new Set<string>()));
  const current = () => session.sessionGeneration === generation && !!workspace &&
    session.workspaceId === workspace && session.isAdmin && session.isAuthenticated && !session.isIdentityOnly;

  function record(companyId: string, contacts: ProfileContact[]) {
    if (!current()) return;
    const people: CustomerPreview['people'] = [];
    const ids = new Set<string>();
    for (const contact of contacts) {
      const id = typeof contact.id === 'string' ? contact.id.trim() : '';
      if (!id || ids.has(id) || contact.companySuppressed || isSuppressed(contact.suppression)) continue;
      ids.add(id);
      // A visible contact need not qualify for a photo.
      if (people.length >= 3) continue;
      const person = profileAvatar(contact);
      if (isBoundContactAvatar(person, contact.id) && person.avatarUrl) {
        people.push({ id: contact.id, fullName: person.fullName, title: contact.title?.trim() ?? '', avatarUrl: person.avatarUrl });
      }
    }
    cache.set(companyId, { total: ids.size, people });
  }

  return {
    record,
    read(companyId: string | null) {
      const entry = current() && companyId ? cache.get(companyId) : undefined;
      if (!entry) return;
      const people = entry.people.filter(person => !person.avatarUrl || !rejected.has(person.avatarUrl.toLowerCase()));
      // The directory memoizes rows by preview identity. Preserve the full contact count.
      return people.length === entry.people.length ? entry : { ...entry, people };
    },
    forget: (companyId: string) => cache.delete(companyId),
  };
}
