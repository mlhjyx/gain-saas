/**
 * GainOS 业务 API(BFF 路由表透传；错误已由 request.ts 统一解包/映射,PRD §14)。
 * 字段命名跟随引擎 OpenAPI(packages/engine-client);未知字段一律防御性可选。
 */
import type { components, operations } from '@gain-saas/engine-client';
import type {
  ChannelSuppressionStatus,
  EmailTruncationReason,
  WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';

import type {
  SellerDocumentPageProgress,
  SellerDocumentParsedMeta,
} from './seller-documents-upload';

import { useAppConfig } from '@vben/hooks';
import { preferences } from '@vben/preferences';
import { baseRequestClient, requestClient } from '#/api/request';
import { newAttemptId } from '#/utils/attempt-id';
import { httpFailureCopy, httpFailureTechText } from './failure-copy';
import { buildExecutionBody, buildManagedExecutionBody, type DiscoveryDeliveryTarget, type ExecutionFeatureOptions } from './execution-body';

const { apiURL } = useAppConfig(import.meta.env, import.meta.env.PROD);

export interface CompanyProfile {
  id?: string;
  createdAt?: string;
  version?: number;
  name?: string | null;
  website?: string | null;
  domain?: string | null;
  status?: string;
  industry?: string | null;
  /** 受控行业码（canonical_taxonomy kind=industry 的 ISIC code；自由文本行业时为空）。 */
  industryCode?: string | null;
  /** 目标市场（ISO 3166-1 alpha-2；注册引导填写的卖家事实）。 */
  targetMarkets?: string[];
  /** 公司级询盘接收缺省邮箱（注册引导填写）。 */
  businessEmail?: string | null;
  summary?: string | null;
  publicContacts?: Array<{ label?: string; value?: string; sourceUrl?: string | null; status?: string | null }>;
  completeness?: unknown;
  understandingDeepState?: 'running' | 'ready' | 'failed' | null;
  /** 最近一次理解失败的时间（ISO）；非空且 status=DRAFT 时允许重试。 */
  understandingFailedAt?: string | null;
  /** 理解失败的错误标签（stage:ErrorType），仅诊断展示。 */
  understandingLastError?: string | null;
  /** 仅创建响应携带：无官网时理解不会触发（引擎 D17）。 */
  understanding?: 'started' | 'not_started';
  created_at?: string;
}

export interface CompanyCompleteness {
  status: string;
  approvedClaims: number;
  pendingClaims: number;
  offerings: number;
  conflictsOpen: number;
}

export interface CompanyConflict {
  id: string;
  companyId?: string;
  claimType?: string;
  status?: string;
  createdAt?: string;
  claimA?: { id: string; statement: string; status: string; type: string } | null;
  claimB?: { id: string; statement: string; status: string; type: string } | null;
}

export interface CompanyOffering {
  id: string;
  name: string;
  description?: string | null;
  attributes?: Record<string, unknown> | null;
  sourceUrl?: string | null;
  evidence?: string | null;
  confidence?: number | null;
  createdAt?: string;
}

export interface CompanyClaimDocumentSource {
  status: 'CURRENT' | 'UNAVAILABLE';
  documentId: string | null;
  parseRevision: number | null;
  documentFilename?: string | null;
  pageNumber?: number | null;
  pages?: number[];
  seriesKey?: string | null;
  seriesLabel?: string | null;
  sourceKind?: string | null;
  extractionSource?: string | null;
  pageImageUrl?: string | null;
  pageImageAvailable?: boolean;
}

// ClaimDto.documentSource 在合同中仍是空对象，保留页面使用的来源详情。
export type CompanyClaimGroup = Omit<components['schemas']['ClaimGroupDto'], 'claims'> & {
  claims: CompanyClaim[];
};
export type RetrySellerDocumentOptions = components['schemas']['RetrySellerDocumentDto'];
export type VisualReviewOptions = Pick<components['schemas']['ClaimTransitionDto'], 'visualReviewConfirmed'>;

/** 企业事实（引擎 Claim）：只有「已通过」的事实会进入买家画像设计。 */
export interface CompanyClaim {
  requiresTypeReview?: boolean;
  originalWebsiteType?: string;
  id: string;
  companyId: string;
  type: string;
  factKey?: string | null;
  statement: string | null;
  status: 'INGESTED' | 'EXTRACTED' | 'NEEDS_REVIEW' | 'APPROVED' | 'EXPIRED' | 'REVOKED' | string;
  confidence?: number | null;
  version: number;
  evidence?: Array<{ sourceUrl?: string | null; snippet?: string | null; confidence?: number | null }>;
  documentSource?: CompanyClaimDocumentSource | null;
  createdAt?: string;
}

export interface MembersResponse {
  canChangeRoles?: boolean;
  members: Array<{ id: string; email: string; role: 'admin' | 'member'; joinedAt: string }>;
  invitations: Array<{ id: string; email: string; role: string; expiresAt: string }>;
}

export interface SessionInfo {
  user: { id: string; email: string };
  workspace: { id: string; role: 'admin' | 'member' };
  workspaces: Array<{ id: string; name: string; role: string }>;
}

/** 引擎 Lead 列表行(§14.2:界面用「买家线索」,不暴露 Lead 术语) */
export interface LeadCompanySummary {
  id?: string;
  name?: string | null;
  domain?: string | null;
  country?: string | null;
  industry?: string | null;
  employeeCount?: number | null;
}

export type {
  ChannelSuppressionStatus,
  WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';

export interface WorkspaceSuppressionRecord {
  id: string;
  type: WorkspaceSuppressionChannelType;
  value: string;
  reason: string;
  protectionClass: 'PREFERENCE' | 'LEGAL';
  actorId: string | null;
  createdAt: string;
  updatedAt: string;
  suppressedAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  active: boolean;
  revocable: boolean;
  targetSignalId?: string | null;
  sourcePreferenceWithdrawn?: boolean;
}

export interface WorkspaceChannelCheckResult extends ChannelSuppressionStatus {
  type: WorkspaceSuppressionChannelType;
  valueHash: string;
  reasons: string[];
  exactWorkspaceReasons?: string[];
  hasUnprovenWorkspaceParent?: boolean;
  targetSignalId?: string | null;
}

type NumberChannel = { type: Exclude<WorkspaceSuppressionChannelType, 'email'>; value: string };
type PreferenceRegistration = { reason: 'recipient_request' } & (
  | NumberChannel
  | { type: 'email'; value: string; sourceEventId: string }
);
type PreferenceWithdrawal =
  | NumberChannel
  | { type: 'email'; value: string; targetSignalId: string; revokeCommandId: string };

type ReviewOperation = operations['DiscoveryController_reviewImageContact_v1'];
export type ContactReviewInput = ReviewOperation['requestBody']['content']['application/json'];
type ReviewFields = Pick<NonNullable<EngineLeadPackage['company_channels']>[number],
  'imageReviewId' | 'review' | 'review_reason' | 'source' | 'outreach_mode'>;
export interface CompanyChannelItem extends ReviewFields {
  phone_ext?: string | null;
  channel: 'email' | 'phone' | 'form_url' | string;
  value: string;
  email_type?: string | null;
  status: string;
  source_type?: string;
  source_url?: string | null;
  suppression?: import('@gain-saas/shared').ChannelSuppressionStatus | null;
}

export interface SocialProfileItem {
  platform: 'linkedin' | 'facebook' | 'instagram' | 'x' | 'youtube' | 'whatsapp' | 'other' | string;
  url: string;
  source?: string;
  suppression?: import('@gain-saas/shared').ChannelSuppressionStatus | null;
}

export interface LeadChannelSummary {
  emails: string[];
  phones: string[];
  forms: string[];
  socials: Array<{ platform: string; url: string }>;
  decisionMakerCount: number;
  verifiedEmailCount: number;
  published_number_summary?: PublishedNumberSummary;
}

export type PublishedNumberSummary = NonNullable<EngineLeadPackage['published_number_summary']>;

type LeadListItem = operations['LeadController_list_v1']['responses'][200]['content']['application/json']['data'][number];
export interface LeadScoreDetail {
  reasonCodes?: string[];
  missingFields?: string[];
  [key: string]: unknown;
}

export interface Lead extends Pick<LeadListItem, 'hasCompanyWrittenChannel' | 'hasNamedContactEmail'> {
  id: string;
  icpId?: string;
  canonicalCompanyId?: string;
  status?: string;
  queue?: string;
  fitVerdict?: string | null;
  fitReasons?: unknown;
  buyerRevision?: string;
  fitReasonCodes?: string[];
  totalScore?: number | null;
  scores?: Record<string, unknown> | null;
  scoreDetail?: LeadScoreDetail | null;
  scored?: boolean;
  queueBasis?: string;
  createdAt?: string;
  updatedAt?: string;
  scoredAt?: string | null;
  company?: LeadCompanySummary | null;
  channelSummary?: LeadChannelSummary | null;
}

export interface LeadOutreachDraft {
  id?: string;
  leadId?: string;
  version?: number;
  language?: string;
  subject?: string;
  body?: string;
  bodyZh?: string;
  body_zh?: string;
  translation?: string;
  text?: string;
  usedFacts?: string[];
  model?: string;
  createdAt?: string;
  translationStatus?: 'pending_review' | 'ready' | string;
  stale?: boolean;
  staleReasons?: string[];
  superseded?: boolean;
  preview?: boolean;
  delivered?: boolean;
  sent?: boolean;
  [key: string]: unknown;
}

/** 联系方式状态（引擎 contact_point.status；BLOCKED 是验证时合规门拦截的结果，也会回写状态）。 */
export type ContactPointStatus = 'UNVERIFIED' | 'VALID' | 'RISKY' | 'INVALID' | 'BLOCKED' | string;

export function pendingImagePoint(point: CanonicalContactPoint): boolean {
  return point.pageLocation === 'image_ocr' && point.status !== 'INVALID' && point.verificationState !== 'INVALID' &&
    (point.verificationState && point.verificationState !== 'UNKNOWN' ? point.verificationState : point.status) !== 'VALID';
}

export interface CanonicalContactPoint {
  verificationState?: string | null;
  rawLabel?: string | null;
  pageLocation?: string | null;
  alsoCompanyHotline?: boolean;
  id: string;
  type: 'email' | 'phone' | 'whatsapp' | 'linkedin' | 'external_id' | string;
  value: string;
  status: ContactPointStatus;
  verifiedAt?: string | null;
  suppression?: import('@gain-saas/shared').ChannelSuppressionStatus | null;
}

/** 决策人（具名联系人）：引擎 canonical_contact，姓名/职位/部门 + 联系方式。 */
export interface CanonicalContact {
  id: string;
  companyId?: string;
  fullName: string;
  /** 为 true 时表示 fullName 仅由邮箱推测生成、尚待核实，页面展示需标注「推测姓名·待核」，外联称呼不得当真名。 */
  nameDerivedPendingReview?: boolean;
  title?: string | null;
  seniority?: string | null;
  department?: string | null;
  createdAt?: string;
  suppression?: import('@gain-saas/shared').ChannelSuppressionStatus | null;
  contactPoints?: CanonicalContactPoint[];
}

/** 字段级证据：来源页/时间/许可都在这（联系人证据按 entityId = 联系人 id 关联）。 */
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
  publishedNumbers?: CompanyPublishedNumber[];
  unifiedContactMethods?: EngineCompanyDetail['unifiedContactMethods'];
}

type EngineCompanyDetail = operations['DiscoveryController_getCompany_v1']['responses'][200]['content']['application/json']['data'];
export type CompanyPublishedNumber = NonNullable<EngineCompanyDetail['publishedNumbers']>[number];
type AssignNumberOperation = operations['DiscoveryController_assignPublishedNumberContact_v1'];
export type PublishedNumberAssignment = AssignNumberOperation['requestBody']['content']['application/json'];
type PublishedNumberAssignmentResult = AssignNumberOperation['responses'][200]['content']['application/json']['data'];

/** GDPR Art.6 的合法性基础；发现决策人必须显式给出，猜测/验证人名邮箱同理。 */
export type LawfulBasisKind = 'legitimate_interest' | 'consent' | 'contract' | 'legal_obligation';

export interface ContactComplianceInput {
  /** D6 起由 BFF 按租户「数据处理声明」自动注入；仅在需要覆盖声明时才显式携带。 */
  lawfulBasis?: LawfulBasisKind;
  lawfulBasisRef?: string;
  lawfulBasisNote?: string;
}

export interface DiscoverContactsInput extends ContactComplianceInput {
  leadId?: string;
  /** 每次点击生成的幂等键；引擎支持后用于区分重复发现的每次请求。 */
  attemptId?: string;
}

export interface DiscoverContactsResult {
  writeDelta?: { created: number; merged: number; modified: number; newChannels: number; existingOnly: number; visible: number };
  contacts: CanonicalContact[];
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

export type ContactEnrichmentStatus =
  | 'PREPARED'
  | 'RUNNING'
  | 'RESULT_UNKNOWN'
  | 'APPLY_PENDING'
  | 'COMPLETED'
  | 'FAILED'
  | 'REDACTED'
  | string;

export interface ContactEnrichmentSpend {
  quotedUpperBoundMicrousd: string;
  knownChargedMicrousd: string | null;
  unknownUpperBoundMicrousd: string | null;
  costBasis: string;
}

export interface ContactEnrichmentSkippedBucket {
  reasonCode: string;
  count: number;
}

export interface ContactEnrichmentPerContact {
  contactId: string;
  reasonCode: string;
  beforeStates?: string[];
  afterStates?: string[];
  pointRefs?: string[];
  eventRefs?: string[];
  attemptRefs?: string[];
  newCandidate?: boolean;
  newValidPersonal?: boolean | null;
}

export interface ContactEnrichmentResultView {
  version: number;
  protocolVersion: number;
  operationRef: string;
  companyId: string;
  entrypoint: 'http' | 'discovery_run' | string;
  businessRunId: string | null;
  createdAt: string;
  status: ContactEnrichmentStatus;
  resultRevision: number;
  qualityCoverage: string;
  summary: {
    consideredUniqueContacts: number;
    eligibleUniqueContacts: number;
    stockValidPersonalContacts: number | null;
    physicallyAttemptedUniqueContacts: number | null;
    newCandidatePoints: number;
    newValidPersonalContacts: number | null;
    unresolvedUniqueContacts: number | null;
    skippedByReason: ContactEnrichmentSkippedBucket[];
  };
  perContact: ContactEnrichmentPerContact[];
  spend: ContactEnrichmentSpend;
  unavailableMetrics: string[];
}

export interface ContactEnrichmentQualityFactView {
  version: number;
  protocolVersion: number;
  operationRef: string;
  companyId: string;
  entrypoint: 'http' | 'discovery_run' | string;
  businessRunId: string | null;
  createdAt: string;
  status: ContactEnrichmentStatus;
  resultRevision: number;
  qualityCoverage: string;
  basis?: string | Record<string, unknown> | null;
  summary: {
    consideredUniqueContacts: number;
    coveredUniqueContacts: number;
    eligibleUniqueContacts: number | null;
    stockValidPersonalContacts: number | null;
    organizationChannelContacts: number | null;
    unknownEmailTypeContacts: number | null;
    physicallyAttemptedUniqueContacts: number | null;
    newCandidatePoints: number;
    newValidPersonalContacts: number | null;
    unresolvedUniqueContacts: number | null;
    skippedByReason: ContactEnrichmentSkippedBucket[] | null;
  };
  perContact: Array<Record<string, unknown>>;
  spend: ContactEnrichmentSpend;
  unavailableMetrics: string[];
}

export interface ManualCampaignRevisionInput {
  schemaVersion: 'campaign-plan/v0';
  goal: {
    objective: string;
    successMetric?: string;
  };
  audience: {
    icpIds: string[];
    sizeCap: number;
  };
  motions: Array<{
    type: 'discovery';
    icpIds: string[];
  }>;
  approvalPolicy: {
    required: true;
  };
  decisionPolicy: {
    maxReplans: 0 | 1 | 2;
  };
}

export interface GuessEmailsResult {
  emaillessContacts: number;
  attempted: number;
  persisted: number;
  verified: number;
  unverified: number;
  blocked: number;
  perContact: Array<{ fullName: string; status: string; email: string | null; pointStatus: string | null }>;
}

export interface VerifyContactPointResult extends CanonicalContactPoint {
  verification?: {
    status: string;
    detail?: string | null;
    kind?: string | null;
    providerKey?: string;
    lawfulBasis?: unknown;
  };
}

export interface LeadOutcomeInput {
  relevance?: number;
  willingToContact?: boolean;
  reasonCode?: string;
  note?: string;
  contacted?: boolean;
  source?: 'customer' | 'operator';
}

type EngineLeadPackage =
  operations['LeadController_leadPackage_v1']['responses'][200]['content']['application/json']['data'];

export type LeadCompanyOverview = NonNullable<EngineLeadPackage['company_overview']>;

export function canRequestBuyerContacts(pkg: LeadPackage): boolean {
  const fit = pkg.fit;
  if (fit?.verdict !== 'match' || pkg.status === 'REJECTED' || pkg.status === 'SUPPRESSED') return false;
  if (!Object.hasOwn(fit, 'buyerVerification') && !Object.hasOwn(fit, 'buyerContactEligible') &&
      !Object.hasOwn(fit, 'buyerRunId')) return true;
  const proof = fit.buyerVerification;
  return fit.buyerContactEligible === true && !!proof && typeof proof === 'object' &&
    'status' in proof && proof.status === 'verified';
}

export interface LeadPackage {
  registryReference?: {
    status: 'name_candidate' | 'identifier_match' | 'ambiguous' | 'conflict';
    truncated: boolean;
    items: Array<{
      scheme: string; number: string; country: string; name: string; city: string | null;
      source: string; snapshot: string; attribution: string; byNumber: boolean;
    }>;
  };
  qualifiedDelivery?: import('@gain-saas/shared').QualifiedDelivery;
  qualifiedProjection?: import('@gain-saas/shared').QualifiedProjectionState;
  company_overview?: LeadCompanyOverview | null;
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
  published_number_summary?: PublishedNumberSummary;
  social_profiles?: SocialProfileItem[];
  suggested_contact_path?: { kind: string; url: string; legal_note: string } | null;
  /** 意向信号（引擎 intent events，最多 3 条）：type 原样、at 为 ISO、url 仅 https。 */
  signals?: Array<{ type: string; at: string; url: string | null }>;
  /** Phase 3B：基于真实公开信号生成的零捏造中英文破冰首句（最多 3 条）。 */
  icebreakerSuggestions?: import('@gain-saas/shared').SignalIcebreakerSuggestion[];
  /** 八维评分（引擎 snake_case，0–1）。 */
  scores?: {
    fit?: number | null;
    role?: number | null;
    intent?: number | null;
    demand_proof?: number | null;
    reachability?: number | null;
    data_quality?: number | null;
    engagement?: number | null;
    total?: number | null;
  };
  /** 匹配判断：verdict 枚举 + 人话理由。 */
  fit?: { verdict?: string | null; buyerVerification?: EngineLeadPackage['fit']['buyerVerification'] | null; buyerRevision?: string; buyerSource?: EngineLeadPackage['fit']['buyerSource']; buyerContactEligible?: boolean; reason_codes?: string[]; reasons?: string[] };
  /** 证据链（引擎形状 {field, source_url, fetched_at}）。 */
  evidence?: Array<{ field: string; source_url: string; fetched_at: string }>;
  sanctions?: { status: string; screened_at: string | null };
  valid_until?: string | null;
  /** S-154：服务端返回的成员权限元信息（公司公开渠道对全空间成员开放，不因未分配收窄）。 */
  memberContactAccess?: {
    mayReviewImageContacts?: boolean;
    assigned: boolean;
    hasAssignedOwner?: boolean;
    canAccessLead?: boolean;
    channelsRestrictedByAssignment: boolean;
  };
}

export interface OnboardingSuggestionPayload {
  name?: string;
  website?: string;
  industry?: string;
  industryCode?: string;
  targetMarkets?: string[];
  products?: string[];
  productDescription?: string;
  businessEmail?: string;
}

export interface OnboardingSuggestionInput extends OnboardingSuggestionPayload {
  companyId?: string | null;
  expectedVersion?: number;
  kind?: 'onboarding' | 'profile_update';
  note?: string;
}

export interface OnboardingSuggestionView {
  id: string;
  companyId: string | null;
  baseVersion?: number | null;
  kind: 'onboarding' | 'profile_update' | string;
  payload: OnboardingSuggestionPayload;
  note: string | null;
  status: 'PENDING' | 'APPLYING' | 'APPROVED' | 'REJECTED' | string;
  submitterUserId: string;
  decidedByUserId: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemberPublicRoleView {
  id: string;
  title: string | null;
  department: string | null;
  seniority: string | null;
  hasVerifiedContactPoint: boolean;
}

export interface MemberPublicSourceView {
  field: string;
  sourceUrl: string;
  fetchedAt: string | null;
}

export interface ContactLookupRequestView {
  id: string;
  leadId: string;
  canonicalCompanyId: string;
  companyName: string | null;
  requesterUserId: string;
  actionKind: 'discover' | 'enrich' | 'verify' | string;
  note: string | null;
  status:
    | 'REUSED_EXISTING'
    | 'PENDING_APPROVAL'
    | 'EXECUTING'
    | 'APPROVED'
    | 'EXECUTED'
    | 'EXECUTION_UNCERTAIN'
    | 'VERIFIED_CLOSED'
    | 'REJECTED'
    | string;
  reusedCount: number;
  reusedSummary: { publicRoleCount?: number; companyChannelCount?: number } | null;
  requiresPaidExecution: boolean;
  decidedByUserId: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemberLeadContactsView {
  leadId: string;
  canonicalCompanyId: string | null;
  assigned: boolean;
  hasAssignedOwner?: boolean;
  canAccessLead?: boolean;
  restricted: boolean;
  personalContactsAllowed: boolean;
  roles: MemberPublicRoleView[];
  sources: MemberPublicSourceView[];
  companyChannels: Array<ReviewFields & {
    channel: string;
    value: string;
    status: string;
    sourceUrl: string | null;
    phoneExt: string | null;
  }>;
  socialProfiles: Array<{
    platform: string;
    url: string;
    source: string | null;
  }>;
  publishedNumberSummary: PublishedNumberSummary | null;
  lookupRequests: ContactLookupRequestView[];
}

export interface MemberWeeklySummaryItem {
  leadId: string;
  icpId: string;
  companyName: string;
  domain: string | null;
  country: string | null;
  engagementState: string;
  deliveredAt: string;
  publicRoleCount: number;
  hasCompanyChannel: boolean;
  contacted: boolean;
}

export interface MemberWeeklySummaryView {
  week: string;
  rangeStart: string;
  rangeEnd: string;
  scope: 'assigned_member' | 'workspace';
  desensitized: boolean;
  exportAllowed: boolean;
  summary: {
    assignedEngagementsTotal: number;
    activeEngagementsCount: number;
    assignedLeadsTotal: number;
    weekDeliveredCount: number;
    weekContactedCount: number;
    weekPurchaseProjectsCount: number;
  };
  items: MemberWeeklySummaryItem[];
}

export interface LeadQueueCounts {
  recommended: number;
  needs_review: number;
  rejected: number;
  suppressed: number;
  sanctions_hold: number;
  scored: boolean;
  queueBasis: {
    fit_gate_preset: number;
    score: number;
    human_accept: number;
    human_reject: number;
  };
}

export interface LeadDecisionInput {
  buyerRevision?: string;
  reasonCode?: string;
  reason?: string;
}

export interface IcpPersona {
  title: string;
  goals: string[];
  painPoints: string[];
}

export interface IcpBuyingRole {
  role: string;
  title?: string | null;
  concerns: string[];
}

export interface IcpRule {
  id: string;
  kind: string;
  field: string;
  operator: string;
  value: unknown;
  weight: number;
  rationale?: string | null;
}

export interface CampaignPlanV0View {
  schemaVersion: string;
  goal: { objective: string; successMetric?: string };
  audience: { icpIds: string[]; sizeCap: number };
  motions: Array<{ type: string; icpIds: string[] }>;
  approvalPolicy: { required: boolean };
  decisionPolicy: { maxReplans: number };
}

export interface CampaignSummary {
  id: string;
  name: string;
  objective: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  latestRevision: {
    id: string;
    revisionNo: number;
    state: string;
    planHash: string;
  } | null;
}

export interface CampaignApprovalView {
  id: string;
  state: string;
  requestedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  expiresAt: string;
}

export interface CampaignRevisionView {
  id: string;
  revisionNo: number;
  state: string;
  planHash: string;
  plan: CampaignPlanV0View;
  createdAt: string;
  audience: { icpIds: string[]; sizeCap: number } | null;
  approvals: CampaignApprovalView[];
}

export interface CampaignAuthorizationView {
  id: string;
  revisionId: string;
  planHash: string;
  scope: unknown;
  state: string;
  uses: number;
  maxUses: number;
  issuedAt: string;
  expiresAt: string;
}

export interface CampaignTraceEntry {
  traceId: string;
  stepType: string;
  actor: string;
  actorType: string;
  decisionType: string;
  chosenOption: string | null;
  reasonCode: string | null;
  createdAt: string;
}

export interface CampaignDetail {
  id: string;
  name: string;
  objective: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  revisions: CampaignRevisionView[];
  authorizations: CampaignAuthorizationView[];
  recentTrace: CampaignTraceEntry[];
}

export interface CampaignPlanJobView {
  id: string;
  campaignId: string;
  state: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'NEEDS_HUMAN';
  objective: string;
  error: string | null;
  issues: Array<{ path: string; message: string }> | null;
  planHash: string | null;
  revisionId: string | null;
  createdAt: string;
  updatedAt: string;
  recovery?: {
    disposedAt: string;
    queuedForOps: boolean;
    lateSuccessAt: string | null;
    lateFailureAt: string | null;
  } | null;
}

export interface Icp {
  id: string;
  companyId: string;
  name: string;
  status: string;
  companyAttributes: Record<string, unknown>;
  painPoints: string[];
  triggerSignals: string[];
  exclusions: string[];
  valueProps: string[];
  targetMarkets: string[];
  version: number;
  personas: IcpPersona[];
  buyingCommittee: IcpBuyingRole[];
  rules: IcpRule[];
  ruleLint: string[];
  createdAt: string;
}

export interface IcpUpdateInput {
  name?: string;
  companyAttributes?: Record<string, unknown>;
  painPoints?: string[];
  triggerSignals?: string[];
  exclusions?: string[];
  valueProps?: string[];
  targetMarkets?: string[];
  expectedVersion: number;
}

export interface IcpRuleInput {
  kind: string;
  field: string;
  operator: string;
  value: unknown;
  weight?: number;
  rationale?: string;
}

export interface BacktestSample {
  name: string;
  domain?: string;
  attributes: Record<string, unknown>;
  expected: 'match' | 'exclude';
}

export interface Backtest {
  id: string;
  icpId: string;
  results: Array<Record<string, unknown>>;
  metrics: Record<string, unknown>;
  createdAt: string;
}

/** Run 2.0（M0②）：任务对象（AcquisitionTask / TaskRun）。 */
export interface DispatchProblem {
  dispatchError?: string | null;
  details?: {
    category: string;
    currentVersion?: number;
    missingMarkets?: string[];
    missingSources?: string[];
  };
}

export interface DispatchResult extends DispatchProblem {
  taskRunId: string;
  runId: string | null;
  status: string;
  dispatchState?: string | null;
  attempt?: number;
  rerunOf?: string | null;
  replayed?: boolean;
}

export interface DispatchHandle extends DispatchResult {
  taskId: string;
  dispatchVersion: number;
  canResume: boolean;
}
export interface DiscoveryEstimate {
  sourceTarget: DiscoveryDeliveryTarget;
  target: DiscoveryDeliveryTarget;
  kind: 'estimate';
  currency: 'USD';
  estimatedCostCents: number | null;
  estimatedDurationSeconds: { lower: number; upper: number } | null;
  actualCostCents: number | null;
  actualDurationSeconds: number | null;
  source: 'engine_quote' | 'historical_run' | 'unavailable';
  assumptions: string[];
  sourceRunId: string;
  resultVersion: string;
}
export interface TaskRunView extends DispatchProblem {
  ownRun?: boolean;
  deliveryTarget?: DiscoveryDeliveryTarget;
  intentId?: string | null;
  dispatchState?: string | null;
  historicalUnverified?: boolean;
  id: string;
  runId: string | null;
  /** P1 attempt 维度：本次尝试对应的计划、任务内第 N 次尝试、重试来源（同任务同 plan 的上一 TaskRun）。 */
  planId?: string | null;
  attempt?: number;
  rerunOf?: string | null;
  trigger: 'manual' | 'schedule' | string;
  status: 'RUNNING' | 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED' | string;
  startedAt: string;
  finishedAt: string | null;
}

export interface SentActivity {
  id: string;
  kind: string;
  at: string;
  account: string;
  customer: string | null;
  subject: string | null;
  sourceAt: string | null;
  inboundAt: string | null;
}

export interface OutreachReplyView {
  externallyAnswered?: boolean;
  externalHistory?: { id: string; kind: string; sentAt: string }[];
  qualifiedLeadId?: string | null;
  id: string;
  contactRef: string;
  recipientEmail: string | null;
  kind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT' | string;
  classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN' | string;
  subject: string | null;
  snippet: string | null;
  referredEmails?: string[];
  receivedAt: string;
}

export interface OutreachReplyBodyView {
  format: 'text' | 'html' | 'excerpt' | 'unavailable';
  body: string | null;
  truncated?: boolean;
  truncationReasons?: EmailTruncationReason[];
  canLoadFull?: boolean;
  fullReview?: boolean;
}

export interface OutreachReplyCopilotView {
  replyId: string;
  intent: string;
  classification: string;
  language: string;
  recommendedAction: string;
  sendBlocked: boolean;
  summary: string;
  checklist: string[];
  suggestedSubject: string | null;
  suggestedBody: string | null;
  referredEmails: string[];
}

export interface OutreachReplySyncResult {
  enabled: boolean;
  mailboxesChecked: number;
  skippedCooldown: number;
  skippedInFlight: number;
  skippedBackoff: number;
  processed: number;
  duplicates: number;
  unmatched: number;
  errors: number;
  lastPolledAt: string | null;
}

export interface PendingTaskIntent extends DispatchResult {
  planId: string;
  intentId: string;
}

export interface AcquisitionTaskView {
  pendingIntent?: PendingTaskIntent | null;
  id: string;
  icpId: string | null;
  name: string;
  status: 'active' | 'paused' | 'archived' | string;
  createdBy: string;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  runCount?: number;
  runs: TaskRunView[];
}

export interface UpdateAcquisitionTaskInput {
  name?: string;
  status?: 'active' | 'paused' | 'archived';
}

export interface DiscoveryRunResultView {
  runId: string;
  icpId: string;
  status: string;
  completedAt?: string | null;
  candidates: {
    total: number;
    truncated: boolean;
    items: Array<Record<string, unknown>>;
  };
  scoring: {
    thisRun: {
      available: boolean;
      label: 'this_run' | 'not_scored_in_run' | string;
      batches: number;
      scoredCompanies?: number;
      truncated?: boolean;
      scoredAt?: string | null;
      items: Array<Record<string, unknown>>;
    };
    latest: {
      label: 'latest_not_necessarily_this_run' | string;
      items: Array<Record<string, unknown>>;
    };
  };
}

export type ConfirmationPreview = components['schemas']['ConfirmationPreviewDto'];
export type ConfirmationReceipt = components['schemas']['ConfirmationReceiptDto'];
export type ConfirmationSummary = components['schemas']['ConfirmationSummaryDto'];
export type ConfirmScopeInput = components['schemas']['ConfirmScopeDto'];
export type ConfirmationProjection = Omit<ConfirmationPreview, 'summary' | 'seenScopeDigest'> &
  Partial<Pick<ConfirmationPreview, 'summary' | 'seenScopeDigest'>>;

export interface QueryPlan {
  id: string;
  icpId: string;
  status: string;
  queries: Array<Record<string, unknown>>;
  estimatedVolume?: number | null;
  /** 引擎对该计划的技术报价上限（美分）；读接口透出，页面做费用预期展示。 */
  estimatedCostCents?: number | null;
  version: number;
  createdAt: string;
}

type DiscoveryRunStats =
  operations['DiscoveryController_getRun_v1']['responses'][200]['content']['application/json']['data']['stats'];

export type DiscoveryQueryLoss = NonNullable<DiscoveryRunStats['queryLoss']>;

export interface DiscoveryRun {
  id: string;
  planId: string;
  icpId: string;
  status: string;
  stats: DiscoveryRunStats;
  /** Run 2.0（M0）：任务归因 {taskId, taskRunId}；旧 run 为 null。 */
  taskRef?: { taskId: string; taskRunId: string } | null;
  phases?: Record<string, unknown> | null;
  mode?: string;
  createdAt: string;
  completedAt?: string | null;
}

/** M2 反馈闭环：ICP 建议卡与聚合。 */
export interface IcpSuggestion {
  type: string;
  dimension: 'source' | 'channel' | 'industry' | 'country' | string;
  key: string;
  sampleSize: number;
  acceptanceRate: number;
  message: string;
}

export interface IcpFeedbackReport {
  rows: Array<{
    dimension: string;
    dimensionKey: string;
    accepted: number;
    rejected: number;
    reasonCounts: Record<string, number>;
  }>;
  families: Array<{ queryFamily: string; samples: number; accepted: number; qualityEma: number }>;
  suggestions: IcpSuggestion[];
  outreachReferences?: import('@gain-saas/shared').IcpOutreachHumanReferenceSummary;
}

/** M0⑤：run 进度事件（按 seq 增量拉取）。 */
export interface DiscoveryRunEvent {
  seq: number;
  at: string;
  level: string;
  type: string;
  payload: Record<string, unknown> | null;
}

export interface DiscoveryRunEventsPage {
  status: string;
  events: DiscoveryRunEvent[];
  nextAfter: number;
}

/** M0⑤：公司级 job 队列（快扫名单 + 深挖逐家状态）。 */
export interface DiscoveryRunJob {
  id: string;
  companyId: string;
  name: string | null;
  domain: string | null;
  country: string | null;
  stage: string;
  verdictQuick: string | null;
  verdictDeep: string | null;
  lastErrorCode: string | null;
  costCents: number;
  startedAt: string | null;
  finishedAt: string | null;
}

/** M2 步 9b-4：run 决策轨迹（过程时间线）——引擎 `agent_decision_trace` 的只读投影。 */
export interface DiscoveryRunTrace {
  id: string;
  stepType: string;
  agentKey: string;
  actorType: string;
  attempt: number;
  decisionType: string;
  chosenOption: Record<string, unknown> | null;
  score: number | null;
  reasonCode: string | null;
  evidence: Array<Record<string, unknown>>;
  rejectedCandidates: Array<Record<string, unknown>>;
  costEstimatedMicros: string | null;
  costActualMicros: string | null;
  createdAt: string;
}

/** SaaS 侧的 run → plan/ICP 引用，用于关闭页面后找回挖掘任务。 */
export interface DiscoveryRunLink {
  runId: string;
  planId: string;
  icpId: string;
  startedAt: string;
}

export interface AppNotification {
  id: string;
  type: string;
  refId?: string | null;
  title?: string | null;
  /** 英文标题（en 界面优先；历史通知为空时回落中文 title）。 */
  titleEn?: string | null;
  readAt?: string | null;
  createdAt: string;
  link?: string;
}

// Historical admission notices may still carry links and instructions from older servers.
export function isRetiredJoinNotice(row: AppNotification): boolean {
  return row.type === 'WorkspaceJoinRequestSubmitted' || row.type === 'WorkspaceJoinQueueFull';
}

export interface NotificationPage {
  unreadCount: number;
  items: AppNotification[];
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: string;
  current: boolean;
}

/** 工作空间上下文（SD11）：界面按 allowedActions 渲染，服务端仍是强校验方。 */
export interface WorkspaceContextView {
  user: { id: string; email: string };
  workspace: { id: string; name: string; role: 'admin' | 'member' };
  onboarding: { complete: boolean; companyId: string | null };
  allowedActions: string[];
  confirmationPreviewSupported?: boolean;
}

/** 注册引导建档入参（与引擎 CreateCompanyDto 同构；name/website 至少一个）。 */
export interface OnboardingCompanyInput {
  name?: string;
  website?: string;
  industry?: string;
  /** 受控行业码（理解预览确认时提交；引擎以词表校验并回填 industry 标签）。 */
  industryCode?: string;
  targetMarkets?: string[];
  products?: string[];
  /** Phase 2 多模态冷启动：简短主营产品描述（1–2000 字）。 */
  productDescription?: string;
  businessEmail?: string;
}

/** 理解预览：受控行业词表节点。 */
export interface OnboardingIndustryOption {
  code: string;
  label: string;
  labelEn: string;
  labels?: Record<string, string>;
  parentCode?: string | null;
  nace?: string[];
}

export interface OnboardingIndustrySuggestion {
  raw: string | null;
  code: string | null;
  label: string | null;
  labelEn: string | null;
  matched: boolean;
}

export interface OnboardingPreviewDocumentSummary {
  total: number;
  ready: number;
  processing: number;
  failed: number;
  items: Array<{
    id: string;
    filename: string;
    status: string;
    mime?: string;
    chunkCount?: number;
    parsedMeta?: SellerDocumentParsedMeta | null;
    createdAt?: string;
  }>;
  extractedClaims?: Array<{
    claimId: string;
    type: string;
    statement: string;
    status: string;
    documentId?: string;
    filename?: string;
  }>;
}

/** 理解预览（BFF 透传引擎 GET /companies/:id/understanding-preview）。 */
export interface OnboardingPreview {
  deepAnalysis?: operations['CompanyController_preview_v1']['responses'][200]['content']['application/json']['data']['deepAnalysis'];
  companyId: string;
  name: string;
  website: string | null;
  websiteChannel?: 'alibaba_1688' | 'alibaba_intl' | 'official_website' | null;
  summary?: string | null;
  status: string;
  state: 'not_started' | 'queued' | 'running' | 'ready' | 'failed';
  failure: { stage: string; code: string } | null;
  /** state=ready 且只分析了部分官网页面时为 true（引擎 2ed00d16 起）。 */
  partial?: boolean;
  pagesAnalyzed: number;
  industry: {
    raw: string | null;
    suggested: OnboardingIndustrySuggestion;
    options: OnboardingIndustryOption[];
  };
  products: Array<{
    name: string;
    source?: string | null;
    sourceUrl?: string | null;
    evidence?: string | null;
  }>;
  markets: Array<{
    code: string;
    name: string;
    labelEn?: string;
    labels?: Record<string, string>;
    evidence: string;
    sourceUrl?: string | null;
  }>;
  documents?: OnboardingPreviewDocumentSummary | null;
  updatedAt?: string;
}

/** 预览查询结果：未开始（无草稿档案）或已开始。 */
export type OnboardingPreviewState =
  | { started: false }
  | { started: true; preview: OnboardingPreview };

/** 企业档案建档入参（官网可选；无官网时必须给名称）。 */
export interface UpdateCompanyInput {
  name?: string;
  website?: string;
  industry?: string;
  industryCode?: string;
  targetMarkets?: string[];
  businessEmail?: string;
}

export interface CompanyProfileSuggestion {
  id: string;
  baseVersion: number;
  patch: UpdateCompanyInput & { productDescription?: string };
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  createdAt: string;
}

export interface SellerDocument extends SellerDocumentPageProgress,
  Pick<components['schemas']['SellerDocumentDto'], 'retiredDraftCount' | 'retiredDraftNotice'> {
  id: string;
  companyId?: string;
  filename: string;
  mime?: string;
  sizeBytes?: string | number;
  kind?: string;
  status: string;
  chunkCount?: number;
  processingErrorCode?: string | null;
  parsedMeta?: Record<string, unknown> | null;
  createdAt?: string;
}

export interface DocumentChunkView {
  documentId: string;
  documentContentHash: string;
  parseRevision: number;
  chunkSeq: number;
  chunkTextHash: string;
  text: string;
  context: Record<string, unknown> | null;
}

export interface DocumentClaimSourceRef {
  documentId: string;
  documentContentHash: string;
  parseRevision: number;
  chunkSeq: number;
  chunkTextHash: string;
  quoteStartByte: number;
  quoteEndByte: number;
}

export interface PreviewDocumentClaimInput {
  reference: DocumentClaimSourceRef;
  type: string;
  statement: string;
}

export interface DocumentClaimPreview {
  documentId: string;
  documentContentHash: string;
  parseRevision: number;
  chunkSeq: number;
  quote: string;
  quoteStartByte: number;
  quoteEndByte: number;
  quoteDigest: string;
  statementDigest: string;
  bindingHash: string;
  requestDigest: string;
  context: Record<string, unknown> | null;
}

export interface CreateDocumentClaimDraftInput extends PreviewDocumentClaimInput {
  requestDigest: string;
}

export interface DocumentClaimDraft {
  claimId: string;
  evidenceId: string;
  referenceId: string;
  bindingHash: string;
  status: 'NEEDS_REVIEW' | 'APPROVED' | 'REJECTED' | 'REVOKED' | string;
  claimVersion: number;
  replayed: boolean;
  available: boolean;
}

export interface CanonicalCompanyListItem {
  id: string;
  name?: string | null;
  domain?: string | null;
  country?: string | null;
  status?: string;
}

export interface WebsiteCandidate {
  url: string;
  title: string;
  score: number;
}

export type CreateCompanyInput = OnboardingCompanyInput;

/** D6 历史：租户合法依据声明（2026-11-04 起只读留存，不再写入）。 */
export interface ComplianceDeclarationView {
  id: string;
  workspaceId: string;
  version: number;
  basis: 'legitimate_interest' | 'consent' | 'contract' | 'legal_obligation';
  ref?: string | null;
  note?: string | null;
  declaredBy: string;
  declaredAt: string;
}

/** 2026-11-04 取消租户声明：平台统一合法依据 + 只读历史（对应 BFF /settings/compliance）。 */
export interface ComplianceInfoView {
  platform: {
    basis: 'legitimate_interest' | 'consent' | 'contract' | 'legal_obligation';
    ref: string;
    note: string;
  };
  declarations: ComplianceDeclarationView[];
}

export interface AuditEntry {
  id: string;
  realm: string;
  actorId: string;
  action: string;
  target?: string | null;
  detail?: Record<string, unknown> | null;
  at: string;
}

export const gainosApi = {
  session: () => requestClient.get<SessionInfo>('/auth/session'),
  audit: (
    params: { action?: string; cursor?: string; from?: string; limit?: number; to?: string } = {},
  ) =>
    requestClient.get<{ entries: AuditEntry[]; nextCursor?: null | string; total?: number }>(
      '/audit',
      { params },
    ),
  /** 2026-11-04 取消租户声明：平台统一合法依据 + 本工作空间只读历史。requestClient 已解包 {data}。 */
  complianceInfo: () => requestClient.get<ComplianceInfoView>('/settings/compliance'),
  members: () => requestClient.get<MembersResponse>('/members'),
  changeRole: (membershipId: string, role: 'admin' | 'member') =>
    requestClient.request<{ id: string; role: string }>(`/members/${membershipId}`, {
      data: { role },
      method: 'PATCH',
    }),
  companies: (options?: { silentErrorToast?: boolean; onServerDate?: (date: string) => void }) => {
    const { onServerDate, ...config } = options ?? {};
    // 在统一解包前读取同一响应的 HTTP Date，保留默认 JSON 解析和鉴权处理。
    const defaults = requestClient.instance.defaults.transformResponse ?? [];
    return requestClient.get<CompanyProfile[] | { data?: CompanyProfile[] }>('/companies', {
      ...config,
      transformResponse: onServerDate ? [
        ...[defaults].flat(),
        (body: unknown, headers: Record<string, unknown>) => {
          onServerDate(typeof headers.date === 'string' ? headers.date : '');
          return body;
        },
      ] : defaults,
    });
  },
  createCompany: (input: CreateCompanyInput) =>
    requestClient.post<CompanyProfile>('/companies', input),
  retryCompanyUnderstanding: (companyId: string, attemptId: string, options?: { stage?: 'full' | 'deep'; website?: string }) =>
    requestClient.post<CompanyProfile>(
      `/companies/${companyId}/understanding/retry`, { attemptId, ...options },
      options ? ({ silentErrorToast: true } as Record<string, unknown>) : undefined,
    ),
  recomputeCompanyUnderstanding: (
    companyId: string,
    input: RecomputeCompanyUnderstandingInput = {},
  ) =>
    requestClient.post<RecomputeCompanyUnderstandingResult>(
      `/companies/${encodeURIComponent(companyId)}/understanding/recompute`,
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  getCompanySignals: (
    companyId: string,
    params: { cursor?: string; limit?: number } = {},
  ) => pagedGet<CompanySignalItem>(`/companies/${encodeURIComponent(companyId)}/signals`, params),
  getCompanyLegalLinks: (companyId: string) =>
    requestClient.get<CompanyLegalLink[]>(
      `/companies/${encodeURIComponent(companyId)}/legal-links`,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  updateCompany: (companyId: string, input: UpdateCompanyInput) =>
    requestClient.patch<CompanyProfile>(`/companies/${companyId}`, input),
  submitCompanyProfileSuggestion: (companyId: string, input: UpdateCompanyInput & { expectedVersion: number }) =>
    requestClient.post<CompanyProfileSuggestion>(`/companies/${companyId}/profile-suggestions`, input, { silentErrorToast: true } as Record<string, unknown>),
  companyProfileSuggestions: (companyId: string) =>
    requestClient.get<CompanyProfileSuggestion[]>(`/companies/${companyId}/profile-suggestions`, { silentErrorToast: true } as Record<string, unknown>),
  reviewCompanyProfileSuggestion: (companyId: string, suggestionId: string, decision: 'approve' | 'reject') =>
    requestClient.post<CompanyProfileSuggestion>(
      `/companies/${companyId}/profile-suggestions/${suggestionId}/${decision}`,
      {},
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  submitOnboardingSuggestion: (input: OnboardingSuggestionInput) =>
    requestClient.post<OnboardingSuggestionView>(
      '/onboarding/suggestions',
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  onboardingSuggestions: (params: { companyId?: string; status?: 'APPROVED' | 'PENDING' | 'REJECTED' } = {}) =>
    requestClient.get<OnboardingSuggestionView[]>(
      '/onboarding/suggestions',
      { params, silentErrorToast: true } as Record<string, unknown>,
    ),
  reviewOnboardingSuggestion: (
    suggestionId: string,
    decision: 'approve' | 'reject',
    input: { decisionNote?: string; expectedVersion?: number } = {},
  ) =>
    requestClient.post<
      OnboardingSuggestionView & {
        appliedToEngine?: boolean;
        requiresManualOnboarding?: boolean;
        unappliedFields?: string[];
        updatedCompanyVersion?: number;
      }
    >(
      `/onboarding/suggestions/${encodeURIComponent(suggestionId)}/${decision}`,
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  reviewContact: (leadId: string, input: ContactReviewInput) =>
    requestClient.post<ReviewOperation['responses'][200]['content']['application/json']['data']>(
      `/followup/leads/${encodeURIComponent(leadId)}/image-contacts/review`, input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  memberLeadContacts: (leadId: string) =>
    requestClient.get<MemberLeadContactsView>(
      `/followup/leads/${encodeURIComponent(leadId)}/member-contacts`,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  createContactLookupRequest: (
    leadId: string,
    input: { actionKind?: 'discover' | 'enrich' | 'verify'; note?: string; requestFreshPaid?: boolean } = {},
  ) =>
    requestClient.post<{
      deduplicated: boolean;
      request: ContactLookupRequestView;
      reusedExisting: boolean;
      roles: MemberPublicRoleView[];
    }>(
      `/followup/leads/${encodeURIComponent(leadId)}/contact-lookup-requests`,
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  listContactLookupRequests: (params: { leadId?: string; status?: string } = {}) =>
    requestClient.get<ContactLookupRequestView[]>(
      '/followup/contact-lookup-requests',
      { params, silentErrorToast: true } as Record<string, unknown>,
    ),
  approveContactLookupRequest: (
    requestId: string,
    input: { decisionNote?: string; executeNow?: boolean } = {},
  ) =>
    requestClient.post<{ executionResult?: unknown; request: ContactLookupRequestView }>(
      `/followup/contact-lookup-requests/${encodeURIComponent(requestId)}/approve`,
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  rejectContactLookupRequest: (
    requestId: string,
    input: { decisionNote?: string } = {},
  ) =>
    requestClient.post<{ request: ContactLookupRequestView }>(
      `/followup/contact-lookup-requests/${encodeURIComponent(requestId)}/reject`,
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  closeUncertainContactLookupRequest: (
    requestId: string,
    input: { decisionNote?: string } = {},
  ) =>
    requestClient.post<{ request: ContactLookupRequestView }>(
      `/followup/contact-lookup-requests/${encodeURIComponent(requestId)}/close`,
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  retryUncertainContactLookupRequest: (
    requestId: string,
    input: { decisionNote?: string } = {},
  ) =>
    requestClient.post<{ executionResult?: unknown; request: ContactLookupRequestView }>(
      `/followup/contact-lookup-requests/${encodeURIComponent(requestId)}/retry`,
      input,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  assignEngagementOwner: (engagementId: string, ownerMembershipId: string | null, version: number) =>
    requestClient.post<{ id: string; ownerMembershipId: string | null; updatedAt: string }>(
      `/followup/engagements/${encodeURIComponent(engagementId)}/owner`,
      { ownerMembershipId, version },
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  claimEngagementOwner: (engagementId: string) =>
    requestClient.post<{ id: string; ownerMembershipId: string | null; updatedAt: string }>(
      `/followup/engagements/${encodeURIComponent(engagementId)}/claim`,
      {},
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  getMemberWeeklySummary: (params: { icpId?: string; week?: string } = {}) =>
    requestClient.get<MemberWeeklySummaryView>(
      '/followup/reports/weekly-summary',
      { params, silentErrorToast: true } as Record<string, unknown>,
    ),
  /** 只读获取企业官网理解预览（含受控行业词表与 partial 标记；不触发模型调用）。 */
  companyUnderstandingPreview: (companyId: string) =>
    requestClient.get<OnboardingPreview>(
      `/companies/${encodeURIComponent(companyId)}/understanding-preview`,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  deleteCompany: (companyId: string) =>
    requestClient.delete<{ id: string }>(`/companies/${companyId}`),
  companyWebsiteCandidates: (companyId: string) =>
    requestClient.post<WebsiteCandidate[]>(`/companies/${companyId}/website-candidates`, {}),
  presignSellerDocument: (companyId: string, input: { filename: string; mime: string; size: number }) =>
    requestClient.post<{ documentId: string; uploadUrl: string; expiresAt: string }>(
      `/companies/${companyId}/seller-documents/presign`,
      input,
    ),
  commitSellerDocument: (companyId: string, documentId: string) =>
    requestClient.post<SellerDocument>(`/companies/${companyId}/seller-documents/${documentId}/commit`, {}),
  sellerDocuments: (companyId: string, cursor?: string) =>
    requestClient.get<SellerDocument[]>(
      `/companies/${encodeURIComponent(companyId)}/seller-documents`,
      { params: cursor ? { cursor } : {} },
    ),
  sellerDocumentPage: (companyId: string, cursor?: string) =>
    pagedGet<SellerDocument>(
      `/companies/${encodeURIComponent(companyId)}/seller-documents`,
      cursor ? { cursor } : {},
    ),
  searchSellerDocuments: (companyId: string, q: string, limit = 10) =>
    requestClient.get<Array<{ documentId: string; filename: string; seq: number; text: string; score: number; answerabilityVerified?: boolean }>>(
      `/companies/${companyId}/seller-documents/search`,
      { params: { q, limit }, silentErrorToast: true } as Record<string, unknown>,
    ),
  retrySellerDocument: (documentId: string, options?: RetrySellerDocumentOptions) =>
    requestClient.post<SellerDocument>(
      `/seller-documents/${documentId}/retry`,
      options?.mode ? { mode: options.mode } : {},
    ),
  deleteSellerDocument: (documentId: string) =>
    requestClient.delete<{ id: string }>(`/seller-documents/${documentId}`),
  sellerDocumentPageImageUrl: (documentId: string, pageNumber: number): string => {
    const base = (apiURL || '/api').replace(/\/$/, '');
    return `${base}/seller-documents/${encodeURIComponent(documentId)}/pages/${pageNumber}/image`;
  },
  sellerDocumentDownloadUrl: (documentId: string) =>
    requestClient.get<{ url: string; expiresAt: string }>(`/seller-documents/${documentId}/download-url`),
  downloadSellerDocument: async (documentId: string, fallbackFilename?: string): Promise<string> => {
    const base = (apiURL || '/api').replace(/\/$/, '');
    const res = await fetch(`${base}/seller-documents/${encodeURIComponent(documentId)}/content`, {
      method: 'GET',
      credentials: 'include',
      headers: { 'Accept-Language': preferences.app.locale },
    });
    if (!res.ok) {
      const ct = res.headers.get('content-type') ?? '';
      if (ct.includes('application/json')) {
        const json = await res.json().catch(() => null);
        const title = json?.error?.userCopy?.title ?? json?.error?.message ?? `HTTP ${res.status}`;
        throw Object.assign(new Error(title), { response: { status: res.status, data: json } });
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const filename =
      parseContentDispositionFilename(res.headers.get('content-disposition')) ||
      fallbackFilename?.trim() ||
      'document';
    const objectUrl = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }
    return filename;
  },
  sellerDocumentChunk: (companyId: string, documentId: string, seq: number) =>
    requestClient.get<DocumentChunkView>(
      `/companies/${encodeURIComponent(companyId)}/seller-documents/${encodeURIComponent(documentId)}/chunks/${seq}`,
    ),
  previewSellerDocumentClaim: (companyId: string, documentId: string, input: PreviewDocumentClaimInput) =>
    requestClient.post<DocumentClaimPreview>(
      `/companies/${encodeURIComponent(companyId)}/seller-documents/${encodeURIComponent(documentId)}/claim-previews`,
      input,
    ),
  createSellerDocumentClaimDraft: (companyId: string, documentId: string, input: CreateDocumentClaimDraftInput) =>
    requestClient.post<DocumentClaimDraft>(
      `/companies/${encodeURIComponent(companyId)}/seller-documents/${encodeURIComponent(documentId)}/claim-drafts`,
      input,
    ),
  confirmCompany: (companyId: string) =>
    requestClient.post<CompanyProfile>(`/companies/${companyId}/confirm`, {}, { silentErrorToast: true } as Record<string, unknown>),
  companyDetail: (companyId: string) => requestClient.get<CompanyProfile>(`/companies/${companyId}`),
  companyCompleteness: (companyId: string) =>
    requestClient.get<CompanyCompleteness>(`/companies/${companyId}/completeness`),
  updateCompanyProducts: (companyId: string, expectedVersion: number, products: string[]) =>
    requestClient.post<CompanyProfile>(`/onboarding/companies/${companyId}/products`, { expectedVersion, products }),
  companyOfferings: (companyId: string) =>
    requestClient.get<CompanyOffering[]>(`/companies/${companyId}/offerings`),
  createClaim: (companyId: string, input: { type: string; statement: string; evidence?: string }) =>
    requestClient.post<CompanyClaim>(`/companies/${companyId}/claims`, input),
  claims: (companyId: string, status?: string) =>
    requestClient.get<CompanyClaim[]>(`/companies/${companyId}/claims`, {
      params: status ? { status } : {},
    }),
  claimGroups: (companyId: string, groupBy: CompanyClaimGroup['groupBy'] = 'page', status?: string) =>
    requestClient.get<CompanyClaimGroup[] | { data: CompanyClaimGroup[] }>(`/companies/${companyId}/claims/groups`, {
      params: { groupBy, ...(status ? { status } : {}) },
    }),
  /** P5：从公司档案（注册引导字段/产品）生成待审事实草稿（幂等）。 */
  synthesizeClaimDrafts: (companyId: string) =>
    requestClient.post<{ created: number; skipped: number; claims: CompanyClaim[] }>(
      `/onboarding/companies/${companyId}/claim-drafts`,
      {},
    ),
  approveClaim: (
    claimId: string,
    expectedVersion?: number,
    options?: VisualReviewOptions & { reviewedType?: string; silentErrorToast?: boolean },
  ) =>
    requestClient.post<CompanyClaim>(
      `/claims/${claimId}/approve`,
      {
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
        ...(options?.visualReviewConfirmed === true ? { visualReviewConfirmed: true } : {}),
        ...(options?.reviewedType ? { reviewedType: options.reviewedType } : {}),
      },
      options?.silentErrorToast !== undefined
        ? ({ silentErrorToast: options.silentErrorToast } as Record<string, unknown>)
        : undefined,
    ),
  rejectClaim: (
    claimId: string,
    expectedVersion?: number,
    options?: { silentErrorToast?: boolean },
  ) =>
    requestClient.post<CompanyClaim>(
      `/claims/${claimId}/reject`,
      typeof expectedVersion === 'number' ? { expectedVersion } : {},
      options as Record<string, unknown> | undefined,
    ),
  revokeClaim: (claimId: string, expectedVersion?: number) =>
    requestClient.post<CompanyClaim>(
      `/claims/${claimId}/revoke`,
      typeof expectedVersion === 'number' ? { expectedVersion } : {},
    ),
  companyConflicts: (companyId: string) =>
    requestClient.get<CompanyConflict[]>(`/companies/${companyId}/conflicts`, { params: { status: 'OPEN' } }),
  resolveConflict: (conflictId: string, keep: 'a' | 'b') =>
    requestClient.post<CompanyConflict>(`/conflicts/${conflictId}/resolve`, { keep }),
  // ── 决策人（联系人挖掘 M4；引擎只对管理员身份的 compliance:manage 放行）──
  canonicalCompanies: (params: { cursor?: string; limit?: number; status?: string } = {}) =>
    pagedGet<CanonicalCompanyListItem>('/canonical-companies', params),
  canonicalCompany: (companyId: string, options?: { silentErrorToast?: boolean }) =>
    requestClient.get<CanonicalCompanyDetail>(
      `/canonical-companies/${companyId}`,
      options as Record<string, unknown> | undefined,
    ),
  assignPublishedNumber: (companyId: string, numberId: string, input: PublishedNumberAssignment) =>
    requestClient.post<PublishedNumberAssignmentResult>(
      `/canonical-companies/${encodeURIComponent(companyId)}/published-numbers/${encodeURIComponent(numberId)}/assign-contact`, input,
    ),
  discoverContacts: (companyId: string, input: DiscoverContactsInput) =>
    requestClient.post<DiscoverContactsResult>(`/canonical-companies/${companyId}/discover-contacts`, input),
  enrichContacts: (companyId: string, input: EnrichContactsInput) =>
    requestClient.post<EnrichContactsResult>(`/canonical-companies/${companyId}/enrich-contacts`, input),
  /** B1 联系人补强结果与质量事实（仅管理员可用；调用前必须先经 useWorkspaceAccess().isAdmin 门控）。 */
  contactEnrichmentResults: (
    companyId: string,
    params: { cursor?: string; runId?: string } = {},
  ) =>
    pagedGet<ContactEnrichmentResultView>(
      `/canonical-companies/${encodeURIComponent(companyId)}/contact-enrichment-results`,
      params,
    ),
  contactEnrichmentResultDetail: (companyId: string, operationRef: string) =>
    requestClient.get<ContactEnrichmentResultView>(
      `/canonical-companies/${encodeURIComponent(companyId)}/contact-enrichment-results/${encodeURIComponent(operationRef)}`,
    ),
  recoverContactEnrichment: (companyId: string, operationRef: string) =>
    requestClient.post<ContactEnrichmentResultView>(
      `/canonical-companies/${encodeURIComponent(companyId)}/contact-enrichment-results/${encodeURIComponent(operationRef)}/recover`,
      {},
    ),
  contactEnrichmentQualityFacts: (
    companyId: string,
    params: { cursor?: string; runId?: string } = {},
  ) =>
    pagedGet<ContactEnrichmentQualityFactView>(
      `/canonical-companies/${encodeURIComponent(companyId)}/contact-enrichment-quality-facts`,
      params,
    ),
  contactEnrichmentQualityFactDetail: (companyId: string, operationRef: string) =>
    requestClient.get<ContactEnrichmentQualityFactView>(
      `/canonical-companies/${encodeURIComponent(companyId)}/contact-enrichment-quality-facts/${encodeURIComponent(operationRef)}`,
    ),
  guessEmails: (companyId: string, input: ContactComplianceInput & { maxContacts?: number; maxProbe?: number }) =>
    requestClient.post<GuessEmailsResult>(`/canonical-companies/${companyId}/guess-emails`, input),
  verifyContactPoint: (pointId: string, input?: ContactComplianceInput) =>
    requestClient.post<VerifyContactPointResult>(`/contact-points/${pointId}/verify`, input ?? {}),
  leads: (params: { buyerRoleStatus?: 'unknown' | 'other'; icpId?: string; queue?: string; status?: string; limit?: number } = {}) =>
    requestClient.get<Lead[]>('/leads', { params }),
  pagedLeads: (params: { buyerRoleStatus?: 'unknown' | 'other'; queue: string; status?: string; limit: number; cursor?: string }) =>
    pagedGet<Lead>('/leads', params),
  leadPackage: (leadId: string, options?: { silentErrorToast?: boolean }) =>
    requestClient.get<LeadPackage>(
      `/leads/${leadId}/package`,
      options as Record<string, unknown> | undefined,
    ),
  draftHandoff: (leadId: string, qualifiedLeadId?: string) =>
    requestClient.get<DraftHandoff>('/followup/engagements/by-lead/' + encodeURIComponent(leadId), {
      params: qualifiedLeadId ? { qualifiedLeadId } : {},
    }),
  verifyLeadHandoff: (leadId: string) =>
    requestClient.get<{
      confirmed: boolean;
      lead: Lead | null;
      reason: string;
      sanctionsHold: boolean;
      suppressed: boolean;
    }>('/followup/engagements/by-lead/' + encodeURIComponent(leadId) + '/verify-handoff', {
      silentErrorToast: true,
    } as Record<string, unknown>),
  leadOutcome: (leadId: string, input: LeadOutcomeInput) =>
    requestClient.post<Record<string, unknown>>(`/leads/${leadId}/outcomes`, input),
  leadQueues: (icpId: string) =>
    requestClient.get<LeadQueueCounts>(`/icps/${icpId}/lead-queues`),
  acceptLead: (
    leadId: string,
    input: LeadDecisionInput = {},
    idempotencyKey?: string,
  ) =>
    requestClient.post<{ accepted: boolean; eventId: string }>(
      `/leads/${leadId}/accept`,
      input,
      idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined,
    ),
  rejectLead: (leadId: string, input: LeadDecisionInput, idempotencyKey?: string) =>
    requestClient.post<Lead>(
      `/leads/${leadId}/reject`,
      input,
      idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined,
    ),
  sanctionsReview: (
    leadId: string,
    decision: 'cleared_false_positive' | 'confirmed_true_hit',
    note?: string,
  ) => requestClient.post<{ leadId: string; reviewState: string }>(
    `/leads/${leadId}/sanctions-review`,
    { decision, ...(note ? { note } : {}) },
  ),
  outreachDraft: (leadId: string, body: { attemptId?: string; preview?: boolean } = {}) =>
    requestClient.post<LeadOutreachDraft>(`/leads/${leadId}/outreach-drafts`, body),
  /** E-183：未采纳线索单条手动预览开发信（不落库、不交付、不发送）。 */
  previewOutreachDraft: (leadId: string, body: { attemptId?: string } = {}) =>
    requestClient.post<LeadOutreachDraft>(`/leads/${leadId}/outreach-drafts/preview`, body),
  // 草稿读取是可选增强：旧引擎没有该端点时返回 404，不能弹全局错误。
  outreachDrafts: async (leadId: string): Promise<LeadOutreachDraft | null> => {
    const response = await baseRequestClient.get<{ data?: LeadOutreachDraft | null }>(
      `/leads/${leadId}/outreach-drafts`,
    );
    return (response?.data?.data ?? null) as LeadOutreachDraft | null;
  },
  // ── M2 步 10：商机域（QGO/SAO/Outcome）──
  qgos: (params: { state?: string; campaignId?: string; limit?: number; cursor?: string } = {}) =>
    requestClient.get<QgoView[]>('/qgos', { params }),
  qgo: (id: string) => requestClient.get<QgoView>(`/qgos/${id}`),
  promoteQgo: (input: PromoteQgoInput) =>
    requestClient.post<{ qgo: QgoView; created: boolean }>('/qgos', input),
  acceptQgo: (id: string) => requestClient.post<QgoView>(`/qgos/${id}/accept`, {}),
  declineQgo: (id: string, reason: string, reasonCode?: string) =>
    requestClient.post<QgoView>(`/qgos/${id}/decline`, {
      ...(reason ? { reason } : {}),
      ...(reasonCode ? { reasonCode } : {}),
    }),
  addQgoOutcome: (
    saoId: string,
    input: { commandId: string; outcome: QgoOutcomeValue; occurredAt?: string; note?: string; evidenceRef?: string },
  ) => requestClient.post<QgoOutcomeView>(`/saos/${saoId}/outcomes`, input, {
    headers: { 'Idempotency-Key': input.commandId },
  }),
  icps: (companyId?: string) =>
    requestClient.get<Icp[]>('/icps', { params: companyId ? { companyId } : {} }),
  icp: (icpId: string) => requestClient.get<Icp>(`/icps/${icpId}`),
  createIcp: (
    companyId: string,
    input?: {
      attemptId?: string;
      confirmedTargetMarkets?: string[];
      name?: string;
      productLines?: string[];
      productRequirements?: import('@gain-saas/shared').ProductRequirementInput[];
      buyerRoles?: string[];
      strictBuyerRoles?: boolean;
      procurementScenario?: 'distribution' | 'equipment_integration' | 'factory_direct';
      peerExclusionNotes?: string[];
    },
  ) => requestClient.post<Icp>(`/companies/${companyId}/icps`, input ?? {}),
  /** UN Comtrade 目标国推荐（只读）。 */
  marketRecommendations: (companyId: string, params?: { hsCodes?: string; limit?: number }) =>
    requestClient.get<Record<string, unknown>>(
      `/companies/${companyId}/market-recommendations`,
      { params: params ?? {} },
    ),
  /** Phase 2A：PDF 画册提取待审事实预览与草稿（PR #205 已挂通）。 */
  sellerDocumentClaimPreviews: (companyId: string, documentId: string) =>
    requestClient.post<Record<string, unknown>>(
      `/companies/${companyId}/seller-documents/${documentId}/claim-previews`,
      {},
    ),
  sellerDocumentClaimDrafts: (companyId: string, documentId: string) =>
    requestClient.post<Record<string, unknown>>(
      `/companies/${companyId}/seller-documents/${documentId}/claim-drafts`,
      {},
    ),
  exportBattleCsv: async (params: {
    icpId: string;
    week?: string;
    maskEmails?: boolean;
    scope?: 'delivered' | 'reviewable';
  }): Promise<{ blob: Blob; filename: string; rows: number | null }> => {
    const response = await baseRequestClient.get<Blob>('/reports/battle-csv', {
      params,
      responseType: 'blob',
    });
    const headers = ((response as { headers?: Record<string, string> })?.headers ?? {}) as Record<
      string,
      string
    >;
    const disposition =
      headers['content-disposition'] ?? headers['Content-Disposition'] ?? '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    const filename = match?.[1] || `battle-card-${params.icpId.slice(0, 8)}.csv`;
    const rowsRaw = headers['x-report-rows'] ?? headers['X-Report-Rows'];
    const rows = rowsRaw !== undefined && Number.isFinite(Number(rowsRaw)) ? Number(rowsRaw) : null;
    const raw = (response as { data?: Blob | string }).data;
    const blob =
      raw instanceof Blob
        ? raw
        : new Blob([typeof raw === 'string' ? raw : ''], { type: 'text/csv;charset=utf-8' });
    return { blob, filename, rows };
  },
  updateIcp: (icpId: string, input: IcpUpdateInput) =>
    requestClient.request<Icp>(`/icps/${icpId}`, { data: input, method: 'PATCH' }),
  activateIcp: (
    icpId: string,
    options: { expectedVersion: number; keepExistingActive?: boolean; replaceScope?: 'all' | 'none' | 'same_product' },
  ) =>
    requestClient.post<Icp>(`/icps/${icpId}/activate`, options, { silentErrorToast: true } as Record<string, unknown>),
  createIcpRule: (icpId: string, input: IcpRuleInput) =>
    requestClient.post<IcpRule>(`/icps/${icpId}/rules`, input),
  updateIcpRule: (ruleId: string, input: Partial<IcpRuleInput>) =>
    requestClient.request<IcpRule>(`/icp-rules/${ruleId}`, { data: input, method: 'PATCH' }),
  deleteIcpRule: (ruleId: string) => requestClient.delete(`/icp-rules/${ruleId}`),
  runBacktest: (icpId: string, samples: BacktestSample[]) =>
    requestClient.post<Backtest>(`/icps/${icpId}/backtests`, { samples }),
  queryPlans: (icpId: string) => requestClient.get<QueryPlan[]>(`/icps/${icpId}/query-plans`),
  /** M2：ICP 反馈聚合与建议卡（只读）。 */
  icpFeedback: (icpId: string) => requestClient.get<IcpFeedbackReport>(`/icps/${icpId}/feedback`),
  recomputeIcpFeedback: (icpId: string) =>
    requestClient.post<Record<string, unknown>>(
      `/icps/${encodeURIComponent(icpId)}/feedback/recompute`,
      {},
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  rejudgeIcp: (icpId: string, input: RejudgeIcpInput = {}) =>
    requestClient.post<RejudgeIcpResult>(
      `/icps/${encodeURIComponent(icpId)}/rejudge`,
      { attemptId: input.attemptId ?? newAttemptId(), ...input },
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  /** Phase 3B：记录结构化线索反馈并回流 ICP 排除规则与反例学习（#87）。 */
  recordIcpFeedback: (
    icpId: string,
    input: import('@gain-saas/shared').IcpFeedbackRecordInput,
  ) =>
    requestClient.post<import('@gain-saas/shared').IcpFeedbackRecordResult>(
      `/icps/${icpId}/feedback/record`,
      input,
    ),
  /** Phase 3B：读取已沉淀的排除规则、反例样本与正向样本摘要（#87）。 */
  icpFeedbackSummary: (icpId: string) =>
    requestClient.get<import('@gain-saas/shared').IcpFeedbackSummaryDto>(
      `/icps/${icpId}/feedback/summary`,
    ),
  createQueryPlan: (icpId: string, attemptId?: string) =>
    requestClient.post<QueryPlan>(`/icps/${icpId}/query-plans`, attemptId ? { attemptId } : {}),
  confirmQueryPlan: (planId: string, expectedVersion: number) =>
    requestClient.post<QueryPlan>(`/query-plans/${planId}/confirm`, {}, { params: { expectedVersion } }),
  previewQueryPlanConfirmation: (planId: string) =>
    requestClient.get<ConfirmationPreview>(`/query-plans/${encodeURIComponent(planId)}/confirmation-preview`, {
      silentErrorToast: true,
    } as Record<string, unknown>),
  recordQueryPlanConfirmation: (planId: string, body: ConfirmScopeInput) =>
    requestClient.post<ConfirmationReceipt>(`/query-plans/${encodeURIComponent(planId)}/confirmations`, body, {
      silentErrorToast: true,
    } as Record<string, unknown>),
  readQueryPlanConfirmation: (planId: string, attemptId: string) =>
    requestClient.get<ConfirmationReceipt>(
      `/query-plans/${encodeURIComponent(planId)}/confirmation-attempts/${encodeURIComponent(attemptId)}`,
      { silentErrorToast: true } as Record<string, unknown>,
    ),
  executeQueryPlan: (planId: string, attemptId?: string, options?: ExecutionFeatureOptions) =>
    requestClient.post<{ runId: string; status: string }>(
      `/query-plans/${planId}/execute`,
      buildExecutionBody(attemptId, options),
    ),
  /** Run 2.0（M0②）：任务列表（含最近运行）。 */
  acquisitionTasks: (icpId?: string) =>
    requestClient.get<AcquisitionTaskView[]>('/tasks', { params: icpId ? { icpId } : {} }),
  /** S-235：工作台服务端精确任务与运行计数。 */
  acquisitionTaskSummary: (icpId?: string) =>
    requestClient.get<{
      activeTasks: number;
      runningRuns: number;
      totalRuns: number;
      totalTasks: number;
    }>('/tasks/summary', { params: icpId ? { icpId } : {}, silentErrorToast: true } as Record<string, unknown>),
  getTask: (taskId: string, planId?: string) =>
    requestClient.get<AcquisitionTaskView>(`/tasks/${encodeURIComponent(taskId)}`,
      planId ? { params: { planId }, silentErrorToast: true } as Record<string, unknown> : undefined),
  updateTask: (taskId: string, body: UpdateAcquisitionTaskInput) =>
    requestClient.patch<AcquisitionTaskView>(`/tasks/${encodeURIComponent(taskId)}`, body),
  createAcquisitionTask: (input: { icpId?: string; name: string }) =>
    requestClient.post<AcquisitionTaskView>('/tasks', input),
  /**
   * 发起一次任务执行：SaaS 建 TaskRun，BFF 带 taskRef 调引擎 execute。
   * P1：attemptId 是前端在「用户意图」粒度生成的幂等键——双击复用同一键只算一次；
   * 同键命中既有 TaskRun 时直接返回已记录的运行（replayed）。
   */
  taskIntent: (taskId: string, key: string) => requestClient.get<DispatchResult | null>(
    `/tasks/${taskId}/dispatch-intents/${key}`, { silentErrorToast: true } as Record<string, unknown>),
  taskRun: (taskId: string, id: string) => requestClient.get<DispatchHandle>(
    `/tasks/${taskId}/runs/${id}`, { silentErrorToast: true } as Record<string, unknown>),
  resumeDispatch: (taskId: string, id: string, operationKey: string, expectedVersion: number) =>
    requestClient.post<DispatchHandle>(`/tasks/${taskId}/runs/${id}/resume`, { operationKey, expectedVersion },
      { silentErrorToast: true } as Record<string, unknown>),
  discoveryRunEstimate: (taskId: string, taskRunId: string, deliveryTarget?: DiscoveryDeliveryTarget) =>
    requestClient.get<DiscoveryEstimate>(`/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(taskRunId)}/estimate`, {
      params: { deliveryTarget }, silentErrorToast: true,
    } as Record<string, unknown>),
  requestMoreDiscovery: (taskId: string, taskRunId: string, input: {
    actionId: string; resultVersion: string; deliveryTarget: DiscoveryDeliveryTarget; resumeRunId: string;
  }) => requestClient.post<DispatchResult>(
    `/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(taskRunId)}/more`, input,
    { silentErrorToast: true } as Record<string, unknown>,
  ),
  startAcquisitionTaskRun: (taskId: string, planId: string, attemptId?: string, options?: ExecutionFeatureOptions) =>
    requestClient.post<DispatchResult>(`/tasks/${taskId}/runs`, { planId, ...buildExecutionBody(attemptId, options) },
      { silentErrorToast: true } as Record<string, unknown>),
  startConfirmedAcquisitionTaskRun: (taskId: string, planId: string, attemptId: string, confirmationId: string, options?: ExecutionFeatureOptions) =>
    requestClient.post<DispatchResult>(`/tasks/${taskId}/runs`,
      { planId, ...buildManagedExecutionBody(attemptId, confirmationId, options) },
      { silentErrorToast: true } as Record<string, unknown>),
  /** 回复收件箱：任何回复/退信/退订（append-only）。 */
  sentHistory: (before?: string) =>
    requestClient.get<{ data: SentActivity[] }>('/outreach/replies/sent-history', { params: { before } }),
  outreachReplies: (before?: string) =>
    requestClient.get<{ data: OutreachReplyView[] }>('/outreach/replies', { params: { before } }),
  /** 手动触发当前工作空间信箱的一次增量 IMAP 同步（服务端带防抖与租约保护）。 */
  syncOutreachReplies: (options?: { silentErrorToast?: boolean }) =>
    requestClient.post<{ data: OutreachReplySyncResult }>(
      '/outreach/replies/sync',
      {},
      (options?.silentErrorToast ? { silentErrorToast: true } : undefined) as Record<string, unknown>,
    ),
  outreachReplyBody: (replyId: string, options?: { full?: boolean }) =>
    requestClient.get<OutreachReplyBodyView>(
      `/outreach/replies/${encodeURIComponent(replyId)}/body${options?.full ? '?full=true' : ''}`,
    ),
  /** 回复建议与可复制的草稿。 */
  outreachReplyCopilot: (replyId: string) =>
    requestClient.get<{ data: OutreachReplyCopilotView }>(
      `/outreach/replies/${encodeURIComponent(replyId)}/copilot`,
    ),

  discoveryRun: (runId: string) => requestClient.get<DiscoveryRun>(`/discovery-runs/${runId}`),
  discoveryRunResultView: (runId: string) =>
    requestClient.get<DiscoveryRunResultView>(
      `/discovery-runs/${encodeURIComponent(runId)}/result-view`,
    ),
  /** Phase 2A：方案 B 流式三段进度只读投影（L0/L1/L2 + 实时候选买家）。 */
  streamingProgress: (runId: string) =>
    requestClient.get<import('@gain-saas/shared').StreamingProgressDto>(
      `/discovery-runs/${runId}/streaming-progress`,
    ),
  /** M0⑤：增量拉取 run 事件（after=上次的 nextAfter；事件可重放）。 */
  runEvents: (runId: string, after = 0, limit = 200) =>
    requestClient.get<DiscoveryRunEventsPage>(`/discovery-runs/${runId}/events`, {
      params: { after, limit },
    }),
  /** run 的公司级队列（不传 cursor 即第一页）。 */
  runJobs: (runId: string, params: { cursor?: string; limit?: number } = {}) =>
    pagedGet<DiscoveryRunJob>(`/discovery-runs/${runId}/jobs`, params),
  /** M2 步 9b-4：run 的「过程」时间线（键集分页；不传 cursor 即第一页）。 */
  runTrace: (runId: string, params: { limit?: number; cursor?: string } = {}) =>
    requestClient.get<{
      data: DiscoveryRunTrace[];
      page?: { next_cursor?: string | null; has_more?: boolean };
    }>(`/runs/${runId}/trace`, { params }),

  /** M0④/⑤：停止深挖（保留已完成结果；未完成公司下一次 run 重新排队）。 */
  cancelDiscoveryRun: (runId: string) =>
    requestClient.post<{ runId: string; status: string }>(`/discovery-runs/${runId}/cancel`, {}),
  discoveryRunLinks: (icpId: string) =>
    requestClient.get<DiscoveryRunLink[]>('/runs', { params: { icpId } }),
  recordDiscoveryRun: (input: { runId: string; planId: string; icpId: string }) =>
    requestClient.post<DiscoveryRunLink>('/runs', input),
  workspaces: () => requestClient.get<WorkspaceSummary[]>('/workspaces'),
  renameWorkspace: (workspaceId: string, name: string) =>
    requestClient.request<{ id: string; name: string }>(`/workspaces/${workspaceId}`, {
      data: { name },
      method: 'PATCH',
    }),
  /** 公开注册策略。与注册提交一样，失败时不得改变现有登录状态。 */
  registrationPolicy: async () => {
    const response = await baseRequestClient.get<{
      data: { data: { inviteCodeRequired: boolean; verificationAvailable: boolean } };
    }>('/auth/registration-policy');
    return response.data.data;
  },
  /** 工作空间上下文（SD11）：角色、允许动作与引导状态。 */
  workspaceContext: () => requestClient.get<WorkspaceContextView>('/workspace/context'),
  /** 注册引导：状态查询与一次性建档（引擎 POST /companies）。 */
  completeOnboarding: (input: OnboardingCompanyInput) =>
    requestClient.post<CompanyProfile>('/onboarding/company', input),
  /** 注册即建档：保存或读取官网，返回草稿档案和当前理解状态。 */
  startOnboardingPreview: (input: { website?: string; name?: string; productDescription?: string; manual?: boolean }, silent = false) =>
    requestClient.post<{ started: true; preview: OnboardingPreview }>(
      '/onboarding/preview', input, silent ? ({ silentErrorToast: true } as Record<string, unknown>) : undefined,
    ),
  /** 恢复进行中的理解预览；未开始时返回 { started: false }。 */
  onboardingPreview: (options?: { silentErrorToast?: boolean }) =>
    requestClient.get<OnboardingPreviewState>(
      '/onboarding/preview',
      options?.silentErrorToast ? ({ silentErrorToast: true } as Record<string, unknown>) : undefined,
    ),
  // ── M2.1 Campaign 控制面（docs/superpowers/plans/2026-11-08-campaign-planner-m2-1.md）──
  campaigns: () => requestClient.get<CampaignSummary[]>('/campaigns'),
  campaign: (campaignId: string) => requestClient.get<CampaignDetail>(`/campaigns/${campaignId}`),
  createCampaign: (input: { name: string; objective?: string }) =>
    requestClient.post<CampaignSummary>('/campaigns', input),
  /** 触发一次受限规划（异步 job）；计划由引擎回调落成草稿 revision。 */
  createCampaignPlanDraft: (
    campaignId: string,
    input: {
      objective?: string;
      icpId?: string;
      audienceSizeCap?: number;
    } = {},
  ) =>
    requestClient.post<CampaignPlanJobView>(`/campaigns/${campaignId}/plan-drafts`, input),
  latestCampaignPlanDraft: (campaignId: string) =>
    requestClient.get<CampaignPlanJobView | null>(`/campaigns/${campaignId}/plan-drafts/latest`),
  campaignPlanDraft: (campaignId: string, jobId: string) =>
    requestClient.get<CampaignPlanJobView>(`/campaigns/${campaignId}/plan-drafts/${encodeURIComponent(jobId)}`),
  createCampaignRevision: (campaignId: string, plan: ManualCampaignRevisionInput) =>
    requestClient.post<CampaignRevisionView>(
      `/campaigns/${encodeURIComponent(campaignId)}/revisions`,
      plan,
    ),
  submitCampaignRevision: (campaignId: string, revisionId: string) =>
    requestClient.post<{
      revision: { id: string; revisionNo: number; state: string };
      approval: { id: string; state: string; expiresAt: string };
    }>(`/campaigns/${campaignId}/revisions/${revisionId}/submit`, {}),
  decideCampaignApproval: (
    campaignId: string,
    approvalId: string,
    input: { decision: 'approve' | 'decline'; reason?: string },
  ) =>
    requestClient.post<{
      approval: { id: string; state: string; decidedBy: string | null; decidedAt: string | null };
      authorization: {
        id: string;
        state: string;
        expiresAt: string;
        maxUses: number;
      } | null;
    }>(`/campaigns/${campaignId}/approvals/${approvalId}/decide`, input),
  campaignTrace: (campaignId: string) =>
    requestClient.get<{ items: CampaignTraceEntry[]; nextCursor: string | null }>(
      `/campaigns/${campaignId}/trace`,
    ),
  notifications: () => requestClient.get<NotificationPage>('/notifications'),
  readNotification: (id: string) => requestClient.post<{ ok: boolean }>(`/notifications/${id}/read`, {}),
  readAllNotifications: () => requestClient.post<{ updated: number }>('/notifications/read-all', {}),
  deleteNotification: (id: string) => requestClient.delete<{ ok: boolean }>(`/notifications/${id}`),
  // ── 单封邮件直接建稿、可视化列表与勾选统一发送 ──────────────────────────────
  outreachEmails: (params?: { limit?: number; cursor?: string }) =>
    requestClient.get<OutreachEmailsListView>('/outreach/emails', params ? { params } : undefined),
  createOutreachEmail: (
    input: OutreachDraftInput & { campaignId?: string; mailboxId?: string; clientRequestId?: string },
    options?: { silentErrorToast?: boolean },
  ) =>
    requestClient.post<OutreachEmailView>(
      '/outreach/emails',
      input,
      options as Record<string, unknown> | undefined,
    ),
  updateOutreachEmail: (
    draftId: string,
    input: OutreachDraftInput,
    options?: { silentErrorToast?: boolean },
  ) =>
    requestClient.patch<OutreachDraftView>(
      `/outreach/emails/${draftId}`,
      input,
      options as Record<string, unknown> | undefined,
    ),
  deleteOutreachEmail: (draftId: string) =>
    requestClient.delete<{ removed: boolean; draftId: string; batchId: string; batchCleaned: boolean }>(
      `/outreach/emails/${draftId}`,
    ),
  recordOutreachMarketingEvidence: (draftId: string, input: {
    purpose: string;
    basis: string;
    sourceRef: string;
    consentReplyId?: string;
    consentQuote?: string;
    subject: string;
    body: string;
    recipientEmail: string;
  } | { revoke: true }) => requestClient.post<{ recorded: true }>(
    `/outreach/emails/${encodeURIComponent(draftId)}/marketing-evidence`,
    input,
  ),
  preflightOutreachEmails: (payload: { draftIds: string[]; mailboxId?: string }) =>
    requestClient.post<OutreachEmailsPreflightView>('/outreach/emails/preflight', payload),
  outreachFooterSettings: () =>
    requestClient.get<OutreachFooterSettingsView>('/outreach/footer-settings'),
  updateOutreachFooterSettings: (payload: UpdateOutreachFooterSettingsPayload) =>
    requestClient.patch<OutreachFooterSettingsView>('/outreach/footer-settings', payload),
  sendOutreachEmails: (payload: {
    draftIds: string[];
    mailboxId?: string;
    overrideSendWindow?: boolean;
    overrideDraftIds?: string[];
    deferDraftIds?: string[];
  }) => requestClient.post<OutreachEmailsSendSummaryView>('/outreach/emails/send', payload),
  submitOutreachEmails: (payload: { draftIds: string[] }) =>
    requestClient.post<{ submittedBatchIds: string[]; count: number }>('/outreach/emails/submit', payload),
  // ── M2 步 11-2：触达批次与草稿审批 ───────────────────────────────────────
  outreachBatches: () => requestClient.get<OutreachBatchSummary[]>('/outreach/batches'),
  outreachBatch: (batchId: string) =>
    requestClient.get<OutreachBatchDetail>(`/outreach/batches/${batchId}`),
  createOutreachBatch: (input: { name: string; campaignId?: string }) =>
    requestClient.post<OutreachBatchSummary>('/outreach/batches', input),
  addOutreachDraft: (
    batchId: string,
    input: OutreachDraftInput,
    options?: { silentErrorToast?: boolean },
  ) =>
    requestClient.post<OutreachDraftView>(`/outreach/batches/${batchId}/drafts`, input, options as Record<string, unknown> | undefined),
  updateOutreachDraft: (
    batchId: string,
    draftId: string,
    input: OutreachDraftInput,
    options?: { silentErrorToast?: boolean },
  ) =>
    requestClient.patch<OutreachDraftView>(
      `/outreach/batches/${batchId}/drafts/${draftId}`,
      input,
      options as Record<string, unknown> | undefined,
    ),
  removeOutreachDraft: (batchId: string, draftId: string) =>
    requestClient.delete<{ removed: boolean }>(
      `/outreach/batches/${batchId}/drafts/${draftId}`,
    ),
  submitOutreachBatch: (batchId: string) =>
    requestClient.post<OutreachApprovalView>(`/outreach/batches/${batchId}/submit`, {}),
  decideOutreachBatch: (
    batchId: string,
    approvalId: string,
    input: { decision: 'approve' | 'decline'; reason?: string; approvedDraftIds?: string[] },
  ) =>
    requestClient.post<OutreachBatchDetail>(
      `/outreach/batches/${batchId}/approvals/${approvalId}/decide`,
      input,
    ),
  reopenOutreachBatch: (batchId: string) =>
    requestClient.post<OutreachBatchDetail>(`/outreach/batches/${batchId}/reopen`, {}),
  preflightOutreachBatch: (batchId: string, payload?: { mailboxId?: string; draftId?: string }) =>
    requestClient.post<OutreachBatchPreflightView>(
      `/outreach/batches/${batchId}/preflight`,
      payload ?? {},
    ),
  sendOutreachBatch: (
    batchId: string,
    payload?: { draftId?: string; overrideSendWindow?: boolean; deferDraftIds?: string[] },
  ) => requestClient.post<OutreachSendSummaryView>(`/outreach/batches/${batchId}/send`, payload ?? {}),
  submitOutreachRetryApproval: (batchId: string, sendId: string) =>
    requestClient.post<OutreachApprovalView>(
      `/outreach/batches/${batchId}/sends/${sendId}/retry-approval`,
      {},
    ),
  /** Phase 3 T1：发信健康与退信熔断。 */
  outreachHealth: () => requestClient.get<OutreachHealthPanelView>('/outreach/health'),
  evaluateOutreachHealth: () => requestClient.post<{ opened: number }>('/outreach/health/evaluate', {}),
  recoverOutreachBreaker: (scope: string, scopeRef: string, reason: string) =>
    requestClient.post<OutreachBreakerView>(
      `/outreach/health/${encodeURIComponent(scope)}/${encodeURIComponent(scopeRef)}/recover`,
      { reason },
    ),
  closeOutreachBreaker: (scope: string, scopeRef: string, reason: string) =>
    requestClient.post<OutreachBreakerView>(
      `/outreach/health/${encodeURIComponent(scope)}/${encodeURIComponent(scopeRef)}/close`,
      { reason },
    ),
  /** Phase 3 T1：预热周检清单、发信信箱、模板与法务审查。 */
  outreachWarmupChecklist: () =>
    requestClient.get<OutreachWarmupChecklistView>('/outreach/warmup/checklist'),
  outreachMailboxes: () => requestClient.get<OutreachMailboxView[]>('/outreach/mailboxes'),
  outreachTemplates: (params?: { kind?: string; state?: string }) =>
    requestClient.get<OutreachTemplateView[]>('/outreach/templates', { params: params ?? {} }),
  createOutreachTemplate: (input: {
    kind: string;
    jurisdiction?: string;
    language: string;
    subject?: string;
    body: string;
  }) => requestClient.post<OutreachTemplateView>('/outreach/templates', input),
  submitOutreachTemplateReview: (templateId: string) =>
    requestClient.post<OutreachTemplateView>(`/outreach/templates/${templateId}/submit-review`, {}),
  approveOutreachTemplate: (templateId: string, legalReviewId: string) =>
    requestClient.post<OutreachTemplateView>(`/outreach/templates/${templateId}/approve`, {
      legalReviewId,
    }),
  activateOutreachTemplate: (templateId: string) =>
    requestClient.post<OutreachTemplateView>(`/outreach/templates/${templateId}/activate`, {}),
  retireOutreachTemplate: (templateId: string) =>
    requestClient.post<OutreachTemplateView>(`/outreach/templates/${templateId}/retire`, {}),
  outreachLegalReviews: (subjectKind?: string) =>
    requestClient.get<OutreachLegalReviewView[]>('/outreach/legal-reviews', {
      params: subjectKind ? { subjectKind } : {},
    }),
  createOutreachLegalReview: (input: {
    subjectKind: string;
    reviewerKind?: string;
    documentHash: string;
    reviewerName: string;
    reviewerFirm: string;
    reviewedAt: string;
    scope: string;
    verdict: string;
    conditions?: string;
    documentRef: string;
  }) => requestClient.post<OutreachLegalReviewView>('/outreach/legal-reviews', input),
  /** Phase 3 T1：就绪态、SPF/DKIM/DMARC 体检、2–4 轮跟进序列。 */
  outreachT1Readiness: () => requestClient.get<OutreachT1ReadinessView>('/outreach/t1/readiness'),
  checkOutreachDomainDns: (input: { domain: string; dkimSelector?: string }) =>
    requestClient.post<OutreachDomainDnsCheckView>('/outreach/t1/dns-check', input),
  listOutreachSequences: () => requestClient.get<OutreachT1SequenceView[]>('/outreach/t1/sequences'),
  planOutreachSequence: (input: {
    contactRef: string;
    recipientEmail: string;
    phone?: string;
    whatsappUrl?: string;
    companyName?: string;
    contactName?: string;
    nameDerivedPendingReview?: boolean;
    countryCode: string;
    subject: string;
    body: string;
    rounds?: number;
    startAt?: string;
  }) => requestClient.post<OutreachT1SequenceView>('/outreach/t1/sequences', input),
  // ── 工作空间级渠道禁联（对方要求不再联系 / 软撤回 / 查询，仅管理员）──────────
  suppressWorkspaceChannel: (input: PreferenceRegistration) =>
    requestClient.post<{ suppression: WorkspaceSuppressionRecord }>(
      '/outreach/dnc/workspace/suppress',
      input,
    ),
  revokeWorkspaceSuppression: (input: PreferenceWithdrawal) =>
    requestClient.post<{
      revoked: boolean;
      alreadyRevoked: boolean;
      suppression: WorkspaceSuppressionRecord;
    }>('/outreach/dnc/workspace/revoke', input),
  listWorkspaceSuppressions: (params?: {
    type?: import('@gain-saas/shared').WorkspaceSuppressionChannelType;
    includeRevoked?: boolean;
    limit?: number;
  }) =>
    requestClient.get<{ suppressions: WorkspaceSuppressionRecord[] }>(
      '/outreach/dnc/workspace/suppressions',
      { params },
    ),
  checkWorkspaceChannels: (
    channels: Array<{
      type: import('@gain-saas/shared').WorkspaceSuppressionChannelType;
      value: string;
    }>,
    workspaceId?: string,
    emailCheckId?: string,
  ) =>
    requestClient.post<{
      results: WorkspaceChannelCheckResult[];
      emailCheck?: { verified: true; requestId: string; workspaceId: string; valueHash: string };
    }>(
      '/outreach/dnc/workspace/check-channels',
      { channels, workspaceId },
      emailCheckId ? { headers: { 'X-DNC-Email-Check-Id': emailCheckId } } : undefined,
    ),
  // ── Phase 1 T0 四通道轻外联门禁与留痕 ──────────────────────────────────────
  checkT0Outreach: (input: T0CheckPayload) =>
    requestClient.post<T0CheckResult>('/outreach/t0/check', input),
  recordT0Touch: (input: T0TouchPayload) =>
    requestClient.post<T0TouchRecord>('/outreach/t0/touches', input),
  listT0Touches: (leadId: string) =>
    requestClient.get<T0TouchRecord[]>('/outreach/t0/touches', { params: { leadId } }),
  // ── 判定复核队列（引擎 P3 J17；requestClient 已解一层 {data}，列表值是 {items,nextCursor}）──
  judgmentReviews: (
    params: { cursor?: string; limit?: number; priority?: number; status?: string } = {},
  ) => requestClient.get<JudgmentReviewTaskPage>('/judgment-reviews', { params }),
  claimJudgmentReview: (reviewId: string) =>
    requestClient.post<{ status: string }>(`/judgment-reviews/${reviewId}/claim`, {}),
  resolveJudgmentReview: (
    reviewId: string,
    input: { verdict: ReviewVerdict; note?: string; criterionOverrides?: Array<{ id: string; score?: number | null; label?: string }> },
  ) =>
    requestClient.post<{ recordId: string; goldenLabelId: string }>(
      `/judgment-reviews/${reviewId}/resolve`,
      input,
    ),
  judgment: (judgmentId: string) => requestClient.get<JudgmentDetail>(`/judgments/${judgmentId}`),
  judgmentStats: (window = 7) =>
    requestClient.get<JudgmentReviewStats>('/judgments/stats', { params: { window } }),
  // ── 度量（ch01 PR-04）：分页端点保留引擎 page 信封（游标/截断）──
  vricSeries: (
    params: { from?: string; granularity?: 'daily' | 'weekly'; limit?: number; to?: string; versions?: 'all' | 'latest' } = {},
  ) => pagedGet<VricBucket>('/metrics/vric', params),
  metricCatalog: () => pagedGet<MetricCatalogItem>('/metrics/catalog'),
  metricObservations: (
    params: { cursor?: string; from?: string; limit?: number; metricId?: string; to?: string } = {},
  ) => pagedGet<MetricObservation>('/metrics/observations', params),
  metricRollups: (
    params: { cursor?: string; from?: string; granularity?: 'daily' | 'weekly'; limit?: number; metricId?: string; to?: string } = {},
  ) => pagedGet<MetricRollup>('/metrics/rollups', params),
  getSourceYieldMetrics: (
    params: { from?: string; granularity?: 'day' | 'week'; limit?: number; providerKey?: string; to?: string } = {},
  ) => pagedGet<SourceYieldBucket>('/metrics/source-yield', params),
  getWeeklyReport: async (params: {
    icpId: string;
    week?: string;
  }): Promise<WeeklyReportSummary> => {
    const response = await baseRequestClient.get<string | Record<string, unknown>>(
      '/reports/weekly',
      {
        headers: { 'Accept-Language': preferences.app.locale },
        params,
        responseType: 'text',
      },
    );
    const headers = ((response as { headers?: Record<string, string> })?.headers ?? {}) as Record<
      string,
      string
    >;
    const headerVal = (name: string): string | undefined =>
      headers[name] ?? headers[name.toLowerCase()];
    const raw = (response as { data?: unknown })?.data;
    const csvText = typeof raw === 'string' ? raw : '';
    const filename =
      parseContentDispositionFilename(headerVal('content-disposition') ?? null) ||
      `weekly-report-${params.week ?? 'current'}-${params.icpId.slice(0, 8)}.csv`;
    const parsedRows = parseWeeklyCsvPreview(csvText);
    const rowsHeader = Number(headerVal('x-report-rows'));
    const toInt = (val: string | undefined): number => {
      const n = Number(val);
      return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
    };
    return {
      reportId: headerVal('x-report-id') ?? null,
      week: headerVal('x-report-week') ?? params.week ?? null,
      rows: Number.isFinite(rowsHeader) && rowsHeader >= 0 ? Math.trunc(rowsHeader) : parsedRows.totalRows,
      withheld: {
        rights: toInt(headerVal('x-report-withheld-rights')),
        sanctions: toInt(headerVal('x-report-withheld-sanctions')),
        quarantined: toInt(headerVal('x-report-withheld-quarantined')),
      },
      filename,
      csvText,
      previewRows: parsedRows.preview,
    };
  },
};

export interface T0CheckPayload {
  leadId: string;
  contactRef?: string | null;
  countryCode?: string | null;
  companyName?: string | null;
  contactName?: string | null;
  nameDerivedPendingReview?: boolean;
  email?: string | null;
  phone?: string | null;
  whatsappUrl?: string | null;
  linkedinUrl?: string | null;
  formUrl?: string | null;
  leadStatus?: string | null;
  sanctionsHold?: boolean;
  publishedNumber?: import('@gain-saas/shared').PublishedNumberActionInput;
}

export interface T0CheckResult {
  countryCode: string;
  jurisdictionPolicy: 'CONSENT_REQUIRED' | 'OPT_OUT' | 'REVIEW_REQUIRED';
  blockedAll: boolean;
  blockCode: 'SUPPRESSED' | 'SANCTIONS_HOLD' | 'DNC_UNAVAILABLE' | null;
  advisoryCode?: 'JURISDICTION_UK_ADVISORY' | 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY' | null;
  complianceTag: string;
  recommendedSequence: Array<'mailto' | 'linkedin' | 'whatsapp' | 'form'>;
  consentStatus: 'OPT_IN' | 'OPT_OUT' | 'UNKNOWN' | 'MISSING';
  suppressionReasons: string[];
  publishedNumberAction?: import('@gain-saas/shared').PublishedNumberActionVerdict;
  channelSuppressions?: {
    email: import('@gain-saas/shared').ChannelSuppressionStatus | null;
    phone: import('@gain-saas/shared').ChannelSuppressionStatus | null;
    whatsapp: import('@gain-saas/shared').ChannelSuppressionStatus | null;
  };
  channels: {
    mailto: { allowed: boolean; reasonCode: string | null };
    linkedin: { allowed: boolean; reasonCode: string | null; mode: 'direct' | 'search'; url: string | null };
    whatsapp: {
      allowed: boolean;
      reasonCode: string | null;
      normalizedPhone: string | null;
      replyOnly?: boolean;
      verifiedConversationId?: string | null;
      verifiedLastInboundAt?: string | null;
    };
    form: { allowed: boolean; reasonCode: string | null; url: string | null };
  };
}

export interface T0TouchPayload {
  actionId?: string;
  leadId: string;
  channel: import('@gain-saas/shared').T0TouchChannel;
  target?: string | null;
  publishedNumber?: import('@gain-saas/shared').PublishedNumberActionInput;
  note?: string | null;
  outcome?: 'OPENED' | 'COPIED' | 'SENT' | 'REPLIED';
}

export interface T0TouchRecord {
  id: string;
  leadId: string;
  channel: import('@gain-saas/shared').T0TouchChannel;
  targetMasked: string | null;
  note: string | null;
  outcome: 'OPENED' | 'COPIED' | 'SENT' | 'REPLIED';
  actorId: string;
  createdAt: string;
}

export interface DraftSource {
  workspaceId: string;
  leadId: string;
  qualifiedLeadId: string;
  qualificationEventId: string;
  buyerCompanyId: string;
  sellerCompanyId: string;
  icpId: string;
  icpVersion: number;
  productIcpVersion?: number;
  productDigest: string;
  productRefs: { offeringId: string; coreDigest: string }[];
  targetMarkets: string[];
  buyerRoles: string[];
  snapshotVersion: number;
  contactRevision: number | null;
  evidenceDigest: string | null;
  ownerMembershipId: string | null;
  validUntil: string;
}

export interface HandoffRecipient {
  kind: 'contact' | 'company_channel';
  contactRef: string;
  contactPointId: string | null;
  email: string;
  name: string;
  title: string;
  nameDerivedPendingReview: boolean;
}

export interface DraftHandoff {
  leadId: string;
  options: { id: string; createdAt: string; icpId: string | null }[];
  selected: {
    deliveryId: string;
    engagementId: string;
    engagementVersion: number;
    qualifiedLeadId: string;
    icpId: string;
    icpVersion: number | null;
    buyerCompanyId: string;
    contactRevision: number | null;
    validUntil: string | null;
    createdAt: string;
    ownerMembershipId: string | null;
    ownerState: 'mine' | 'assigned' | 'unassigned' | 'inactive';
    planStatus: string | null;
    recentDrafts: { id: string; batchId: string; status: string }[];
    missingReason: string | null;
    roles: string[];
  } | null;
  issue: string | null;
  checks: string[];
  candidates: HandoffRecipient[];
  companyName: string;
  countryCode: string;
  sellerCompanyId: string | null;
  products: string[];
  source: DraftSource | null;
  liveValidUntil: string | null;
}

export interface OutreachDraftInput {
  evidenceDraftId?: string;
  origin?: 'delivery' | 'unbound';
  confirmedProductDigest?: string;
  source?: DraftSource;
  deliveryId?: string;
  engagementId?: string;
  contactId?: string;
  contactRef?: string;
  /** 引擎 contact_point id（email 通讯点）；退信回写寻址用。 */
  contactPointId?: string | null;
  recipientEmail: string;
  companyName?: string;
  countryCode?: string;
  subject: string;
  body: string;
  attachments?: import('@gain-saas/shared').T1AttachmentRef[];
}

type OutreachWindowReason = 'non_workday' | 'outside_hours' | 'unknown_timezone';

export interface OutreachDraftView {
  followupTouch?: {
    deliveryId: string;
    engagementId: string;
    delivery: { leadId: string; qualifiedLeadId: string };
  } | null;
  id: string;
  batchId: string;
  contactRef: string;
  contactPointId?: string | null;
  recipientEmail: string;
  companyName?: string | null;
  countryCode?: string | null;
  subject: string;
  body: string;
  status: string;
  /** 派生展示状态（如 DEFERRED）；保持 status 原始值兼容。 */
  displayStatus?: string;
  statusReasonCode?: string | null;
  statusReasonDetail?: string | null;
  statusReasonMeta?: {
    countryCode?: string;
    windowReasonKind?: OutreachWindowReason | 'user_deferred';
    localTime?: string;
    windowRange?: string;
    smtpStatusCode?: number;
  } | null;
  needsHandoffReview?: boolean;
  canForceSendWindow?: boolean;
  canRetrySend?: boolean;
  latestSendId?: string | null;
  latestDeliveryState?: string | null;
  hasApprovedRetry?: boolean;
  sentAt?: string | null;
  attachments?: import('@gain-saas/shared').T1AttachmentRef[];
  approvedBy?: string | null;
  approvedAt?: string | null;
  rejectionReason?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface OutreachEmailView extends OutreachDraftView {
  batchName?: string;
  batchStatus: string;
  batchDraftCount: number;
  canEdit: boolean;
  canDelete: boolean;
  canSelectForSend: boolean;
  canSelectForSubmit?: boolean;
  canReopenBatch?: boolean;
}

export interface OutreachPendingApprovalDraftPreview {
  id: string;
  recipientEmail: string;
  companyName: string | null;
  countryCode: string | null;
  subject: string;
  bodyPreview: string;
}

export interface OutreachPendingApprovalBatchView {
  batchId: string;
  batchName: string;
  approvalId: string;
  expiresAt: string;
  draftCount: number;
  drafts?: OutreachPendingApprovalDraftPreview[];
}

export interface OutreachEmailsListView {
  items: OutreachEmailView[];
  nextCursor?: string | null;
  enterpriseApprovalRequired: boolean;
  counts: {
    all: number;
    pending: number;
    pendingApproval: number;
    deferred: number;
    sent: number;
    failed: number;
  };
  pendingApprovalBatches: OutreachPendingApprovalBatchView[];
  handoffReviewBatchIds: string[];
}

export interface OutreachFooterSettingsView {
  usPostalAddress: string | null;
  usPostalAddressSource: 'manual' | 'engine_auto' | 'global_fallback' | 'missing';
  savedUsPostalAddress: string | null;
  engineAutoAddress: string | null;
  engineAutoField: 'legal_entity_address' | 'company_claim' | null;
  suggestedUsPostalAddress: string | null;
  suggestedUsPostalAddressField:
    | 'legal_entity_review'
    | 'company_claim_unverified'
    | 'company_summary'
    | 'incomplete_address'
    | null;
  hasGlobalUsFallback: boolean;
  frSourceNoticeTemplate: string | null;
  frSourceNoticeSource: 'manual' | 'global_fallback' | 'default';
  hasGlobalFrFallback: boolean;
  frPreviewWithSource: string[];
  frPreviewFallback: string[];
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface UpdateOutreachFooterSettingsPayload {
  usPostalAddress?: string | null;
  resetUsPostalAddressToAuto?: boolean;
  frSourceNoticeTemplate?: string | null;
}

export interface OutreachEmailsPreflightView {
  totalDrafts: number;
  readyCount: number;
  skippedCount: number;
  windowBlockedCount?: number;
  sanctionsBlockedCount?: number;
  enterpriseApprovalRequired: boolean;
  sendEnabled: boolean;
  shadowMode: boolean;
  mailbox: OutreachBatchPreflightView['mailbox'];
  health: OutreachBatchPreflightView['health'];
  footer?: OutreachBatchPreflightView['footer'];
  drafts: Array<
    OutreachBatchPreflightView['drafts'][number] & {
      batchId: string;
      batchStatus: string;
      draftStatus: string;
    }
  >;
}

export interface OutreachEmailsSendSummaryView {
  sent: number;
  failed: number;
  skipped: number;
  deferred: number;
  shadowed: number;
  notAttempted?: number;
  results: Array<{
    batchId: string;
    draftId: string;
    status: 'SENT' | 'FAILED' | 'SKIPPED' | 'DEFERRED' | 'SHADOWED' | 'NOT_ATTEMPTED';
    messageId?: string;
    error?: string;
  }>;
}

export interface OutreachBatchPreflightView {
  batchId: string;
  status: string;
  totalDrafts: number;
  readyCount: number;
  skippedCount: number;
  windowBlockedCount?: number;
  sanctionsBlockedCount?: number;
  enterpriseApprovalRequired: boolean;
  quickConfirmAllowed: boolean;
  sendEnabled: boolean;
  shadowMode: boolean;
  mailbox: {
    ready: boolean;
    source: 'byo' | 'env' | 'sandbox' | 'none';
    address: string | null;
    authMode: string | null;
    error?: string;
  };
  health: {
    ok: boolean;
    error?: string;
  };
  footer?: {
    usPostalAddress: string | null;
    usPostalAddressSource: 'manual' | 'engine_auto' | 'global_fallback' | 'missing';
    suggestedUsPostalAddress: string | null;
    suggestedUsPostalAddressField:
      | 'legal_entity_review'
      | 'company_claim_unverified'
      | 'company_summary'
      | 'incomplete_address'
      | null;
    needsUsPostalAddress: boolean;
    frSourceNoticeCustomized: boolean;
  };
  drafts: Array<{
    draftId: string;
    contactRef: string;
    countryCode: string | null;
    jurisdictionPolicy: string;
    allowed: boolean;
    skipCode?: string;
    skipMessage?: string;
    needsUsPostalAddress?: boolean;
    windowBlocked?: boolean;
    windowReasonKind?: OutreachWindowReason;
    windowLocalTime?: string;
    windowRange?: string;
    windowBlockReason?: string;
    sanctionsCode?: 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED';
    sanctionsMessage?: string;
    advisoryCode?: 'JURISDICTION_UK_ADVISORY' | 'JURISDICTION_COUNTRY_UNKNOWN_ADVISORY';
    advisoryMessage?: string;
    timezoneWarning?: string;
    footerLinesCount: number;
    footerLines?: string[];
  }>;
}

export interface OutreachT1ReadinessView {
  sendEnabled: boolean;
  shadowMode: boolean;
  smtpConfigured: boolean;
  fromDomain: string | null;
}

export interface OutreachBatchAuthorizationView {
  id?: string;
  authorizationId?: string;
  state?: string;
  expiresAt?: string;
  batchId?: string;
}

export interface OutreachSendSummaryView {
  batchId: string;
  status: string;
  sent: number;
  failed: number;
  skipped: number;
  deferred: number;
  shadowed: number;
  results: Array<{
    draftId: string;
    status: 'SENT' | 'FAILED' | 'SKIPPED' | 'DEFERRED' | 'SHADOWED';
    messageId?: string;
    error?: string;
  }>;
}

export interface OutreachBreakerView {
  id: string;
  scope: string;
  scopeRef: string;
  state: 'OPEN' | 'HALF_OPEN' | 'CLOSED' | string;
  reason?: string | null;
  openedAt?: string | null;
  halfOpenAt?: string | null;
  resolvedAt?: string | null;
  updatedAt?: string | null;
}

export interface OutreachHealthEventView {
  id: string;
  scope: string;
  scopeRef: string;
  metric: string;
  value: number;
  threshold: number;
  action: string;
  detectedAt: string;
}

export interface OutreachHealthPanelView {
  breakers: OutreachBreakerView[];
  events: OutreachHealthEventView[];
}

export interface OutreachWarmupChecklistView {
  generatedAt: string;
  windowDays: number;
  thresholds: { inboxPctMin: number; spamPctMax: number };
  domains: Array<{
    domain: string;
    domainState: string;
    mailboxes: Array<{
      address: string;
      state: string;
      warmupStage: string;
      dailyCap: number;
      weeklyCap: number;
      dailySent: number;
      weeklySent: number;
      dailyRemaining: number;
      weeklyRemaining: number;
    }>;
    lastSeedTest: {
      testedAt: string;
      provider: string;
      inboxPct: number | null;
      spamPct: number | null;
      reportRef?: string | null;
    } | null;
    checks: {
      seedFresh: boolean;
      inboxOk: boolean | null;
      spamOk: boolean | null;
      mailboxesOk: boolean;
      ok: boolean;
    };
  }>;
}

export interface OutreachMailboxView {
  id: string;
  address: string;
  displayName: string;
  state: string;
  warmupStage: string;
  dailyCap: number;
  weeklyCap: number;
}

export interface OutreachTemplateView {
  id: string;
  kind: string;
  jurisdiction?: string | null;
  language: string;
  version: number;
  subject?: string | null;
  body: string;
  bodyHash: string;
  state: string;
  legalReviewId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface OutreachLegalReviewView {
  id: string;
  subjectKind: string;
  reviewerKind?: string;
  documentHash: string;
  reviewerName: string;
  reviewerFirm: string;
  reviewedAt: string;
  scope: string;
  verdict: string;
  conditions?: string | null;
  documentRef: string;
}

export interface OutreachDomainDnsCheckView {
  report: import('@gain-saas/shared').DomainDnsReportLike;
  advice: import('@gain-saas/shared').DomainDnsAdviceResult;
  template: string;
}

export interface OutreachT1SequenceView {
  id: string;
  contactRef: string;
  recipientMasked: string;
  recipientReviewStopped?: boolean;
  companyName: string | null;
  countryCode: string;
  subject: string;
  createdAt: string;
  plan: import('@gain-saas/shared').T1FollowUpSequencePlan;
  blockedOtherChannels?: Array<'phone' | 'whatsapp'>;
  channelSuppressions?: {
    email: ChannelSuppressionStatus | null;
    phone: ChannelSuppressionStatus | null;
    whatsapp: ChannelSuppressionStatus | null;
  };
}

export interface OutreachApprovalView {
  id: string;
  batchId: string;
  contentHash: string;
  state: string;
  requestedBy: string;
  decidedBy?: string | null;
  decidedAt?: string | null;
  decisionReason?: string | null;
  expiresAt: string;
  createdAt?: string;
}

export interface OutreachBatchEventView {
  id: string;
  type: string;
  actor: string;
  detail?: unknown;
  createdAt: string;
}

export interface OutreachBatchSummary {
  id: string;
  name: string;
  status: string;
  campaignId?: string | null;
  draftCount: number;
  pendingApproval?: { id: string; expiresAt: string } | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface OutreachBatchDetail {
  id: string;
  name: string;
  status: string;
  campaignId?: string | null;
  contentHash?: string | null;
  drafts: OutreachDraftView[];
  approvals: OutreachApprovalView[];
  events: OutreachBatchEventView[];
  submittedAt?: string | null;
  decidedAt?: string | null;
  queuedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

// ── M2 步 10：商机域（QGO/SAO/Outcome）──────────────────────────────────────
export interface QgoEvidenceItem {
  type: string;
  url?: string;
  retrievedAt?: string;
  support?: string;
}

export interface QgoOutcomeView {
  id: string;
  outcome: string;
  occurredAt: string;
  source: string;
  evidenceRef?: string | null;
  note?: string | null;
  createdAt: string;
}

export interface QgoView {
  id: string;
  leadRef: string;
  canonicalCompanyRef: string;
  icpRef: string | null;
  campaignId: string | null;
  title: string;
  score: number | null;
  evidence: QgoEvidenceItem[];
  nextStep: string;
  state: 'OPEN' | 'CONVERTED' | 'DROPPED' | string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  sao: { id: string; state: string; decidedAt: string; reason: string | null } | null;
  outcomes?: QgoOutcomeView[];
}

export interface PromoteQgoInput {
  leadRef: string;
  evidence: QgoEvidenceItem[];
  nextStep: string;
  campaignId?: string;
}

// ── 判定复核队列（引擎 P3 J17，BFF /judgment-reviews 与 /judgments）────────────
export type ReviewVerdict = 'FIT' | 'NOT_FIT' | 'UNKNOWN';

export interface JudgmentReviewTask {
  id: string;
  judgmentRecordId: string;
  reason: string;
  /** 0=P0 … 3=P3；展示前经 glossaryStatus('reviewPriority', String(priority))。 */
  priority: number;
  status: string;
  dueAt: string | null;
  verdictAtJudge: string;
  companyName: string | null;
}

export interface JudgmentReviewTaskPage {
  items: JudgmentReviewTask[];
  nextCursor: string | null;
}

export interface JudgmentCriterionEvidence {
  kind: string;
  url: string;
  span: string;
  fetched_at?: string;
}

export interface JudgmentCriterion {
  id: string;
  applicable: boolean;
  score: number | null;
  label: string;
  evidence: JudgmentCriterionEvidence[];
  rationale: string;
}

/** 单条判定明细（引擎 getJudgment：criteria/verdict/model/failureCode）。 */
export interface JudgmentDetail {
  id: string;
  verdict: string;
  criteria: JudgmentCriterion[];
  canonicalCompanyId: string;
  modelRequested: string | null;
  failureCode: string | null;
  createdAt: string;
}

export interface JudgmentReviewStats {
  windowDays: number;
  byStatus: Record<string, number>;
  byReason: Record<string, number>;
  byPriority: Record<string, number>;
  overturn: { resolved: number; overturned: number; rate: number | null };
}

// ── 度量（引擎 ch01 PR-04：catalog / observations / rollups / vric）────────────
/** 一桶一侧的口径值（STRICT=T0-001 / PLUS=T0-002）。 */
export interface VricValue {
  metricVersion: number;
  numerator: number;
  denominator: number | null;
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  sampleN: number | null;
  refreshedAt: string;
  coveredCompanyCount?: null | number;
}

/** VRIC 成对桶：同一 bucket + stratum 下 STRICT/PLUS 并排；缺哪侧哪侧为 null。 */
export interface VricBucket {
  actionReview?: null | {
    status: 'PENDING';
    eligible: null;
    held: number;
    missingRole: number;
    missingBasis: number;
    pendingChecks: number;
  };
  bucket: string;
  stratumKey: string;
  strict: VricValue | null;
  plus: VricValue | null;
}

export interface MetricCatalogItem {
  metricId: string;
  version: number;
  name: string;
  tier: string;
  unit: string;
  status: string;
  owner: string;
  effectiveFrom: string;
  definition: string;
}

export interface MetricObservation {
  id: string;
  metricId: string;
  metricVersion: number;
  stratum: unknown;
  windowStart: string;
  windowEnd: string;
  numerator: number;
  denominator: number | null;
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  sampleN: number | null;
  computedAt: string;
}

export interface MetricRollup {
  bucket: string;
  metricId: string;
  metricVersion: number;
  stratum: unknown;
  stratumKey: string;
  numerator: number;
  denominator: number | null;
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  sampleN: number | null;
  refreshedAt: string;
}

export interface CompanySignalItem {
  id: string;
  providerKey: 'rss' | 'changedetection' | string;
  signalKind: 'rss_item' | 'page_change' | string;
  sourceUrl: string;
  title: string;
  excerpt: string | null;
  observedAt: string;
}

export interface CompanyLegalLink {
  id: string;
  companyId: string;
  legalEntityId: string;
  confidence: number;
  matchMethod: 'deterministic' | 'probabilistic' | string;
  matchRule: string;
  status: 'auto' | 'review' | 'rejected' | string;
  evidence: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  legalEntity: {
    id: string;
    scheme: string;
    value: string;
    country: string;
    name: string;
    address: string | null;
    status: string;
    sourceProvider: string;
  };
}

export interface RecomputeCompanyUnderstandingInput {
  documentIds?: string[];
  force?: boolean;
}

export interface RecomputeCompanyUnderstandingResult {
  companyId: string;
  status: string;
  documentsScanned: number;
  draftsCreated: number;
  profileDraftsCreated: number;
}

export interface RejudgeIcpInput {
  attemptId?: string;
  maxCompanies?: number;
  batchSize?: number;
  refreshCorroboration?: boolean;
  refreshWebsiteProfile?: boolean;
  includeFresh?: boolean;
  companyIds?: string[];
}

export interface RejudgeIcpResult {
  rejudgeId: string;
  icpId: string;
  status: 'ACCEPTED' | string;
  candidateCount: number;
  batchCount: number;
  estimatedCostMicros: string;
  refreshCorroboration: boolean;
  refreshWebsiteProfile: boolean;
}

export interface SourceYieldBucket {
  bucket: string;
  providerKey: string;
  recordCount: number;
  newQualifiedCount: number;
  costMicrousd: number;
  costPerNewQualifiedUsd: number | null;
  manualAdoptedCount?: null | number;
}

export interface WeeklyReportPreviewRow {
  companyName: string;
  domain: string;
  country: string;
  score: string;
}

export interface WeeklyReportSummary {
  reportId: string | null;
  week: string | null;
  rows: number;
  withheld: {
    rights: number;
    sanctions: number;
    quarantined: number;
  };
  filename: string;
  csvText: string;
  previewRows: WeeklyReportPreviewRow[];
}

function unquoteFormulaCell(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("'") && trimmed.length > 1 && /^[=+\-@]/.test(trimmed.slice(1))
    ? trimmed.slice(1)
    : trimmed;
}

/** 轻量 RFC 4180 CSV 解析：仅用于提取周报前 5 条展示摘要，绝不裸抛异常。 */
function parseWeeklyCsvPreview(raw: string): {
  totalRows: number;
  preview: WeeklyReportPreviewRow[];
} {
  const text = raw.replace(/^\uFEFF/, '');
  if (!text.trim()) return { totalRows: 0, preview: [] };
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }
  if (rows.length <= 1) return { totalRows: 0, preview: [] };
  const headers = rows[0]!.map((h) => h.trim());
  const idxOf = (candidates: string[], fallback: number): number => {
    const found = headers.findIndex((h) => candidates.includes(h));
    return found >= 0 ? found : fallback;
  };
  const nameIdx = idxOf(['公司名', 'Company', 'company'], 0);
  const domainIdx = idxOf(['域名', 'Domain', 'domain'], 1);
  const countryIdx = idxOf(['国家', 'Country', 'country'], 2);
  const scoreIdx = idxOf(['总分', 'Score', 'score'], 17);
  const dataRows = rows.slice(1);
  const preview: WeeklyReportPreviewRow[] = dataRows.slice(0, 5).map((cols) => ({
    companyName: unquoteFormulaCell(cols[nameIdx] ?? '') || '—',
    domain: unquoteFormulaCell(cols[domainIdx] ?? '') || '—',
    country: unquoteFormulaCell(cols[countryIdx] ?? '') || '—',
    score: unquoteFormulaCell(cols[scoreIdx] ?? '') || '—',
  }));
  return { totalRows: dataRows.length, preview };
}

/** 引擎分页信封 `{data, page:{next_cursor,has_more}}`（requestClient 只解 data，会丢 page）。 */
export interface PagedResult<T> {
  data: T[];
  page?: { next_cursor?: string | null; has_more?: boolean };
}

function parseContentDispositionFilename(disposition: string | null): string | null {
  if (!disposition) return null;
  const utf8Match = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(disposition);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
      const clean = decoded.split(/[\\/]/).pop()?.trim();
      if (clean) return clean;
    } catch {
      // fall back to filename=
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(disposition);
  if (quotedMatch?.[1]) {
    const clean = quotedMatch[1].split(/[\\/]/).pop()?.trim();
    if (clean) return clean;
  }
  const bareMatch = /filename\s*=\s*([^;]+)/i.exec(disposition);
  if (bareMatch?.[1]) {
    const clean = bareMatch[1].trim().replace(/^["']|["']$/g, '').split(/[\\/]/).pop()?.trim();
    if (clean) return clean;
  }
  return null;
}

/**
 * 分页只读端点的原样信封：用 baseRequestClient 保留 `page`（游标/截断标记）。
 * 返回 `response.data`——即 BFF 透传的引擎信封本体。
 */
async function pagedGet<T>(
  url: string,
  params: Record<string, unknown> = {},
): Promise<PagedResult<T>> {
  const response = await baseRequestClient.get<unknown>(url, {
    headers: { 'Accept-Language': preferences.app.locale },
    params,
  });
  const raw = (response as { data?: unknown })?.data;
  const body = (
    raw &&
    typeof raw === 'object' &&
    !('page' in raw) &&
    'data' in raw &&
    (raw as { data?: unknown }).data &&
    !Array.isArray((raw as { data?: unknown }).data) &&
    typeof (raw as { data?: unknown }).data === 'object'
      ? (raw as { data: PagedResult<T> }).data
      : raw
  ) as PagedResult<T> | undefined;
  return {
    data: Array.isArray(body?.data) ? body.data : [],
    ...(body?.page ? { page: body.page } : {}),
  };
}

export type QgoOutcomeValue =
  | 'REPLIED'
  | 'MEETING_BOOKED'
  | 'QUOTE_SENT'
  | 'WON'
  | 'LOST'
  | 'NO_RESPONSE'
  | 'DISQUALIFIED';

/** 人工提交一版严格符合 campaignPlanV0Schema 的战役计划草稿（自 campaign-revisions.ts 收归）。 */
export function createCampaignRevision(
  campaignId: string,
  plan: ManualCampaignRevisionInput,
): Promise<CampaignRevisionView> {
  return gainosApi.createCampaignRevision(campaignId, plan);
}

/** 引擎/合同错误信息提取(三层文案优先:发生了什么/为什么/怎么办;code 供技术详情折叠) */
export function failureText(error: unknown): {
  title: string;
  why: string | undefined;
  next: string | undefined;
  code?: string;
} {
  const payload = (error as { response?: { data?: { error?: { code?: string; userCopy?: { title?: string; why?: string; next?: string } }; meta?: { engineCode?: string } } } })?.response?.data;
  const detail = payload?.error;
  const code = detail?.code ?? payload?.meta?.engineCode;
  if (detail?.userCopy?.title) {
    return { title: detail.userCopy.title, why: detail.userCopy.why, next: detail.userCopy.next, code };
  }
  // 服务端没给三层文案（网关 502、断网、引擎透传的裸报错）：按状态码给本语言的说明，
  // 不把英文原文当标题；原文只留在技术详情里。
  const copy = httpFailureCopy(error);
  return {
    title: copy.title,
    why: undefined,
    next: copy.next,
    code: code ?? httpFailureTechText(error),
  };
}
