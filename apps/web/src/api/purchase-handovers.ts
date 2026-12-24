import { requestClient } from './request';

export interface HandoverItem {
  projectId: string;
  version: number;
  title: string | null;
  formerOwnerName: string | null;
  recipientId: string | null;
  recipientName: string | null;
  canAccept: boolean;
  canOffer: boolean;
  canCancel: boolean;
  stale: boolean;
  blocked: boolean;
  followupCount: number;
}

export interface HandoverList {
  admin: boolean;
  total: number;
  nextCursor: string | null;
  items: HandoverItem[];
  candidates: { id: string; name: string }[];
}

export type HandoverCommand = { projectId: string; requestId: string; version: number } & (
  | { action: 'offer'; recipientId: string }
  | { action: 'cancel' | 'accept' }
);

const path = '/purchase-handovers';
const options = { silentErrorToast: true, timeout: 20_000 };

export async function getHandovers(cursor?: string) {
  const page = await requestClient.get<HandoverList>(path, { ...options, params: { cursor } });
  if (!Array.isArray(page?.items) || !Array.isArray(page.candidates) ||
      typeof page.admin !== 'boolean' || !Number.isInteger(page.total) || page.total < page.items.length) {
    throw new Error('Invalid handover list');
  }
  return page;
}

export async function submitHandover(input: HandoverCommand) {
  const receipt = await requestClient.post<Omit<HandoverCommand, 'recipientId'>>(path, input, options);
  if (receipt?.projectId !== input.projectId || receipt.action !== input.action ||
      receipt.version !== input.version + 1 || receipt.requestId !== input.requestId) {
    throw new Error('Invalid handover receipt');
  }
}
