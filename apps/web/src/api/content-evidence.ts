import { requestClient } from './request';

export type Purpose = 'email' | 'whatsapp' | 'social' | 'site';
interface Location {
  evidenceId: string;
  sourceType: string;
  documentId: null | string;
  chunkSeq: null | number;
  parseRevision: null | number;
}
interface Sentence {
  sentenceIndex: number;
  startChar: number;
  endChar: number;
  factIds: string[];
}
export interface EvidenceResult {
  evidenceDraftId: string;
  cacheKey: string;
  evidenceRevision: string;
  draft?: string;
  facts: {
    id: string; statement: string; offeringId: null | string; version: number; versionedRef: string;
    evidence: Location[]; allowedPurposes: Purpose[]; validUntil: string | null; verifiedAt: string | null;
  }[];
  review: {
    allowed: boolean;
    issues: { message: string; sentenceIndex: number | null; startChar: number | null; endChar: number | null }[];
    attributions: Sentence[];
    matchedFactIds: string[];
  };
  gaps: { message: string; suggestedQuestion: string | null }[];
}

export function contentEvidence(companyId: string, input: {
  purpose: Purpose; offeringIds: string[]; text?: string; evidenceIds?: string[]; expectedCacheKey?: string;
}) {
  return requestClient.post<EvidenceResult>(`/companies/${encodeURIComponent(companyId)}/content-evidence`, input);
}

export interface EvidenceHistory {
  id: string;
  purpose: Purpose;
  createdAt: string;
  allowed: boolean;
  facts: Omit<EvidenceResult['facts'][number], 'statement'>[];
  attributions: Sentence[];
}

export function evidenceHistory(companyId: string) {
  return requestClient.get<EvidenceHistory[]>(`/companies/${encodeURIComponent(companyId)}/content-evidence`);
}
