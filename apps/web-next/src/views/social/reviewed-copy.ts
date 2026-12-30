import { shallowRef } from 'vue';
import { useSessionStore } from '@/stores/session';
import type { SocialEvidence, SocialReviewRecord } from '@/api/domains/social';

export interface ReviewedCopy {
  id: string;
  companyId: string;
  text: string;
  versions: string[];
}

export function normalizedCopy(text: string) {
  return text.normalize('NFC').trim();
}

// GET only returns provenance. Keep exact reviewed text in this login generation, never in a URL or localStorage.
export function useReviewedCopies() {
  const session = useSessionStore();
  const copies = session.sessionResource('social:reviewed-copy', () => shallowRef<ReviewedCopy[]>([]));
  function remember(companyId: string, text: string, data: SocialEvidence, facts: SocialEvidence['facts']) {
    const matched = data.review.matchedFactIds;
    const versions = facts.filter(fact => matched.includes(fact.id)).map(fact => fact.versionedRef);
    if (data.review.allowed !== true || data.review.issues.length || !data.evidenceDraftId ||
        !matched.length || !normalizedCopy(text) || !matched.every(id => facts.some(fact => fact.id === id))) return;
    const copy = { id: data.evidenceDraftId, companyId, text: normalizedCopy(text), versions };
    copies.value = [copy, ...copies.value.filter(item => item.id !== copy.id)].slice(0, 20);
    return copy;
  }
  function available(row: SocialReviewRecord, companyId: string | null) {
    if (row.purpose !== 'social' || row.allowed !== true || row.currentlyAvailable !== true ||
        row.availabilityStatus !== 'available' || !row.facts.length) return;
    return copies.value.find(copy => copy.companyId === companyId && copy.id === row.id &&
      copy.versions.length === row.facts.length && row.facts.every(fact =>
        fact.allowedPurposes.includes('social') && copy.versions.includes(fact.versionedRef)));
  }
  return { remember, available };
}
