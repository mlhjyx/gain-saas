import { adminRequest } from './desk';

export type CooperationStatus = 'NEW' | 'CONTACTED' | 'CLOSED' | 'ERASED';

export interface CooperationIntentItem {
  id: string;
  status: CooperationStatus;
  source: string;
  createdAt: string;
  updatedAt: string;
  erasedAt: string | null;
  name?: string;
  email?: string;
  company?: string | null;
  contact?: string | null;
  industry?: string | null;
  region?: string | null;
  message?: string | null;
  note?: string | null;
  handledAt?: string | null;
}

export interface CooperationListResponse {
  intents: CooperationIntentItem[];
  total: number;
  counts: Record<CooperationStatus, number>;
  limit: number;
  offset: number;
}

export interface CooperationUpdate {
  status?: Exclude<CooperationStatus, 'ERASED'>;
  note?: string | null;
}

export interface CooperationErasePreview {
  email: string;
  count: number;
  previewToken: string | null;
  expectedConsequence: string | null;
  expiresAt: string | null;
}

export interface CooperationEraseRequest {
  email: string;
  previewToken: string;
  confirmation: {
    targetId: string;
    targetLabel: string;
    consequence: string;
    confirmed: true;
  };
}

const path = '/cooperation-intents';
export const COOPERATION_PAGE_SIZE = 50;

export function listCooperationIntents(status: CooperationStatus | 'ALL', offset: number, signal: AbortSignal) {
  const query = new URLSearchParams({ limit: String(COOPERATION_PAGE_SIZE), offset: String(offset) });
  if (status !== 'ALL') query.set('status', status);
  return adminRequest<CooperationListResponse>(`${path}?${query}`, signal);
}

export function updateCooperationIntent(id: string, update: CooperationUpdate, signal: AbortSignal) {
  return adminRequest<{ data: { id: string } }>(`${path}/${encodeURIComponent(id)}`, signal, update, 'PATCH');
}

export function previewCooperationErasure(email: string, signal: AbortSignal) {
  return adminRequest<CooperationErasePreview>(`${path}/erase/preview`, signal, { email });
}

export function confirmCooperationErasure(request: CooperationEraseRequest, signal: AbortSignal) {
  return adminRequest<{ data: { count: number } }>(`${path}/erase`, signal, request);
}
