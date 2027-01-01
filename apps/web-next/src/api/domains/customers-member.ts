/**
 * Member 专属脱敏客户详情、公开角色/查人申请与图片渠道核验 API 客户端（物理隔离，零 403）。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/bff/routes.ts (GET /api/leads/:leadId/package)
 *  - apps/server/src/followup/member-contacts.controller.ts
 *
 * 关键红线：
 *  - 仅限 `/customers/lead/:leadId` 视图调用，严禁调用 GET /api/canonical-companies/:id；
 *  - member-contacts / image-contacts/review 强制 noStore: true，确保零个人 PII 泄露与最新状态。
 */

import { httpGet, httpPost } from '../http';
import type { CompanyChannelItem, SocialProfileItem } from './customers';
import type { ContactLookupRequestItem } from './workspace';

export interface LeadPackageData {
  lead_id: string;
  status: string;
  company: {
    canonical_company_id: string;
    name: string;
    domain?: string | null;
    country?: string | null;
    city?: string | null;
  };
  company_profile?: Record<string, unknown>;
  registered_address?: string | null;
  identifiers?: Record<string, string | null>;
  contact_points?: Array<{ kind: string; url: string; status: string }>;
  company_channels?: CompanyChannelItem[];
  published_number_summary?: Record<string, unknown> | null;
  social_profiles?: SocialProfileItem[];
  suggested_contact_path?: { kind: string; url: string; legal_note: string } | null;
  signals?: Array<{ type: string; at: string; url: string | null }>;
  scores?: Record<string, number | null | undefined>;
  fit?: {
    buyerVerification?: { status?: string };
    verdict?: string | null;
    buyerContactEligible?: boolean;
    buyerRevision?: string;
    reason_codes?: string[];
    reasons?: string[];
    [key: string]: unknown;
  };
  evidence?: Array<{ field: string; source_url: string; fetched_at: string }>;
  sanctions?: { status: string; screened_at: string | null };
  valid_until?: string | null;
  memberContactAccess?: {
    mayReviewImageContacts?: boolean;
    assigned: boolean;
    hasAssignedOwner?: boolean;
    canAccessLead?: boolean;
    channelsRestrictedByAssignment: boolean;
  };
}

export interface MemberPublicRole {
  id: string;
  title: string | null;
  department: string | null;
  seniority: string | null;
  hasVerifiedContactPoint: boolean;
}

export interface MemberPublicSource {
  field: string;
  sourceUrl: string;
  fetchedAt: string | null;
}

export interface MemberLeadContactsData {
  leadId: string;
  canonicalCompanyId: string | null;
  assigned: boolean;
  hasAssignedOwner?: boolean;
  canAccessLead?: boolean;
  restricted: boolean;
  personalContactsAllowed: boolean;
  roles: MemberPublicRole[];
  sources: MemberPublicSource[];
  /** A verified portal is a company entry only. Never map it to an outreach form. */
  companyChannels: (CompanyChannelItem & { contactTier?: 'C1'; subject_verified?: boolean })[];
  socialProfiles: SocialProfileItem[];
  publishedNumberSummary: Record<string, unknown> | null;
  lookupRequests: ContactLookupRequestItem[];
}

export interface CreateContactLookupInput {
  actionKind?: 'discover' | 'enrich' | 'verify';
  requestFreshPaid?: boolean;
  note?: string;
}

export interface CreateContactLookupResult {
  reusedExisting: boolean;
  deduplicated: boolean;
  request: ContactLookupRequestItem;
  roles: MemberPublicRole[];
}

export interface ReviewImageContactInput {
  targetId: string;
  kind: 'company' | 'personal' | 'published';
  decision: 'VALID' | 'INVALID';
  expectedStatus: 'PENDING' | 'VALID';
  basis:
    | 'official_image'
    | 'independent_source'
    | 'direct_confirmation'
    | 'incorrect_reading'
    | 'no_longer_valid';
}

export const memberCustomersApi = {
  /** GET /api/leads/:leadId/package（BFF 自动执行 Member 脱敏裁剪） */
  fetchLeadPackage(leadId: string, signal?: AbortSignal): Promise<LeadPackageData> {
    return httpGet<LeadPackageData>(`/leads/${encodeURIComponent(leadId)}/package`, { signal, noStore: true });
  },

  /** GET /api/followup/leads/:leadId/member-contacts（零个人 PII，no-store） */
  fetchMemberContacts(leadId: string, signal?: AbortSignal): Promise<MemberLeadContactsData> {
    return httpGet<MemberLeadContactsData>(
      `/followup/leads/${encodeURIComponent(leadId)}/member-contacts`,
      { noStore: true, signal },
    );
  },

  /** POST /api/followup/leads/:leadId/contact-lookup-requests（优先免费复用，否则推 Admin 审批） */
  createContactLookupRequest(
    leadId: string,
    input: CreateContactLookupInput = {},
  ): Promise<CreateContactLookupResult> {
    return httpPost<CreateContactLookupResult>(
      `/followup/leads/${encodeURIComponent(leadId)}/contact-lookup-requests`,
      input,
    );
  },

  /** POST /api/followup/leads/:leadId/image-contacts/review（no-store） */
  reviewImageContact(
    leadId: string,
    input: ReviewImageContactInput,
  ): Promise<{ status: 'VALID' | 'INVALID'; changed: boolean }> {
    return httpPost<{ status: 'VALID' | 'INVALID'; changed: boolean }>(
      `/followup/leads/${encodeURIComponent(leadId)}/image-contacts/review`,
      input,
      { noStore: true },
    );
  },
};
