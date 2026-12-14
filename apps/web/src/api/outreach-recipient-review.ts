import { requestClient } from './request';

export type RecipientReviewStatus = 'CONFIRMED' | 'DISMISSED' | 'PENDING';
export type RecipientReviewListStatus = 'ALL' | RecipientReviewStatus;
export type RecipientReviewKind = 'REFUSAL' | 'REPORT';
export type RecipientReviewLegacyAction = 'COMPLAINT' | 'NONE' | 'OPT_OUT' | 'UNSUBSCRIBE';
export type RecipientReviewSource = 'imap' | 'manual';
export type RecipientReviewSignalSource = 'body' | 'header' | 'rule' | 'subject';

export interface RecipientReviewSignal {
  id: string;
  source: RecipientReviewSignalSource;
  at: number | null;
}

export interface RecipientReviewOrigin {
  replyId: string;
  sendId: string | null;
  batchId: string | null;
  draftId: string | null;
  contactRef: string | null;
  companyName: string | null;
  source: RecipientReviewSource;
}

export interface RecipientReviewSummary {
  id: string;
  status: RecipientReviewStatus;
  kind: RecipientReviewKind;
  companyScope?: boolean;
  personalSuppressed?: boolean;
  personalRefused?: boolean;
  companyReleasedAt?: string | null;
  companyDomain?: string | null;
  affectedContactCount?: number;
  recipientEmail: string | null;
  senderVerified: boolean;
  signals: RecipientReviewSignal[];
  longReply: boolean;
  subjectOnly: boolean;
  automatic: boolean;
  legacyAction: RecipientReviewLegacyAction;
  subject: string | null;
  receivedAt: string;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  origin: RecipientReviewOrigin;
  originalAvailable: boolean;
}

export interface RecipientReviewDetail extends RecipientReviewSummary {
  excerpt: string | null;
  excerptTruncated: boolean;
}

export interface RecipientReviewListResponse {
  items: RecipientReviewSummary[];
  nextCursor: string | null;
  pendingCount: number;
  pilot: boolean;
}

export interface RecipientReviewOriginal {
  format: 'excerpt' | 'html' | 'text' | 'unavailable';
  body: string;
}

export interface RecipientReviewDecisionInput {
  commandId: string;
  decision: 'confirm' | 'dismiss';
  personalOnly?: true;
  note?: string;
}

export interface RecipientReviewDecisionResult {
  id: string;
  status: RecipientReviewStatus;
  replayed: boolean;
  localStop: 'existing' | 'written' | null;
  sync: 'local_only' | 'queued' | 'skipped_invalid' | null;
}

interface RequestOptions {
  silentErrorToast?: boolean;
}

export function extractApiErrorCode(error: unknown): string | undefined {
  const data = (error as { response?: { data?: { error?: { code?: unknown } } } })?.response?.data;
  const code = data?.error?.code;
  return typeof code === 'string' && code.trim() ? code.trim() : undefined;
}

export function extractHttpStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } })?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

export const outreachRecipientReviewApi = {
  list: (
    params: { cursor?: string; limit?: number; status?: RecipientReviewListStatus } = {},
    options: RequestOptions = {},
  ) =>
    requestClient.get<RecipientReviewListResponse>('/outreach/recipient-reviews', {
      params: {
        status: params.status ?? 'PENDING',
        limit: params.limit ?? 50,
        ...(params.cursor ? { cursor: params.cursor } : {}),
      },
      ...(options.silentErrorToast ? { silentErrorToast: true } : {}),
    } as Record<string, unknown>),

  detail: (id: string, options: RequestOptions = {}) =>
    requestClient.get<RecipientReviewDetail>(
      `/outreach/recipient-reviews/${encodeURIComponent(id)}`,
      (options.silentErrorToast ? { silentErrorToast: true } : {}) as Record<string, unknown>,
    ),

  original: (id: string, options: RequestOptions = {}) =>
    requestClient.get<RecipientReviewOriginal>(
      `/outreach/recipient-reviews/${encodeURIComponent(id)}/original`,
      (options.silentErrorToast ? { silentErrorToast: true } : {}) as Record<string, unknown>,
    ),

  releaseCompany: (id: string, reason: string) =>
    requestClient.post<{ companyReleasedAt: string }>(
      `/outreach/recipient-reviews/${encodeURIComponent(id)}/release-company`,
      { reason },
    ),

  decide: (
    id: string,
    body: RecipientReviewDecisionInput,
    options: RequestOptions = {},
  ) =>
    requestClient.post<RecipientReviewDecisionResult>(
      `/outreach/recipient-reviews/${encodeURIComponent(id)}/decision`,
      body,
      (options.silentErrorToast ? { silentErrorToast: true } : {}) as Record<string, unknown>,
    ),
};
