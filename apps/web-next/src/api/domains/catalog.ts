/**
 * 产品与资料（/catalog）业务域 API 客户端（100% 对齐 apps/server 真实源码）。
 *
 * 后端路由源码对照：
 *  - apps/server/src/bff/routes.ts:38-88（companies / offerings / claims / conflicts / seller-documents / profile-suggestions）
 *  - apps/server/src/bff/onboarding.controller.ts:276-1230（/api/onboarding/status|preview|company|suggestions|companies/:cid/products）
 *  - apps/server/src/tenant/claim-drafts.controller.ts:23-45（POST /api/onboarding/companies/:cid/claim-drafts）
 *  - apps/server/src/tenant/workspace-context.controller.ts:78-172（GET /api/workspace/usage-summary 存储配额）
 *
 * 硬红线：
 *  - Day-0 守卫：所有 `:companyId` 接口必经 assertValidCompanyId，严禁对 null 拼接 `/api/companies/null/...`；
 *  - ≤200MB 6MB 分片上传直连 ../upload-chunker.ts（presign + 分片 + complete + commit），识别 409 SELLER_DOCUMENT_QUOTA_EXCEEDED；
 *  - 配额基线：500 篇/空间、200 篇/公司、2 GiB/空间，80% warning / 95% critical 预警。
 */

import { ApiError, httpDelete, httpGet, httpPagedGet, httpPatch, httpPost, type PagedEnvelope } from '../http';
import {
  formatBytes, formatSpeed, MAX_BINARY_FILE_BYTES, MAX_PART_SIZE_BYTES, MAX_PDF_FILE_BYTES, MAX_TEXT_FILE_BYTES,
  UploadApiError, uploadSellerDocument, validateSellerDocumentFile,
  type SellerDocumentProgressItem, type UploadProgressSnapshot, type UploadQuotaDimension, type UploadSellerDocumentOptions,
} from '../upload-chunker';
import { fetchWorkspaceUsageSummary, type WorkspaceUsageSummary } from './workspace';

export {
  formatBytes, formatSpeed, MAX_BINARY_FILE_BYTES, MAX_PART_SIZE_BYTES, MAX_PDF_FILE_BYTES, MAX_TEXT_FILE_BYTES,
  UploadApiError, validateSellerDocumentFile,
  type SellerDocumentProgressItem, type UploadProgressSnapshot, type UploadQuotaDimension,
};

const enc = encodeURIComponent;

export const CATALOG_QUOTA_DEFAULTS = {
  maxDocumentsPerWorkspace: 500, maxDocumentsPerCompany: 200,
  maxBytesPerWorkspace: 2 * 1024 * 1024 * 1024, warnRatio: 0.8, criticalRatio: 0.95,
} as const;

export function assertValidCompanyId(companyId: string | null | undefined, operation: string): string {
  const id = typeof companyId === 'string' ? companyId.trim() : '';
  if (!id || id.toLowerCase() === 'null' || id.toLowerCase() === 'undefined') {
    throw new ApiError({
      status: 400, code: 'COMPANY_ID_REQUIRED',
      message: `COMPANY_ID_REQUIRED: cannot call ${operation} when companyId is null`,
    });
  }
  return id;
}

// ── 1. 卖家企业档案与 Day-0 建档类型 ──

export interface OnboardingStatus { complete: boolean; companyId: string | null }

export interface OnboardingCompanyInput {
  name?: string; website?: string; industry?: string; industryCode?: string;
  targetMarkets?: string[]; products?: string[]; productDescription?: string; businessEmail?: string;
}

export interface OnboardingPreviewStartInput {
  website?: string; name?: string; productDescription?: string; manual?: boolean;
}

export interface OnboardingPreview {
  companyId: string; name: string; website: string | null; status: string;
  state: 'not_started' | 'queued' | 'running' | 'ready' | 'failed';
  failure: { stage: string; code: string } | null; partial?: boolean; pagesAnalyzed: number;
  industry: {
    raw: string | null;
    suggested: { raw: string | null; code: string | null; label: string | null; labelEn: string | null; matched: boolean };
    options: Array<{ code: string; label: string; labelEn: string; labels?: Record<string, string>; parentCode?: string | null }>;
  };
  products: Array<{ name: string; source?: string | null; sourceUrl?: string | null; evidence?: string | null }>;
  markets: Array<{ code: string; name: string; labelEn?: string; evidence: string; sourceUrl?: string | null }>;
  documents?: { total: number; ready: number; processing: number; failed: number; items: Array<Record<string, unknown>> } | null;
  updatedAt?: string;
}

export type OnboardingPreviewState = { started: false } | { started: true; preview: OnboardingPreview };

export interface SellerCompanyProfile {
  id: string; version?: number; name?: string | null; website?: string | null; domain?: string | null;
  status?: string; industry?: string | null; industryCode?: string | null; targetMarkets?: string[];
  businessEmail?: string | null; summary?: string | null; understandingDeepState?: 'running' | 'ready' | 'failed' | null;
  understandingFailedAt?: string | null; understandingLastError?: string | null;
  understanding?: 'started' | 'not_started'; createdAt?: string;
}

export interface UpdateCompanyProfileInput {
  name?: string; website?: string; industry?: string; industryCode?: string;
  targetMarkets?: string[]; businessEmail?: string;
}

export interface CompanyCompleteness {
  status: string; approvedClaims: number; pendingClaims: number; offerings: number; conflictsOpen: number;
}

// ── 2. 产品/供给、已审事实与成员提议类型 ──

export interface CatalogOffering {
  id: string; name: string; description?: string | null; attributes?: Record<string, unknown> | null;
  sourceUrl?: string | null; evidence?: string | null; confidence?: number | null; createdAt?: string;
}

export interface CatalogClaim {
  id: string; companyId: string; type: string; factKey?: string | null; statement: string | null;
  status: 'INGESTED' | 'EXTRACTED' | 'NEEDS_REVIEW' | 'APPROVED' | 'EXPIRED' | 'REVOKED' | string;
  confidence?: number | null; version: number; requiresTypeReview?: boolean; originalWebsiteType?: string;
  evidence?: Array<{ sourceUrl?: string | null; snippet?: string | null; confidence?: number | null }>;
  documentSource?: {
    status: 'CURRENT' | 'UNAVAILABLE'; documentId: string | null; parseRevision: number | null;
    documentFilename?: string | null; pageNumber?: number | null; pages?: number[];
    pageImageUrl?: string | null; pageImageAvailable?: boolean;
  } | null;
  createdAt?: string;
}

export interface CatalogClaimGroup {
  groupKey: string; groupBy: 'page' | 'series'; label: string; documentId: string | null;
  documentFilename: string | null; pageNumber: number | null; pages: number[];
  pageImageUrl: string | null; pageImageAvailable: boolean; totalCount: number; visualCount: number;
  claims: CatalogClaim[];
}

export interface CatalogConflict {
  id: string; companyId?: string; claimType?: string; status?: string; createdAt?: string;
  claimA?: { id: string; statement: string; status: string; type: string } | null;
  claimB?: { id: string; statement: string; status: string; type: string } | null;
}

export interface OnboardingSuggestionInput extends OnboardingCompanyInput {
  companyId?: string | null; expectedVersion?: number; kind?: 'onboarding' | 'profile_update'; note?: string;
}

export interface OnboardingSuggestionItem {
  id: string; companyId: string | null; baseVersion?: number | null; kind: 'onboarding' | 'profile_update' | string;
  payload: OnboardingCompanyInput; note: string | null; status: 'PENDING' | 'APPLYING' | 'APPROVED' | 'REJECTED' | string;
  submitterUserId: string; decidedByUserId: string | null; decisionNote: string | null;
  decidedAt: string | null; createdAt: string; updatedAt: string;
}

export interface ProfileSuggestionItem {
  id: string; baseVersion: number; patch: UpdateCompanyProfileInput & { productDescription?: string };
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | string; createdAt: string;
}

// ── 3. 资料/画册文档与存储配额 ──

export interface CatalogDocument extends SellerDocumentProgressItem {
  companyId?: string; kind?: string; retiredDraftCount?: number; retiredDraftNotice?: string | null;
}

export interface CatalogDocumentSearchHit {
  documentId: string; filename: string; seq: number; text: string; score: number; answerabilityVerified?: boolean;
}

export interface StorageQuotaOverview {
  workspaceDocsUsed: number; workspaceDocsLimit: number; companyDocsUsed: number | null; companyDocsLimit: number;
  bytesUsed: number; bytesLimit: number; peakRatio: number; alertLevel: 'ok' | 'warning' | 'critical';
  isDefaultQuota: boolean; rawUsage: WorkspaceUsageSummary;
}

export function computeStorageQuotaOverview(
  usage: WorkspaceUsageSummary,
  companyDocsUsed: number | null = null,
): StorageQuotaOverview {
  const q = usage.saas?.storageQuota;
  const workspaceDocsLimit = q?.maxDocumentsPerWorkspace ?? CATALOG_QUOTA_DEFAULTS.maxDocumentsPerWorkspace;
  const companyDocsLimit = q?.maxDocumentsPerCompany ?? CATALOG_QUOTA_DEFAULTS.maxDocumentsPerCompany;
  const parsedBytes = q?.maxBytesPerWorkspace ? Number(q.maxBytesPerWorkspace) : NaN;
  const bytesLimit = Number.isFinite(parsedBytes) && parsedBytes > 0 ? parsedBytes : CATALOG_QUOTA_DEFAULTS.maxBytesPerWorkspace;
  const workspaceDocsUsed = Number(usage.sellerDocuments?.total ?? 0);
  const bytesUsed = Number(usage.sellerDocuments?.totalBytes ?? 0);
  const peakRatio = Math.max(
    0,
    workspaceDocsLimit > 0 ? workspaceDocsUsed / workspaceDocsLimit : 0,
    bytesLimit > 0 ? bytesUsed / bytesLimit : 0,
    companyDocsUsed !== null && companyDocsLimit > 0 ? companyDocsUsed / companyDocsLimit : 0,
  );
  const alertLevel: 'ok' | 'warning' | 'critical' =
    peakRatio >= CATALOG_QUOTA_DEFAULTS.criticalRatio ? 'critical'
      : peakRatio >= CATALOG_QUOTA_DEFAULTS.warnRatio ? 'warning' : usage.saas?.alertLevel ?? 'ok';
  return {
    workspaceDocsUsed, workspaceDocsLimit, companyDocsUsed, companyDocsLimit,
    bytesUsed, bytesLimit, peakRatio, alertLevel, isDefaultQuota: q?.isDefault ?? true, rawUsage: usage,
  };
}

// ── 4. 产品与资料域 API 客户端 ──

export const catalogApi = {
  // Day-0 建档与卖家企业档案
  getOnboardingStatus(signal?: AbortSignal): Promise<OnboardingStatus> {
    return httpGet<OnboardingStatus>('/onboarding/status', { signal, noStore: true });
  },
  getOnboardingPreview(signal?: AbortSignal): Promise<OnboardingPreviewState> {
    return httpGet<OnboardingPreviewState>('/onboarding/preview', { signal });
  },
  /** 仅 Admin 可调。 */
  startOnboardingPreview(input: OnboardingPreviewStartInput): Promise<{ started: true; preview: OnboardingPreview }> {
    return httpPost<{ started: true; preview: OnboardingPreview }>('/onboarding/preview', input);
  },
  /** 仅 Admin 可调。 */
  completeOnboardingCompany(input: OnboardingCompanyInput, idempotencyKey?: string): Promise<SellerCompanyProfile> {
    return httpPost<SellerCompanyProfile>('/onboarding/company', input, { idempotencyKey });
  },
  listCompanies(signal?: AbortSignal): Promise<SellerCompanyProfile[]> {
    return httpGet<SellerCompanyProfile[]>('/companies', { signal });
  },
  getCompany(companyId: string | null | undefined, signal?: AbortSignal): Promise<SellerCompanyProfile> {
    return httpGet<SellerCompanyProfile>(`/companies/${enc(assertValidCompanyId(companyId, 'getCompany'))}`, { signal });
  },
  getCompanyCompleteness(companyId: string | null | undefined, signal?: AbortSignal): Promise<CompanyCompleteness> {
    return httpGet<CompanyCompleteness>(`/companies/${enc(assertValidCompanyId(companyId, 'getCompanyCompleteness'))}/completeness`, { signal });
  },
  getCompanyUnderstandingPreview(companyId: string | null | undefined, signal?: AbortSignal): Promise<OnboardingPreview> {
    return httpGet<OnboardingPreview>(`/companies/${enc(assertValidCompanyId(companyId, 'getCompanyUnderstandingPreview'))}/understanding-preview`, { signal });
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  createCompany(input: OnboardingCompanyInput, idempotencyKey?: string): Promise<SellerCompanyProfile> {
    return httpPost<SellerCompanyProfile>('/companies', input, { idempotencyKey });
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  updateCompany(companyId: string | null | undefined, input: UpdateCompanyProfileInput): Promise<SellerCompanyProfile> {
    return httpPatch<SellerCompanyProfile>(`/companies/${enc(assertValidCompanyId(companyId, 'updateCompany'))}`, input);
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  confirmCompany(companyId: string | null | undefined): Promise<SellerCompanyProfile> {
    return httpPost<SellerCompanyProfile>(`/companies/${enc(assertValidCompanyId(companyId, 'confirmCompany'))}/confirm`, {});
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  retryCompanyUnderstanding(companyId: string | null | undefined, attemptId: string, options?: { stage?: 'full' | 'deep'; website?: string }): Promise<SellerCompanyProfile> {
    return httpPost<SellerCompanyProfile>(`/companies/${enc(assertValidCompanyId(companyId, 'retryCompanyUnderstanding'))}/understanding/retry`, { attemptId, ...options });
  },
  recomputeCompanyUnderstanding(companyId: string | null | undefined, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return httpPost<Record<string, unknown>>(`/companies/${enc(assertValidCompanyId(companyId, 'recomputeCompanyUnderstanding'))}/understanding/recompute`, input);
  },

  // 产品/供给与已审事实
  listOfferings(companyId: string | null | undefined, signal?: AbortSignal): Promise<CatalogOffering[]> {
    return httpGet<CatalogOffering[]>(`/companies/${enc(assertValidCompanyId(companyId, 'listOfferings'))}/offerings`, { signal });
  },
  /** 仅 Admin 可调（POST /api/onboarding/companies/:companyId/products）。 */
  updateCompanyProducts(companyId: string | null | undefined, expectedVersion: number, products: string[]): Promise<SellerCompanyProfile> {
    return httpPost<SellerCompanyProfile>(`/onboarding/companies/${enc(assertValidCompanyId(companyId, 'updateCompanyProducts'))}/products`, { expectedVersion, products });
  },
  listClaims(companyId: string | null | undefined, status?: string, signal?: AbortSignal): Promise<CatalogClaim[]> {
    return httpGet<CatalogClaim[]>(`/companies/${enc(assertValidCompanyId(companyId, 'listClaims'))}/claims`, {
      params: status ? { status } : undefined, signal,
    });
  },
  listClaimGroups(companyId: string | null | undefined, params: { groupBy?: 'page' | 'series'; status?: string } = {}, signal?: AbortSignal): Promise<CatalogClaimGroup[]> {
    return httpGet<CatalogClaimGroup[]>(`/companies/${enc(assertValidCompanyId(companyId, 'listClaimGroups'))}/claims/groups`, {
      params: { groupBy: params.groupBy ?? 'page', ...(params.status ? { status: params.status } : {}) }, signal,
    });
  },
  createClaim(companyId: string | null | undefined, input: { type: string; statement: string; evidence?: string }): Promise<CatalogClaim> {
    return httpPost<CatalogClaim>(`/companies/${enc(assertValidCompanyId(companyId, 'createClaim'))}/claims`, input);
  },
  synthesizeClaimDrafts(companyId: string | null | undefined): Promise<{ created: number; skipped: number; claims: CatalogClaim[] }> {
    return httpPost<{ created: number; skipped: number; claims: CatalogClaim[] }>(`/onboarding/companies/${enc(assertValidCompanyId(companyId, 'synthesizeClaimDrafts'))}/claim-drafts`, {});
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  approveClaim(claimId: string, input: { expectedVersion?: number; visualReviewConfirmed?: boolean; reviewedType?: string } = {}): Promise<CatalogClaim> {
    return httpPost<CatalogClaim>(`/claims/${enc(claimId)}/approve`, input);
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  rejectClaim(claimId: string, expectedVersion?: number): Promise<CatalogClaim> {
    return httpPost<CatalogClaim>(`/claims/${enc(claimId)}/reject`, typeof expectedVersion === 'number' ? { expectedVersion } : {});
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  revokeClaim(claimId: string, expectedVersion?: number): Promise<CatalogClaim> {
    return httpPost<CatalogClaim>(`/claims/${enc(claimId)}/revoke`, typeof expectedVersion === 'number' ? { expectedVersion } : {});
  },
  listConflicts(companyId: string | null | undefined, status = 'OPEN', signal?: AbortSignal): Promise<CatalogConflict[]> {
    return httpGet<CatalogConflict[]>(`/companies/${enc(assertValidCompanyId(companyId, 'listConflicts'))}/conflicts`, { params: { status }, signal });
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  resolveConflict(conflictId: string, keep: 'a' | 'b'): Promise<CatalogConflict> {
    return httpPost<CatalogConflict>(`/conflicts/${enc(conflictId)}/resolve`, { keep });
  },

  // 成员提议流（Day-0 companyId === null 可走 /onboarding/suggestions）
  submitOnboardingSuggestion(input: OnboardingSuggestionInput): Promise<OnboardingSuggestionItem> {
    return httpPost<OnboardingSuggestionItem>('/onboarding/suggestions', input);
  },
  listOnboardingSuggestions(params: { companyId?: string; status?: 'PENDING' | 'APPLYING' | 'APPROVED' | 'REJECTED' } = {}, signal?: AbortSignal): Promise<OnboardingSuggestionItem[]> {
    return httpGet<OnboardingSuggestionItem[]>('/onboarding/suggestions', { params, signal });
  },
  /** 仅 Admin 可调。 */
  reviewOnboardingSuggestion(
    suggestionId: string,
    decision: 'approve' | 'reject',
    input: { decisionNote?: string; expectedVersion?: number } = {},
  ): Promise<OnboardingSuggestionItem & { appliedToEngine?: boolean; requiresManualOnboarding?: boolean; updatedCompanyVersion?: number }> {
    return httpPost(`/onboarding/suggestions/${enc(suggestionId)}/${decision}`, input);
  },
  submitCompanyProfileSuggestion(companyId: string | null | undefined, input: UpdateCompanyProfileInput & { expectedVersion: number }): Promise<ProfileSuggestionItem> {
    return httpPost<ProfileSuggestionItem>(`/companies/${enc(assertValidCompanyId(companyId, 'submitCompanyProfileSuggestion'))}/profile-suggestions`, input);
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  listCompanyProfileSuggestions(companyId: string | null | undefined, signal?: AbortSignal): Promise<ProfileSuggestionItem[]> {
    return httpGet<ProfileSuggestionItem[]>(`/companies/${enc(assertValidCompanyId(companyId, 'listCompanyProfileSuggestions'))}/profile-suggestions`, { signal });
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  reviewCompanyProfileSuggestion(companyId: string | null | undefined, suggestionId: string, decision: 'approve' | 'reject'): Promise<ProfileSuggestionItem> {
    return httpPost<ProfileSuggestionItem>(`/companies/${enc(assertValidCompanyId(companyId, 'reviewCompanyProfileSuggestion'))}/profile-suggestions/${enc(suggestionId)}/${decision}`, {});
  },

  // 资料/画册文档、存储配额与 ≤200MB 6MB 分片上传
  async getStorageQuotaOverview(companyDocsUsed: number | null = null, signal?: AbortSignal): Promise<StorageQuotaOverview> {
    return computeStorageQuotaOverview(await fetchWorkspaceUsageSummary(30, signal), companyDocsUsed);
  },
  listSellerDocuments(companyId: string | null | undefined, cursor?: string, signal?: AbortSignal): Promise<PagedEnvelope<CatalogDocument>> {
    return httpPagedGet<CatalogDocument>(`/companies/${enc(assertValidCompanyId(companyId, 'listSellerDocuments'))}/seller-documents`, {
      params: cursor ? { cursor } : undefined, noStore: true, signal,
    });
  },
  searchSellerDocuments(companyId: string | null | undefined, q: string, limit = 10, signal?: AbortSignal): Promise<CatalogDocumentSearchHit[]> {
    return httpGet<CatalogDocumentSearchHit[]>(`/companies/${enc(assertValidCompanyId(companyId, 'searchSellerDocuments'))}/seller-documents/search`, {
      params: { q, limit }, signal,
    });
  },
  getSellerDocument(documentId: string, signal?: AbortSignal): Promise<CatalogDocument> {
    return httpGet<CatalogDocument>(`/seller-documents/${enc(documentId)}`, { signal });
  },
  getSellerDocumentPageImageUrl(documentId: string, pageNumber: number): string {
    return `/api/seller-documents/${enc(documentId)}/pages/${enc(String(pageNumber))}/image`;
  },
  getSellerDocumentDownloadUrl(documentId: string, signal?: AbortSignal): Promise<{ url: string; expiresAt: string }> {
    return httpGet<{ url: string; expiresAt: string }>(`/seller-documents/${enc(documentId)}/download-url`, { signal });
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  retrySellerDocument(documentId: string, mode?: string): Promise<CatalogDocument> {
    return httpPost<CatalogDocument>(`/seller-documents/${enc(documentId)}/retry`, mode ? { mode } : {});
  },
  /** 仅 Admin 可调（BFF access: 'admin'）。 */
  deleteSellerDocument(documentId: string): Promise<{ id: string }> {
    return httpDelete<{ id: string }>(`/seller-documents/${enc(documentId)}`);
  },
  /** ≤200MB / 6MB 分片上传入口（直连 upload-chunker.ts，识别 409 SELLER_DOCUMENT_QUOTA_EXCEEDED）。 */
  uploadDocument(options: Omit<UploadSellerDocumentOptions, 'companyId'> & { companyId: string | null | undefined }): Promise<SellerDocumentProgressItem> {
    return uploadSellerDocument({ ...options, companyId: assertValidCompanyId(options.companyId, 'uploadDocument') });
  },
};
