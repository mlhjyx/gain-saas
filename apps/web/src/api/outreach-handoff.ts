import { requestClient } from './request';

export interface PendingHandoff {
  sendId: string;
  draftId: string;
  attempt: number;
  createdAt: string;
  mailboxDomain: null | string;
  messageId: null | string;
  known: boolean;
  requested: boolean;
  proof: 'ACCEPTED' | 'NOT_SENT' | null;
  statusCode: null | number;
}

const path = (batchId: string) => `/outreach/batches/${encodeURIComponent(batchId)}/handoffs`;
export const handoffs = {
  list: (batchId: string) => requestClient.get<PendingHandoff[]>(path(batchId)),
  review: (batchId: string, body: {
    sendId: string;
    mailboxAddress: string;
    messageId: string;
    action: 'request' | 'confirm';
  }) => requestClient.post<{ state: 'ACCEPTED' | 'NOT_SENT' | 'UNCONFIRMED'; replayed: boolean }>(path(batchId), body),
};
