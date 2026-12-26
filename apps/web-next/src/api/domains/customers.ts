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

import { httpGet, httpPagedGet, httpPost, type PagedEnvelope } from '../http';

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

export interface LeadListItem {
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

  /** POST /api/leads/:leadId/accept */
  acceptLead(
    leadId: string,
    input: LeadDecisionInput = {},
    idempotencyKey?: string,
  ): Promise<{ accepted: boolean; eventId: string }> {
    return httpPost<{ accepted: boolean; eventId: string }>(
      `/leads/${encodeURIComponent(leadId)}/accept`,
      input,
      { idempotencyKey },
    );
  },

  /** POST /api/leads/:leadId/reject */
  rejectLead(leadId: string, input: LeadDecisionInput, idempotencyKey?: string): Promise<LeadListItem> {
    return httpPost<LeadListItem>(`/leads/${encodeURIComponent(leadId)}/reject`, input, { idempotencyKey });
  },

  /** GET /api/outreach/t0/touches?leadId=... */
  listT0Touches(leadId: string, signal?: AbortSignal): Promise<Array<Record<string, unknown>>> {
    return httpGet<Array<Record<string, unknown>>>('/outreach/t0/touches', {
      params: { leadId },
      signal,
    });
  },

  /** POST /api/outreach/t0/check（法域/禁运/T0 行内合规门禁，Admin & Member 均可调） */
  checkT0Eligibility(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return httpPost<Record<string, unknown>>('/outreach/t0/check', payload, { signal });
  },
};
