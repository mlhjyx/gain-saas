import { z } from 'zod';
import type { CampaignDetail, CampaignPlan, PlanDraftInput } from '@/domains/settings/campaign';
import { uuidValidator } from '@/utils/id';
/**
 * 团队与基建（/settings/*）业务域 API 客户端（仅 Admin！100% 对齐 apps/server 真实源码）。
 *
 * 5 个子区与后端控制器源码对照：
 *  1. team（/settings/team）：
 *     - apps/server/src/tenant/members.controller.ts:21-126（GET /api/members、PATCH /api/members/:membershipId）
 *     - apps/server/src/tenant/employees.controller.ts:127-231（GET/POST /api/employees & :id/{cancel,resend,pause,resume,assign}）
 *     - apps/server/src/tenant/workspaces.controller.ts:47-100（PATCH /api/workspaces/:workspaceId）
 *  2. channels（/settings/channels）：
 *     - apps/server/src/channels/whatsapp/personal-whatsapp.controller.ts:12-66（WA 扫码/状态/重扫/登出/断连）
 *     - apps/server/src/channels/accounts/channel-accounts.controller.ts:91-136（渠道账号两阶段解绑 disable + DELETE）
 *     - apps/server/src/outreach/outreach-mailbox.controller.ts:75-139（发信箱 CRUD / 凭据 / 测试连接 / 用量）
 *     - apps/server/src/outreach/outreach-oauth.controller.ts:25-48（Google / M365 OAuth 启动与回调）
 *     - apps/server/src/outreach/outreach-domain.controller.ts:34-62（发信域列表与实时 DNS 核验）
 *     - apps/server/src/outreach/outreach-warmup.controller.ts:12-16 & outreach-seed-test.controller.ts:36-52
 *  3. compliance（/settings/compliance）：
 *     - apps/server/src/outreach/outreach-health.controller.ts:28-64（发信健康度与熔断评估/恢复/关闭）
 *     - apps/server/src/outreach/outreach-t1.controller.ts:48-59（T1 就绪总开关与 DNS 体检）
 *     - apps/server/src/bff/routes.ts:157-160（工作空间 DNC 禁联列表/新增/撤销/渠道检查）
 *     - apps/server/src/outreach/outreach-templates.controller.ts:48-133（法审记录与模板版本/提交/审批/激活/退役）
 *     - apps/server/src/outreach/outreach.controller.ts:95-156（页脚配置、联系人同意台账、合规资格检查）
 *     - apps/server/src/outreach/outreach-calls.controller.ts:62-99（DE 电话推定同意依据与拨号台账）
 *  4. strategies（/settings/strategies）：
 *     - apps/server/src/outreach/outreach-t1.controller.ts:61-73（2–4 轮跟进序列读写）
 *     - apps/server/src/outreach/outreach-experiments.controller.ts:38-83（外联实验与 holdout 读写/启停/分配）
 *     - apps/server/src/campaign/campaign.controller.ts:42-170 & campaign-plan.controller.ts:24-52（发信策略与活动审批流）
 *  5. audit（/settings/audit）：
 *     - apps/server/src/tenant/audit.controller.ts:48-108（GET /api/audit 脱敏可读审计日志游标分页）
 */

import { ApiError, LONG_TASK_TIMEOUT_MS, httpDelete, httpGet, httpPatch, httpPost, httpRequest } from '../http';
import type { EmployeeDirectoryData, CreateEmployeeInput } from './restricted';
import type { OutreachHealthPanelData } from './workspace';

const enc = encodeURIComponent;
const HEX64_RE = /^[0-9a-f]{64}$/;

const assertUuid = uuidValidator(field => new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: `${field} 必须是有效 UUID` }));
function assertStatusVersion(v: string): string {
  const t = v.trim();
  if (!HEX64_RE.test(t)) throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'statusVersion 必须是 64 位十六进制哈希' });
  return t;
}
function assertPositiveVersion(v: number): number {
  if (!Number.isSafeInteger(v) || v < 1) throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'expectedResourceVersion 必须是正整数' });
  return v;
}

// ── 1. 团队成员子区（team）与唯一管理员自锁保护 ──

export interface TeamMemberItem {
  id: string; email: string; role: 'admin' | 'member' | string; joinedAt: string;
}
export interface TeamMembersResponse {
  members: TeamMemberItem[]; invitations: unknown[]; canChangeRoles: boolean;
}
export type MemberModifyAction = 'demote' | 'pause' | 'remove' | 'promote' | 'resume';
export interface MemberGuardTarget {
  id: string; role?: string | null; position?: string | null; status?: string | null; isOwner?: boolean;
}
export interface MemberModifyGuardResult {
  allowed: boolean;
  reason?: 'SELF_PAUSE' | 'STATUS_UNAVAILABLE' | 'OWNER_PROTECTED' | 'SOLE_ADMIN_SELF_LOCK' | 'LAST_ADMIN_PROTECTED';
}

function isActiveAdminMember(m: MemberGuardTarget): boolean {
  if (m.status?.toLowerCase() !== 'active') return false;
  const role = (m.role ?? '').toLowerCase();
  const pos = (m.position ?? '').toLowerCase();
  return role === 'admin' || pos === 'admin' || pos === 'owner' || Boolean(m.isOwner);
}

/**
 * 唯一管理员自锁保护辅助函数（前端置灰/防呆，与后端 LAST_ADMIN 409 保持双保险）：
 * - 企业主账号不可降级/停用/移除；
 * - 若目标为工作空间唯一可用管理员，严禁降级、停用或移除（防自锁失去全部管理入口）。
 */
export function canModifyMember(
  target: MemberGuardTarget,
  allMembers: ReadonlyArray<MemberGuardTarget>,
  action: MemberModifyAction = 'demote',
  currentActorMembershipId?: string,
): MemberModifyGuardResult {
  if (action === 'pause' && currentActorMembershipId && currentActorMembershipId === target.id) {
    return { allowed: false, reason: 'SELF_PAUSE' };
  }
  const reducesAdminPool = action === 'demote' || action === 'pause' || action === 'remove';
  if (!reducesAdminPool) return { allowed: true };
  if (target.isOwner || (target.position ?? '').toLowerCase() === 'owner') {
    return { allowed: false, reason: 'OWNER_PROTECTED' };
  }
  if (isActiveAdminMember(target)) {
    const otherAdmins = allMembers.filter((m) => m.id !== target.id && isActiveAdminMember(m));
    if (otherAdmins.length === 0) {
      return {
        allowed: false,
        reason: currentActorMembershipId && currentActorMembershipId === target.id
          ? 'SOLE_ADMIN_SELF_LOCK'
          : 'LAST_ADMIN_PROTECTED',
      };
    }
  }
  return { allowed: true };
}

export const listTeamMembers = (signal?: AbortSignal) =>
  httpGet<TeamMembersResponse>('/members', { noStore: true, signal });
/** 仅旧空间（canChangeRoles=true）可用；企业空间请通过员工岗位分配维护。 */
export const changeTeamMemberRole = (membershipId: string, role: 'admin' | 'member') =>
  httpPatch<{ id: string; role: 'admin' | 'member' }>(`/members/${enc(assertUuid(membershipId, 'membershipId'))}`, { role }, { noStore: true });

export const listTeamEmployees = (signal?: AbortSignal) =>
  httpGet<EmployeeDirectoryData>('/employees', { noStore: true, signal });
export const createTeamEmployee = (payload: CreateEmployeeInput) =>
  httpPost<{ id: string; notification: string }>('/employees', { ...payload, requestId: assertUuid(payload.requestId, 'requestId') }, { requiredReceiptId: 'id', noStore: true });
export const resendTeamEmployeeActivation = (id: string, requestId: string) =>
  httpPost<{ id: string; notification: string }>(`/employees/${enc(assertUuid(id, 'id'))}/resend`, { requestId: assertUuid(requestId, 'requestId') }, { requiredReceiptId: 'id', noStore: true });
export const cancelTeamEmployee = (id: string, requestId: string) =>
  httpPost<{ id: string; notification: string }>(`/employees/${enc(assertUuid(id, 'id'))}/cancel`, { requestId: assertUuid(requestId, 'requestId') }, { requiredReceiptId: 'id', noStore: true });
export const pauseTeamEmployee = (id: string, payload: { requestId: string; reason: string; statusVersion: string }) =>
  httpPost<{ id: string; notification: string }>(`/employees/${enc(assertUuid(id, 'id'))}/pause`, { ...payload, requestId: assertUuid(payload.requestId, 'requestId'), statusVersion: assertStatusVersion(payload.statusVersion) }, { requiredReceiptId: 'id', noStore: true });
export const resumeTeamEmployee = (id: string, payload: { requestId: string; reason: string; statusVersion: string }) =>
  httpPost<{ id: string; notification: string }>(`/employees/${enc(assertUuid(id, 'id'))}/resume`, { ...payload, requestId: assertUuid(payload.requestId, 'requestId'), statusVersion: assertStatusVersion(payload.statusVersion) }, { requiredReceiptId: 'id', noStore: true });
export const assignTeamEmployee = (id: string, payload: { requestId: string; name: string; position: 'sales' | 'supervisor' | 'admin'; reason: string; statusVersion: string }) =>
  httpPost<{ id: string; notification: string }>(`/employees/${enc(assertUuid(id, 'id'))}/assign`, { ...payload, requestId: assertUuid(payload.requestId, 'requestId'), statusVersion: assertStatusVersion(payload.statusVersion) }, { requiredReceiptId: 'id', noStore: true });
export const renameWorkspace = (workspaceId: string, name: string) =>
  httpPatch<{ id: string; name: string }>(`/workspaces/${enc(workspaceId)}`, { name }, { noStore: true });

// ── 2. 渠道与发信邮箱子区（channels：WA 扫码/两阶段解绑、邮箱 CRUD/OAuth/DNS/预热） ──

export type MailboxWarmupStage = 'W1' | 'W2' | 'W3' | 'MATURE';
export const syncChannelAccounts = () =>
  httpPost<{ checked: number; changed: number; unverifiedAccountIds: string[] }>(
    '/channels/accounts/sync', {}, { noStore: true },
  );

export type MailboxState = 'ACTIVE' | 'PAUSED' | 'RETIRED';
export type MailboxAuthMode = 'password' | 'oauth_google' | 'oauth_m365';
export type MailboxOAuthProvider = 'google' | 'm365';

export interface MailboxSync {
  lastPolledAt?: string | null; error?: string | null;
  hasMore?: boolean; repairAt?: string | null; backoffUntil?: string | null;
}

export interface OutreachMailboxView {
  id: string; address: string; displayName: string; provider?: string | null;
  authMode?: MailboxAuthMode | string; warmupStage: MailboxWarmupStage | string;
  dailyCap: number; weeklyCap: number; timezone?: string | null; state: MailboxState | string;
  sentSync?: (MailboxSync & { folder?: string | null }) | null; inboxSync?: MailboxSync | null;
  hasCredentials?: boolean; lastVerifiedAt?: string | null; lastVerifyStatus?: string | null;
  credentialsConfigured?: boolean; oauthConnected?: boolean;
  lastTestedAt?: string | null; lastTestOk?: boolean | null;
  createdAt?: string; updatedAt?: string;
  [key: string]: unknown;
}
export interface CreateMailboxInput {
  address: string; displayName: string; provider?: string; warmupStage?: MailboxWarmupStage;
  dailyCap?: number; weeklyCap?: number; timezone?: string; state?: MailboxState;
}
export interface ConfigureMailboxCredentialsInput {
  authMode?: MailboxAuthMode; smtpHost: string; smtpPort: number; smtpSecure?: boolean;
  imapHost?: string | null; imapPort?: number | null; imapSecure?: boolean; imapMailbox?: string;
  username?: string; password?: string; imapUsername?: string; imapPassword?: string;
  oauthAccessToken?: string; oauthRefreshToken?: string; oauthTokenExpiresAt?: string;
}
interface MailboxUsage {
  mailbox: OutreachMailboxView | null;
  usage: { dailySent: number; weeklySent: number } | null;
  warmupCaps: { daily: number; weekly: number } | null;
}

interface MailboxCheck { ok: boolean; error?: string; skipped?: boolean }
export interface MailboxTestResult {
  ready?: boolean; smtp?: MailboxCheck; imap?: MailboxCheck; verifiedAt?: string;
  ok?: boolean; success?: boolean;
}

export function mailboxTestPassed(res: MailboxTestResult): boolean {
  return typeof res.ready === 'boolean' ? res.ready : (res.ok === true || res.success === true);
}

const dnsKeys = ['spf', 'dkim', 'dmarc', 'mx'] as const;
type DnsKey = typeof dnsKeys[number];
interface DnsReport {
  domain?: string; ready?: boolean; ok?: Partial<Record<DnsKey, boolean>>;
}
interface DnsSnapshot {
  dnsReady?: boolean; dnsReport?: DnsReport | null; dnsVerifiedAt?: string | null;
  spfValid?: boolean; dkimValid?: boolean; dmarcValid?: boolean; mxValid?: boolean;
  lastCheckedAt?: string | null;
}
export interface SenderDomainView extends DnsSnapshot {
  id: string; domain: string;
}
interface DnsCheckResult extends DnsSnapshot {
  domain?: SenderDomainView | string; report?: DnsReport;
  advice?: { ready?: boolean; score?: number; items?: Array<{ key: DnsKey; ok: boolean }> } | null;
  template?: string;
}

// The list carries a stored snapshot. A fresh check wraps the updated row and report.
export function parseDomainDns(result: DnsCheckResult) {
  const row = typeof result.domain === 'object' && result.domain ? result.domain : result;
  const report = result.report ?? row.dnsReport;
  const checks = dnsKeys.map(key => ({
    name: key.toUpperCase(),
    passed: report?.ok?.[key] ?? row[`${key}Valid`] ?? result.advice?.items?.find(item => item.key === key)?.ok,
  }));
  const ready = report?.ready ?? row.dnsReady ?? result.advice?.ready;
  return {
    domain: report?.domain ?? (typeof result.domain === 'string' ? result.domain : result.domain?.domain),
    checkedAt: row.dnsVerifiedAt ?? row.lastCheckedAt,
    ready: checks.some(check => check.passed === false) ? false
      : ready ?? (checks.every(check => check.passed === true) ? true : undefined),
    checks,
    template: result.template,
  };
}

export const createWhatsappAccount = (displayName?: string) =>
  httpPost<Record<string, unknown>>('/channels/whatsapp/accounts', displayName ? { displayName } : {}, { noStore: true });
export const requestWhatsappQr = (accountId: string) =>
  httpPost<{ accountId: string; status: string; generation: number; expiresAt?: string }>(`/channels/accounts/${enc(accountId)}/qr`, {}, { noStore: true });
export const readWhatsappQr = (accountId: string, signal?: AbortSignal) =>
  httpGet<{ accountId?: string; status: string; qrDataUrl?: string | null; expiresAt?: string | null; generation?: number }>(`/channels/accounts/${enc(accountId)}/qr`, { noStore: true, signal });
export const getWhatsappDeviceStatus = (accountId: string, signal?: AbortSignal) =>
  httpGet<Record<string, unknown>>(`/channels/accounts/${enc(accountId)}/device`, { noStore: true, signal });
export const rescanWhatsappAccount = (accountId: string) =>
  httpPost<Record<string, unknown>>(`/channels/accounts/${enc(accountId)}/rescan`, {}, { noStore: true });
export const logoutWhatsappAccount = (accountId: string) =>
  httpPost<Record<string, unknown>>(`/channels/accounts/${enc(accountId)}/logout`, {}, { noStore: true });
export const disconnectWhatsappAccount = (accountId: string) =>
  httpPost<Record<string, unknown>>(`/channels/accounts/${enc(accountId)}/disconnect`, {}, { noStore: true });
/** 两阶段解绑第 1 步（WA 与社媒账号共用）：停用渠道账号。 */
export const disableChannelAccount = (accountId: string, expectedResourceVersion: number, idempotencyKey?: string) =>
  httpPost<Record<string, unknown>>(`/channels/accounts/${enc(accountId)}/disable`, { expectedResourceVersion: assertPositiveVersion(expectedResourceVersion) }, { idempotencyKey, noStore: true });
/** 两阶段解绑第 2 步（WA 与社媒账号共用）：执行解绑（可能返 202 unbindPending=true）。 */
export const unbindChannelAccount = (accountId: string, expectedResourceVersion: number, idempotencyKey?: string) =>
  httpRequest<Record<string, unknown>>(`/channels/accounts/${enc(accountId)}`, { method: 'DELETE', body: { expectedResourceVersion: assertPositiveVersion(expectedResourceVersion) }, idempotencyKey, noStore: true });

export const listMailboxes = (signal?: AbortSignal) =>
  httpGet<OutreachMailboxView[]>('/outreach/mailboxes', { noStore: true, signal });
export const getMailboxUsage = (signal?: AbortSignal) =>
  httpGet<MailboxUsage>('/outreach/mailboxes/usage', { noStore: true, signal });
export const createMailbox = (payload: CreateMailboxInput) =>
  httpPost<OutreachMailboxView>('/outreach/mailboxes', payload, { noStore: true });
export const updateMailbox = (mailboxId: string, payload: Partial<CreateMailboxInput>) =>
  httpPatch<OutreachMailboxView>(`/outreach/mailboxes/${enc(mailboxId)}`, payload, { noStore: true });
export const configureMailboxCredentials = (mailboxId: string, payload: ConfigureMailboxCredentialsInput) =>
  httpPost<OutreachMailboxView>(`/outreach/mailboxes/${enc(mailboxId)}/credentials`, payload, { noStore: true });
export const testMailboxConnection = (mailboxId: string) =>
  httpPost<MailboxTestResult>(`/outreach/mailboxes/${enc(mailboxId)}/test-connection`, {}, { noStore: true });
export const deleteMailbox = (mailboxId: string) =>
  httpDelete<Record<string, unknown>>(`/outreach/mailboxes/${enc(mailboxId)}`, { noStore: true });
/** 启动 Google Workspace / Microsoft 365 OAuth 授权（后端 provider 为 'google' | 'm365'）。 */
export const startMailboxOAuth = (mailboxId: string, provider: MailboxOAuthProvider) =>
  httpPost<{ authorizeUrl: string; state?: string; expiresAt?: string }>(`/outreach/mailboxes/${enc(mailboxId)}/oauth/${enc(provider)}/start`, {}, { noStore: true });
export const completeMailboxOAuthCallback = (provider: MailboxOAuthProvider, params: { code?: string; state?: string; error?: string }) =>
  httpGet<Record<string, unknown>>(`/outreach/oauth/${enc(provider)}/callback`, { params, noStore: true });
export const listSenderDomains = (signal?: AbortSignal) =>
  httpGet<SenderDomainView[]>('/outreach/domains', { noStore: true, signal });
export const verifySenderDomainDns = (domainId: string, dkimSelector?: string) =>
  httpPost<DnsCheckResult>(`/outreach/domains/${enc(domainId)}/verify-dns`, dkimSelector ? { dkimSelector } : {}, { noStore: true });
export const checkT1DomainDns = (domain: string, dkimSelector?: string) =>
  httpPost<DnsCheckResult>('/outreach/t1/dns-check', { domain, ...(dkimSelector ? { dkimSelector } : {}) }, { noStore: true });
export const getWarmupChecklist = (signal?: AbortSignal) =>
  httpGet<Record<string, unknown>>('/outreach/warmup/checklist', { noStore: true, signal });
export const listSeedTests = (domain?: string, signal?: AbortSignal) =>
  httpGet<Array<Record<string, unknown>>>('/outreach/seed-tests', { params: domain ? { domain } : undefined, noStore: true, signal });
export const recordSeedTest = (payload: Record<string, unknown>) =>
  httpPost<Record<string, unknown>>('/outreach/seed-tests', payload, { noStore: true });

// ── 3. 合规与熔断子区（compliance：总开关/熔断、DNC 黑名单、法审模板、页脚与同意台账） ──

export interface OutreachTemplateItem {
  id: string; kind: 'email_first' | 'email_followup' | 'email_footer' | 'phone_script' | 'consent_wording' | string;
  jurisdiction?: string; language: string; subject?: string | null; body: string;
  state: 'DRAFT' | 'IN_REVIEW' | 'APPROVED' | 'ACTIVE' | 'RETIRED' | string;
  version?: number; legalReviewId?: string | null; contentHash?: string;
  createdAt?: string; updatedAt?: string;
}
export interface OutreachFooterSettings {
  usPostalAddress: string | null; frSourceNoticeTemplate: string | null;
  effectiveUsPostalAddress?: string | null;
  [key: string]: unknown;
}

export const getOutreachHealth = (signal?: AbortSignal) =>
  httpGet<OutreachHealthPanelData>('/outreach/health', { noStore: true, signal });
export const evaluateOutreachHealth = () =>
  httpPost<Record<string, unknown>>('/outreach/health/evaluate', {}, { noStore: true });
export const recoverOutreachBreaker = (scope: string, scopeRef: string, reason: string) =>
  httpPost<Record<string, unknown>>(`/outreach/health/${enc(scope)}/${enc(scopeRef)}/recover`, { reason }, { noStore: true });
export const closeOutreachBreaker = (scope: string, scopeRef: string, reason: string) =>
  httpPost<Record<string, unknown>>(`/outreach/health/${enc(scope)}/${enc(scopeRef)}/close`, { reason }, { noStore: true });
export const getOutreachT1Readiness = (signal?: AbortSignal) =>
  httpGet<Record<string, unknown>>('/outreach/t1/readiness', { noStore: true, signal });

export const listWorkspaceDncSuppressions = (params: { type?: string; cursor?: string; limit?: number } = {}, signal?: AbortSignal) =>
  httpGet<Record<string, unknown>>('/outreach/dnc/workspace/suppressions', { params, noStore: true, signal });
export const suppressWorkspaceDnc = (payload: Record<string, unknown>) =>
  httpPost<Record<string, unknown>>('/outreach/dnc/workspace/suppress', payload, { noStore: true });
export const revokeWorkspaceDnc = (payload: Record<string, unknown>) =>
  httpPost<Record<string, unknown>>('/outreach/dnc/workspace/revoke', payload, { noStore: true });
export const checkWorkspaceDncChannels = (
  payload: Record<string, unknown>,
  dncEmailCheckId?: string,
) =>
  httpPost<Record<string, unknown>>('/outreach/dnc/workspace/check-channels', payload, {
    dncEmailCheckId,
    noStore: true,
  });

export const getOutreachFooterSettings = (signal?: AbortSignal) =>
  httpGet<OutreachFooterSettings>('/outreach/footer-settings', { noStore: true, signal });
export const updateOutreachFooterSettings = (payload: {
  usPostalAddress?: string | null; resetUsPostalAddressToAuto?: boolean; frSourceNoticeTemplate?: string | null;
}) => httpPatch<OutreachFooterSettings>('/outreach/footer-settings', payload, { noStore: true });

export const listOutreachTemplates = (params: { kind?: string; state?: string } = {}, signal?: AbortSignal) =>
  httpGet<OutreachTemplateItem[]>('/outreach/templates', { params, noStore: true, signal });
export const createOutreachTemplate = (payload: {
  kind: 'email_first' | 'email_followup' | 'email_footer' | 'phone_script' | 'consent_wording';
  jurisdiction?: string; language: string; subject?: string; body: string;
}) => httpPost<OutreachTemplateItem>('/outreach/templates', payload, { noStore: true });
export const submitOutreachTemplateReview = (templateId: string) =>
  httpPost<OutreachTemplateItem>(`/outreach/templates/${enc(templateId)}/submit-review`, {}, { noStore: true });
export const approveOutreachTemplate = (templateId: string, legalReviewId: string) =>
  httpPost<OutreachTemplateItem>(`/outreach/templates/${enc(templateId)}/approve`, { legalReviewId: assertUuid(legalReviewId, 'legalReviewId') }, { noStore: true });
export const activateOutreachTemplate = (templateId: string) =>
  httpPost<OutreachTemplateItem>(`/outreach/templates/${enc(templateId)}/activate`, {}, { noStore: true });
export const retireOutreachTemplate = (templateId: string) =>
  httpPost<OutreachTemplateItem>(`/outreach/templates/${enc(templateId)}/retire`, {}, { noStore: true });
export const listLegalReviews = (subjectKind?: string, signal?: AbortSignal) =>
  httpGet<Array<Record<string, unknown>>>('/outreach/legal-reviews', { params: subjectKind ? { subjectKind } : undefined, noStore: true, signal });
export const createLegalReview = (payload: Record<string, unknown>) =>
  httpPost<Record<string, unknown>>('/outreach/legal-reviews', payload, { noStore: true });
export const recordContactConsent = (payload: { contactRef: string; status: 'OPT_IN' | 'OPT_OUT' | 'UNKNOWN'; source: string; lawfulBasis: string; evidence?: unknown }) =>
  httpPost<Record<string, unknown>>('/outreach/consents', { ...payload, contactRef: assertUuid(payload.contactRef, 'contactRef') }, { noStore: true });
export const getContactConsent = (contactRef: string, signal?: AbortSignal) =>
  httpGet<Record<string, unknown>>(`/outreach/consents/${enc(assertUuid(contactRef, 'contactRef'))}`, { noStore: true, signal });
export const listCallBases = (contactRef?: string, signal?: AbortSignal) =>
  httpGet<Array<Record<string, unknown>>>('/outreach/call-bases', { params: contactRef ? { contactRef } : undefined, noStore: true, signal });
export const createCallBase = (payload: Record<string, unknown>) =>
  httpPost<Record<string, unknown>>('/outreach/call-bases', payload, { noStore: true });

// ── 4. 策略与发信节奏子区（strategies：跟进序列、实验/holdout、活动策略与审批） ──

export interface SavedSequence {
  id: string;
  contactRef: string;
  recipientMasked: string;
  recipientReviewStopped?: boolean;
  companyName: string | null;
  countryCode: string;
  subject: string;
  createdAt: string;
  plan: import('../../../../../packages/shared/src/outreach-t1').T1FollowUpSequencePlan;
}

export const listT1Sequences = (signal?: AbortSignal) =>
  httpGet<SavedSequence[]>('/outreach/t1/sequences', { noStore: true, signal });
export const planT1Sequence = (payload: {
  contactRef: string; recipientEmail: string; countryCode: string; subject: string; body: string;
  rounds?: number; startAt?: string; companyName?: string; contactName?: string; phone?: string | null; whatsappUrl?: string | null;
}) => httpPost<SavedSequence>('/outreach/t1/sequences', { ...payload, contactRef: assertUuid(payload.contactRef, 'contactRef') }, { noStore: true });

export const listOutreachExperiments = (signal?: AbortSignal) =>
  httpGet<Array<Record<string, unknown>>>('/outreach/experiments', { noStore: true, signal });
export const getOutreachExperiment = (experimentId: string, signal?: AbortSignal) =>
  httpGet<Record<string, unknown>>(`/outreach/experiments/${enc(experimentId)}`, { noStore: true, signal });
export const createOutreachExperiment = (payload: {
  name: string; hypothesis: string; primaryMetric: string; campaignId?: string;
  design?: 'holdout' | 'ab'; holdoutRatio?: number; strata?: unknown; analysisPlan?: unknown;
}) => httpPost<Record<string, unknown>>('/outreach/experiments', payload, { noStore: true });
export const startOutreachExperiment = (experimentId: string) =>
  httpPost<Record<string, unknown>>(`/outreach/experiments/${enc(experimentId)}/start`, {}, { noStore: true });
export const archiveOutreachExperiment = (experimentId: string) =>
  httpPost<Record<string, unknown>>(`/outreach/experiments/${enc(experimentId)}/archive`, {}, { noStore: true });
export const assignOutreachExperiment = (experimentId: string, payload: { subjectType?: 'account' | 'contact'; subjectRefs: string[] }) =>
  httpPost<Record<string, unknown>>(`/outreach/experiments/${enc(experimentId)}/assignments`, payload, { noStore: true });

export const listCampaigns = (signal?: AbortSignal) =>
  httpGet<Array<Record<string, unknown>>>('/campaigns', { noStore: true, signal });
export interface CampaignPlanJob {
  id: string;
  campaignId: string;
  state: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'NEEDS_HUMAN';
  objective: string;
  error: string | null;
  issues: { path: string; message: string }[] | null;
  revisionId: string | null;
  updatedAt: string;
  recovery?: { disposedAt: string; queuedForOps: boolean; lateSuccessAt: string | null; lateFailureAt: string | null } | null;
}
function checkedPlanJob(job: CampaignPlanJob | null, campaignId: string, jobId?: string) {
  if (!job || job.campaignId !== campaignId || !z.uuid().safeParse(job.id).success || (jobId && job.id !== jobId) ||
      !['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'NEEDS_HUMAN'].includes(job.state)) {
    throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: 'Unverified planning receipt' });
  }
  return job;
}

export async function getCampaignPlanJob(campaignId: string, jobId?: string, signal?: AbortSignal) {
  const job = await httpGet<CampaignPlanJob | null>(
    `/campaigns/${enc(assertUuid(campaignId, 'campaignId'))}/plan-drafts/${jobId ? enc(assertUuid(jobId, 'jobId')) : 'latest'}`,
    { noStore: true, signal },
  );
  return job === null && !jobId ? null : checkedPlanJob(job, campaignId, jobId);
}

export async function createCampaignPlanDraft(campaignId: string, input: PlanDraftInput, idempotencyKey: string) {
  const receipt = await httpPost<CampaignPlanJob>(
    `/campaigns/${enc(assertUuid(campaignId, 'campaignId'))}/plan-drafts`, input,
    { noStore: true, idempotencyKey, requiredReceiptId: 'id', timeoutMs: LONG_TASK_TIMEOUT_MS },
  );
  return checkedPlanJob(receipt, campaignId);
}

export const getCampaignDetail = (campaignId: string, signal?: AbortSignal) =>
  httpGet<CampaignDetail>(`/campaigns/${enc(campaignId)}`, { noStore: true, signal });
export const createCampaign = (payload: { name: string; objective?: string }) =>
  httpPost<Record<string, unknown>>('/campaigns', payload, { noStore: true, requiredReceiptId: 'id' });
export const createCampaignRevision = (campaignId: string, payload: CampaignPlan) =>
  httpPost<{ id: string; revisionNo: number; state: string }>(`/campaigns/${enc(campaignId)}/revisions`, payload, { noStore: true, requiredReceiptId: 'id' });
export const submitCampaignRevision = (campaignId: string, revisionId: string) =>
  httpPost<Record<string, unknown>>(`/campaigns/${enc(campaignId)}/revisions/${enc(revisionId)}/submit`, {}, { noStore: true });
export const decideCampaignApproval = (campaignId: string, approvalId: string, payload: { decision: 'approve' | 'decline'; reason?: string }) =>
  httpPost<Record<string, unknown>>(`/campaigns/${enc(campaignId)}/approvals/${enc(approvalId)}/decide`, payload, { noStore: true });
export const revokeCampaignAuthorization = (campaignId: string, authorizationId: string, reason?: string) =>
  httpPost<Record<string, unknown>>(`/campaigns/${enc(campaignId)}/authorizations/${enc(authorizationId)}/revoke`, reason ? { reason } : {}, { noStore: true });

// ── 5. 审计日志子区（audit：脱敏可读审计日志游标分页） ──

export interface TenantAuditEntry {
  id: string; realm: string; actorId: string | null; workspaceId: string | null;
  action: string; target: string | null; detail: unknown; at: string;
}
export interface TenantAuditPage {
  entries: TenantAuditEntry[]; nextCursor: string | null; total: number;
}
export const listTenantAuditLogs = (
  params: { limit?: number; action?: string; from?: string; to?: string; cursor?: string } = {},
  signal?: AbortSignal,
) => httpGet<TenantAuditPage>('/audit', { params, noStore: true, signal });
