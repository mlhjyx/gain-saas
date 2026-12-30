/**
 * Admin 专属客户全息详情、挖掘、验证、DNC 复核与查人审批 API 客户端（物理隔离，严禁 Member 视图导入）。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/bff/routes.ts
 *  - apps/server/src/followup/member-contacts.controller.ts
 *  - apps/server/src/outreach/outreach.controller.ts
 *
 * 关键红线：
 *  - 全部接口受 AdminGuard 保护，仅限管理员详情、已授权线索的人员预览及治理动作调用；
 *  - discover / enrich / guess-emails / approve 均为 240s 长耗时接口（带 AbortSignal 取消免责）；
 *  - checkWorkspaceDncChannels 透传 X-DNC-Email-Check-Id 并强制 no-store。
 */

import {
  httpGet,
  httpPagedGet,
  httpPost,
  LONG_TASK_TIMEOUT_MS,
  type PagedEnvelope,
} from '../http';
import type { CompanyChannelItem, SocialProfileItem } from './customers';
import type { ContactLookupRequestItem } from './workspace';

export type ContactPointStatus = 'UNVERIFIED' | 'VALID' | 'RISKY' | 'INVALID' | 'BLOCKED' | string;
export type LawfulBasisKind = 'legitimate_interest' | 'consent' | 'contract' | 'legal_obligation';

export interface CanonicalContactPoint {
  id: string;
  type: 'email' | 'phone' | 'whatsapp' | 'linkedin' | 'external_id' | string;
  value: string;
  status: ContactPointStatus;
  verificationState?: string | null;
  outreachMode?: string | null;
  copyValue?: string | null;
  actionHref?: string | null;
  rawLabel?: string | null;
  pageLocation?: string | null;
  review?: string | null;
  alsoCompanyHotline?: boolean;
  verifiedAt?: string | null;
  suppression?: Record<string, unknown> | null;
}

export interface CanonicalContact {
  avatarUrl?: string | null;
  id: string;
  companyId?: string;
  fullName: string;
  /** 为 true 时表示姓名系由邮箱推测生成、待核实，外联称呼不得当真名。 */
  nameDerivedPendingReview?: boolean;
  affiliationStatus?: string | null;
  title?: string | null;
  seniority?: string | null;
  department?: string | null;
  createdAt?: string;
  suppression?: Record<string, unknown> | null;
  contactPoints?: CanonicalContactPoint[];
}

export interface ContactEvidence {
  id?: string;
  entityType?: 'company' | 'contact' | string;
  entityId: string;
  field: string;
  value?: Record<string, unknown> | null;
  providerKey?: string;
  license?: string;
  sourceUrl?: string | null;
  fetchedAt?: string;
  allowedActions?: string[] | null;
}

export interface CanonicalCompanyDetail {
  company: {
    id: string;
    name?: string | null;
    domain?: string | null;
    country?: string | null;
    status?: string;
    contacts?: CanonicalContact[];
  };
  evidence: ContactEvidence[];
  contactChannels?: CompanyChannelItem[];
  contactPoints?: Array<{ kind: string; value: string; status: string }>;
  socialProfiles?: SocialProfileItem[];
  publishedNumbers?: Array<Record<string, unknown>>;
  unifiedContactMethods?: Array<Record<string, unknown>>;
}

export interface ContactComplianceInput {
  /** BFF 自动注入平台级 LIA（OWNER-DECISION-2026-10-11），仅覆盖时显式传。 */
  lawfulBasis?: LawfulBasisKind;
  lawfulBasisRef?: string;
  lawfulBasisNote?: string;
}

export interface ContactVerificationResult {
  id?: string;
  status?: string;
  verification?: { status?: string };
}

export interface DiscoverContactsInput extends ContactComplianceInput {
  leadId?: string;
  attemptId?: string;
}

export interface DiscoverContactsResult {
  contacts: CanonicalContact[];
  writeDelta?: {
    created: number;
    merged: number;
    modified: number;
    newChannels: number;
    existingOnly: number;
    visible: number;
  };
  skippedSuppressed?: number;
  skippedInvalid?: number;
  diagnostics?: Record<string, number>;
}

export interface EnrichContactsInput extends ContactComplianceInput {
  leadId?: string;
  attemptId?: string;
  contactIds?: string[];
}

export interface EnrichContactsResult {
  status: string;
  executionId?: string;
  reasonCode?: string;
  tier?: string;
  attempted?: number;
  results?: Array<{ contactId: string; status: string }>;
}

export interface GuessEmailsInput extends ContactComplianceInput {
  maxContacts?: number;
  maxProbe?: number;
}

export interface WorkspaceDncCheckInput {
  channels: Array<{ channel: string; value: string }>;
}

export interface ApproveLookupInput {
  executeNow?: boolean;
  decisionNote?: string;
}

export interface RejectLookupInput {
  decisionNote?: string;
}

export const adminCustomersApi = {
  /** GET /api/canonical-companies/:id（AdminGuard；严禁 Member 调用） */
  fetchCompanyDetail(companyId: string, signal?: AbortSignal): Promise<CanonicalCompanyDetail> {
    return httpGet<CanonicalCompanyDetail>(`/canonical-companies/${encodeURIComponent(companyId)}`, { signal, noStore: true });
  },

  /** POST /api/canonical-companies/:id/discover-contacts（AdminGuard，240s 长耗时） */
  discoverContacts(
    companyId: string,
    input: DiscoverContactsInput = {},
    signal?: AbortSignal,
  ): Promise<DiscoverContactsResult> {
    return httpPost<DiscoverContactsResult>(
      `/canonical-companies/${encodeURIComponent(companyId)}/discover-contacts`,
      input,
      { timeoutMs: LONG_TASK_TIMEOUT_MS, signal, idempotencyKey: input.attemptId },
    );
  },

  /** POST /api/canonical-companies/:id/enrich-contacts（AdminGuard，240s 长耗时） */
  enrichContacts(
    companyId: string,
    input: EnrichContactsInput = {},
    signal?: AbortSignal,
  ): Promise<EnrichContactsResult> {
    return httpPost<EnrichContactsResult>(
      `/canonical-companies/${encodeURIComponent(companyId)}/enrich-contacts`,
      input,
      { timeoutMs: LONG_TASK_TIMEOUT_MS, signal },
    );
  },

  /** POST /api/canonical-companies/:id/guess-emails（AdminGuard，240s 长耗时） */
  guessEmails(
    companyId: string,
    input: GuessEmailsInput = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return httpPost<Record<string, unknown>>(
      `/canonical-companies/${encodeURIComponent(companyId)}/guess-emails`,
      input,
      { timeoutMs: LONG_TASK_TIMEOUT_MS, signal },
    );
  },

  /** POST /api/contact-points/:pointId/verify（AdminGuard，120s 长耗时） */
  verifyContactPoint(
    pointId: string,
    input: ContactComplianceInput = {},
    signal?: AbortSignal,
  ): Promise<ContactVerificationResult> {
    return httpPost<ContactVerificationResult>(`/contact-points/${encodeURIComponent(pointId)}/verify`, input, {
      timeoutMs: 120_000,
      signal,
    });
  },

  /** POST /api/canonical-companies/:id/published-numbers/:numberId/assign-contact（AdminGuard） */
  assignPublishedNumber(
    companyId: string,
    numberId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return httpPost<Record<string, unknown>>(
      `/canonical-companies/${encodeURIComponent(companyId)}/published-numbers/${encodeURIComponent(numberId)}/assign-contact`,
      input,
    );
  },

  /** GET /api/canonical-companies/:id/contact-enrichment-results（AdminGuard） */
  listEnrichmentResults(
    companyId: string,
    params: { cursor?: string; runId?: string } = {},
    signal?: AbortSignal,
  ): Promise<PagedEnvelope<Record<string, unknown>>> {
    return httpPagedGet<Record<string, unknown>>(
      `/canonical-companies/${encodeURIComponent(companyId)}/contact-enrichment-results`,
      { params, signal },
    );
  },

  /** POST /api/outreach/dnc/workspace/check-channels（AdminGuard，带 X-DNC-Email-Check-Id & no-store） */
  checkWorkspaceDncChannels(
    input: WorkspaceDncCheckInput,
    dncEmailCheckId?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return httpPost<Record<string, unknown>>('/outreach/dnc/workspace/check-channels', input, {
      dncEmailCheckId,
      noStore: true,
      signal,
    });
  },

  /** POST /api/followup/contact-lookup-requests/:requestId/approve（AdminGuard，240s，防重扣费） */
  approveLookupRequest(
    requestId: string,
    input: ApproveLookupInput = {},
    signal?: AbortSignal,
  ): Promise<{ request: ContactLookupRequestItem; executionResult?: unknown }> {
    return httpPost<{ request: ContactLookupRequestItem; executionResult?: unknown }>(
      `/followup/contact-lookup-requests/${encodeURIComponent(requestId)}/approve`,
      input,
      { timeoutMs: LONG_TASK_TIMEOUT_MS, signal },
    );
  },

  /** POST /api/followup/contact-lookup-requests/:requestId/reject（AdminGuard） */
  rejectLookupRequest(
    requestId: string,
    input: RejectLookupInput = {},
  ): Promise<{ request: ContactLookupRequestItem }> {
    return httpPost<{ request: ContactLookupRequestItem }>(
      `/followup/contact-lookup-requests/${encodeURIComponent(requestId)}/reject`,
      input,
    );
  },

  /** POST /api/leads/:leadId/sanctions-review（AdminGuard） */
  reviewLeadSanctions(
    leadId: string,
    input: { decision: 'cleared_false_positive' | 'confirmed_true_hit'; note?: string },
  ): Promise<{ leadId: string; reviewState: string }> {
    return httpPost<{ leadId: string; reviewState: string }>(
      `/leads/${encodeURIComponent(leadId)}/sanctions-review`,
      input,
    );
  },
};
