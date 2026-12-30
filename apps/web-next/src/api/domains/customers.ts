/**
 * 客户工作台共享域 API 客户端（并完整 re-export Admin 与 Member 物理独立子域）。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/bff/routes.ts
 *  - apps/server/src/followup/member-contacts.controller.ts
 *  - apps/server/src/outreach/outreach.controller.ts
 *
 * 权限物理拆分铁律（零 403）：
 *  - 共享列表与反馈：`customersApi`（GET /api/canonical-companies、GET /api/leads 等，Admin & Member 均可调）；
 *  - Admin 专属全息详情与挖掘：`./customers-admin`（/customers/company/:companyId 独用，受 AdminGuard 保护）；
 *  - Member 专属脱敏详情与查人：`./customers-member`（/customers/lead/:leadId 独用，严禁调 /api/canonical-companies/:id）。
 */

import type { LeadEvidence } from '@/domains/customers/lead-eligibility';
import { httpGet, httpPagedGet, httpPost, LONG_TASK_TIMEOUT_MS, type PagedEnvelope } from '../http';
import type { T0EvaluationResult, T0ChannelKey } from '../../../../../packages/shared/src/outreach-t0';

export * from './customers-admin';
export * from './customers-member';

// ── 共享实体类型 ──

export interface CanonicalCompanyListItem {
  id: string;
  name?: string | null;
  domain?: string | null;
  country?: string | null;
  status?: string;
}

export interface LeadCompanySummary {
  canonical_company_id?: string;
  canonicalCompanyId?: string;
  name?: string | null;
  domain?: string | null;
  country?: string | null;
  city?: string | null;
}

export interface LeadListItem extends LeadEvidence {
  canonical_company_id?: string;
  id: string;
  icpId?: string;
  canonicalCompanyId?: string;
  status?: string;
  queue?: string;
  fitVerdict?: string | null;
  fitReasonCodes?: string[];
  totalScore?: number | null;
  scores?: Record<string, unknown> | null;
  scored?: boolean;
  queueBasis?: string;
  hasCompanyWrittenChannel?: boolean;
  hasNamedContactEmail?: boolean;
  createdAt?: string;
  updatedAt?: string;
  scoredAt?: string | null;
  company?: LeadCompanySummary | null;
  channelSummary?: Record<string, unknown> | null;
}

export interface CanonicalCompaniesQuery {
  cursor?: string;
  limit?: number;
  status?: string;
}

export interface LeadsQuery {
  buyerRoleStatus?: 'unknown' | 'other';
  icpId?: string;
  queue?: string;
  status?: string;
  limit?: number;
  cursor?: string;
}

export interface LeadDecisionInput {
  buyerRevision?: string;
  reason?: string;
  note?: string;
  reasonCode?: string;
}

export interface CompanyChannelItem {
  channel: string;
  value: string;
  status: string;
  sourceUrl?: string | null;
  phoneExt?: string | null;
  imageReviewId?: string | null;
  [key: string]: unknown;
}

export interface SocialProfileItem {
  platform: string;
  url: string;
  source?: string | null;
}

export interface CustomerTouchInput {
  leadId: string;
  channel: T0ChannelKey;
  target: string;
  outcome: 'OPENED' | 'COPIED' | 'SENT' | 'REPLIED';
  note?: string;
}

export interface CustomerTouch {
  id: string;
  leadId: string;
  channel: string;
  targetMasked: string | null;
  outcome: CustomerTouchInput['outcome'];
  note: string | null;
  createdAt: string;
}

export interface CustomerDraft {
  id: string;
  leadId: string;
  version: number;
  subject: string;
  body: string;
  bodyZh: string;
  language: string;
  createdAt: string;
  usedFacts: string[];
  translationStatus: 'ready' | 'pending_review';
  stale?: boolean;
  staleReasons?: string[];
  superseded?: boolean;
  preview?: boolean;
  sent?: boolean;
  delivered?: boolean;
}

// ── 共享客户表与线索接口（Admin & Member 均可调，零 403） ──

export const customersApi = {
  /** GET /api/canonical-companies（带 page 游标信封） */
  listCanonicalCompanies(
    params: CanonicalCompaniesQuery = {},
    signal?: AbortSignal,
  ): Promise<PagedEnvelope<CanonicalCompanyListItem>> {
    return httpPagedGet<CanonicalCompanyListItem>('/canonical-companies', {
      params: { ...params },
      signal,
    });
  },

  /** GET /api/leads（带 page 游标信封） */
  listLeads(params: LeadsQuery = {}, signal?: AbortSignal): Promise<PagedEnvelope<LeadListItem>> {
    return httpPagedGet<LeadListItem>('/leads', {
      params: { ...params },
      signal,
    });
  },

  /** POST /api/leads/:leadId/reject */
  rejectLead(leadId: string, input: LeadDecisionInput, idempotencyKey?: string): Promise<LeadListItem> {
    return httpPost<LeadListItem>(`/leads/${encodeURIComponent(leadId)}/reject`, input, { idempotencyKey });
  },

  /** GET /api/outreach/t0/touches?leadId=... */
  listT0Touches(leadId: string, signal?: AbortSignal): Promise<CustomerTouch[]> {
    return httpGet<CustomerTouch[]>('/outreach/t0/touches', {
      params: { leadId },
      noStore: true, signal,
    });
  },

  /** POST /api/outreach/t0/check（法域/禁运/T0 行内合规门禁，Admin & Member 均可调） */
  checkT0Eligibility(payload: {
    leadId: string; countryCode?: string; leadStatus?: string; sanctionsHold?: boolean;
    companyName?: string; contactRef?: string; email?: string; whatsappUrl?: string;
    formUrl?: string; linkedinUrl?: string; nameDerivedPendingReview?: boolean;
  }, signal?: AbortSignal) {
    return httpPost<T0EvaluationResult & Record<string, unknown>>('/outreach/t0/check', payload, { signal, noStore: true });
  },

  recordTouch(input: CustomerTouchInput, key: string) {
    return httpPost<CustomerTouch>('/outreach/t0/touches', input, {
      idempotencyKey: key, requiredReceiptId: 'id', noStore: true,
    });
  },

  latestDraft(leadId: string, signal?: AbortSignal) {
    return httpGet<CustomerDraft | null>('/leads/' + encodeURIComponent(leadId) + '/outreach-drafts', {
      noStore: true, signal,
    });
  },

  writeDraft(leadId: string, preview: boolean, key: string) {
    const path = '/leads/' + encodeURIComponent(leadId) + '/outreach-drafts' + (preview ? '/preview' : '');
    return httpPost<CustomerDraft>(path, { attemptId: key }, {
      idempotencyKey: key, requiredReceiptId: 'id', noStore: true, timeoutMs: LONG_TASK_TIMEOUT_MS,
    });
  },
};

// This endpoint is keyed by lead, never by a company name. Some leads have several
// deliveries. Never infer which version or product the salesperson intended.
interface FollowupHandoff {
  leadId: string;
  issue: string | null;
  options: Array<{ id: string; createdAt: string }>;
  selected: {
    engagementId: string;
    engagementVersion: number;
    buyerCompanyId: string;
    qualifiedLeadId: string;
    ownerMembershipId: string | null;
    ownerState: 'unassigned' | 'mine' | 'assigned' | 'inactive';
  } | null;
}

export type FollowupOwnerAction =
  | { action: 'claim'; engagementId: string }
  | { action: 'owner'; engagementId: string; ownerMembershipId: string | null; version: number };

export async function readFollowupOwner(leadId: string, companyId: string, delivery: string, signal: AbortSignal) {
  const { leadId: actual, options, selected, issue } = await httpGet<FollowupHandoff>(
    '/followup/engagements/by-lead/' + encodeURIComponent(leadId),
    { noStore: true, signal, params: { qualifiedLeadId: delivery || undefined } },
  );
  if (actual !== leadId || !Array.isArray(options) || issue === 'conflict' ||
    (selected && (selected.buyerCompanyId !== companyId || !selected.engagementId ||
      !options.some(item => item.id === selected.qualifiedLeadId) ||
      (delivery ? selected.qualifiedLeadId !== delivery : options.length !== 1)))) {
    throw new Error('Follow-up identity mismatch');
  }
  // Do not cache the handoff's contact candidates, email drafts or personal data.
  return {
    leadId, issue,
    options: options.map(({ id, createdAt }) => ({ id, createdAt })),
    selected: selected && {
      engagementId: selected.engagementId, engagementVersion: selected.engagementVersion,
      ownerMembershipId: selected.ownerMembershipId, ownerState: selected.ownerState,
      qualifiedLeadId: selected.qualifiedLeadId,
    },
  };
}

export function updateFollowupOwner(input: FollowupOwnerAction, key: string) {
  return httpPost<{ id: string; ownerMembershipId: string | null }>(
    '/followup/engagements/' + encodeURIComponent(input.engagementId) + '/' + input.action,
    input.action === 'claim' ? {} : { ownerMembershipId: input.ownerMembershipId, version: input.version },
    { noStore: true, idempotencyKey: key, requiredReceiptId: 'id' },
  );
}
