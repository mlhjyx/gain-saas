import { companyContactKey, isLiveSupplierPortal } from '@gain-saas/shared';
import type { operations } from '@gain-saas/engine-client';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { followupRecord, followupUuid } from './delivery-projection.js';

export const CONTACT_LOOKUP_REQUEST_NOTIFICATION = 'ContactLookupApprovalRequested';
export const CONTACT_LOOKUP_DECIDED_NOTIFICATION = 'ContactLookupRequestDecided';
export const ONBOARDING_SUGGESTION_NOTIFICATION = 'OnboardingSuggestionSubmitted';
export const ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION = 'OnboardingSuggestionDecided';

export interface MemberAssignmentResult {
  membershipId: string | null;
  isAdmin: boolean;
  /** 当前成员是否为该线索/买家公司的显式负责人（管理员为 true）。 */
  assigned: boolean;
  /** 该线索/买家公司在当前空间是否已有任何负责人。 */
  hasAssignedOwner: boolean;
  /** 新放宽能力（决策人公开职务与来源、联系人查找请求等）的准入结果：管理员、本人负责、或线索尚无负责人时为 true。 */
  canAccessLead: boolean;
  engagementIds: string[];
  purchaseProjectIds: string[];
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

type EngineChannel = NonNullable<operations['LeadController_leadPackage_v1']['responses'][200]['content']['application/json']['data']['company_channels']>[number];
export interface MemberPublicCompanyChannel extends Pick<EngineChannel, 'subject_verified' | 'review' | 'review_reason' | 'source' | 'imageReviewId' | 'outreach_mode'> {
  channel: string;
  value: string;
  status: string;
  sourceUrl: string | null;
  contactTier?: 'C1';
  phoneExt: string | null;
}

export interface MemberPublicSocialProfile {
  platform: string;
  url: string;
  source: string | null;
}

const RESTRICTED_SANCTIONS = new Set(['potential_match', 'confirmed_true_hit']);
const UNUSABLE_STATUSES = new Set(['BLOCKED', 'INVALID']);

function safeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function safeHttpUrl(value: unknown): string | null {
  const raw = safeText(value);
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    return parsed.hostname && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

function recordRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(followupRecord).filter((item): item is Record<string, unknown> => item !== null);
}

/**
 * 核验当前登录用户在工作空间内对新放宽线索能力的准入关系：
 * 必须在 prisma.withWorkspace(workspaceId, ...) 事务内调用（同时受 PostgreSQL RLS 保护）。
 * - 非本空间活跃成员：一律拒绝（canAccessLead: false）；
 * - 管理员：放行（canAccessLead: true）；
 * - 线索已有负责人：仅本人负责时放行，分配给他人时拒绝（hasAssignedOwner: true, assigned: false, canAccessLead: false）；
 * - 线索尚无负责人：本空间全部活跃成员可用（hasAssignedOwner: false, canAccessLead: true）。
 */
export async function resolveMemberLeadAssignment(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  userId: string,
  target: { leadId?: string | null; buyerCompanyId?: string | null },
): Promise<MemberAssignmentResult> {
  const membership = await tx.membership.findFirst({
    where: { workspaceId, userId, status: 'active', user: { status: 'active' } },
    select: { id: true, role: true },
  });
  if (!membership) {
    return {
      membershipId: null,
      isAdmin: false,
      assigned: false,
      hasAssignedOwner: false,
      canAccessLead: false,
      engagementIds: [],
      purchaseProjectIds: [],
    };
  }
  if (membership.role === 'admin') {
    return {
      membershipId: membership.id,
      isAdmin: true,
      assigned: true,
      hasAssignedOwner: false,
      canAccessLead: true,
      engagementIds: [],
      purchaseProjectIds: [],
    };
  }

  const leadId = target.leadId ? followupUuid(target.leadId) : null;
  const buyerCompanyId = target.buyerCompanyId ? followupUuid(target.buyerCompanyId) : null;
  if ((!leadId && !buyerCompanyId) || (target.leadId != null && !leadId)) {
    return {
      membershipId: membership.id,
      isAdmin: false,
      assigned: false,
      hasAssignedOwner: false,
      canAccessLead: false,
      engagementIds: [],
      purchaseProjectIds: [],
    };
  }

  // A common buyer can restrict the unassigned fallback. Only the actual
  // lead, when specified, can confer responsibility on a member.
  const byBuyer = buyerCompanyId ? { buyerCompanyId } : null;
  const projectByBuyer = buyerCompanyId ? { buyer: { canonicalId: buyerCompanyId } } : null;
  const ownEngagement = leadId ? { deliveries: { some: { workspaceId, leadId } } } : byBuyer!;
  const ownProject = leadId
    ? { links: { some: { workspaceId, active: true, source: { delivery: { leadId } } } } }
    : projectByBuyer!;
  const engagementOr = leadId && byBuyer ? [ownEngagement, byBuyer] : [ownEngagement];
  const projectOr = leadId && projectByBuyer ? [ownProject, projectByBuyer] : [ownProject];

  const [engagements, projects, anyOwnedEngagement, anyOwnedProject] = await Promise.all([
    tx.followupEngagement.findMany({
      where: { workspaceId, ownerMembershipId: membership.id, ...ownEngagement },
      select: { id: true },
    }),
    tx.purchaseProject.findMany({
      where: { workspaceId, ownerMembershipId: membership.id, ...ownProject },
      select: { id: true },
    }),
    tx.followupEngagement.findFirst({
      where: { workspaceId, ownerMembershipId: { not: null }, OR: engagementOr },
      select: { id: true },
    }),
    tx.purchaseProject.findFirst({
      where: { workspaceId, ownerMembershipId: { not: null }, OR: projectOr },
      select: { id: true },
    }),
  ]);

  const engagementIds = engagements.map((row) => row.id);
  const purchaseProjectIds = projects.map((row) => row.id);
  const assigned = engagementIds.length > 0 || purchaseProjectIds.length > 0;
  const hasAssignedOwner = assigned || anyOwnedEngagement !== null || anyOwnedProject !== null;
  return {
    membershipId: membership.id,
    isAdmin: false,
    assigned,
    hasAssignedOwner,
    canAccessLead: assigned || !hasAssignedOwner,
    engagementIds,
    purchaseProjectIds,
  };
}

/** 判断线索档案包是否允许公开联系渠道访问（排除已禁联和制裁命中/疑似命中）。 */
export function hasPackagePublicContactAccess(pkg: Record<string, unknown>): boolean {
  if (String(pkg.status ?? '').toUpperCase() === 'SUPPRESSED') return false;
  const sanctions = followupRecord(pkg.sanctions);
  if (sanctions && RESTRICTED_SANCTIONS.has(String(sanctions.status ?? ''))) return false;
  return true;
}

/** 从 QualifiedLead.snapshot 提取非个人身份的公开职务列表（S-153，不含姓名/个人邮箱/个人电话）。 */
export function extractPublicRolesFromSnapshot(snapshot: unknown): MemberPublicRole[] {
  const record = followupRecord(snapshot);
  if (!record || record.redacted === true) return [];
  const seen = new Set<string>();
  const roles: MemberPublicRole[] = [];
  for (const ref of recordRows(record.contact_refs)) {
    const id = followupUuid(ref.contact_id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = safeText(ref.title) || null;
    const department = safeText(ref.department) || null;
    const seniority = safeText(ref.seniority) || null;
    roles.push({
      id,
      title,
      department,
      seniority,
      hasVerifiedContactPoint: ref.has_verified_contact_point === true,
    });
  }
  return roles;
}

/** 提取公开来源链接（仅合法 http/https，供获分配成员追溯职务与公司公开信息出处）。 */
export function extractPublicSourcesFromPackage(pkg: Record<string, unknown>): MemberPublicSource[] {
  const sources: MemberPublicSource[] = [];
  const seen = new Set<string>();
  const push = (field: string, rawUrl: unknown, fetchedAt: unknown) => {
    const url = safeHttpUrl(rawUrl);
    if (!url) return;
    const key = `${field}|${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push({
      field: field || 'public_page',
      sourceUrl: url,
      fetchedAt: safeText(fetchedAt) || null,
    });
  };

  for (const row of recordRows(pkg.evidence)) {
    push(safeText(row.field) || 'evidence', row.source_url, row.fetched_at);
  }
  const overview = followupRecord(pkg.company_overview);
  for (const row of recordRows(overview?.sources)) {
    push(safeText(row.field) || 'company_overview', row.source_url, row.fetched_at);
  }
  for (const ch of recordRows(pkg.company_channels)) {
    push(`company_channel:${safeText(ch.channel) || 'channel'}`, ch.source_url, null);
  }
  return sources;
}

/** 仅保留合规公开的公司级渠道（S-154），显式剔除个人邮箱、受压制渠道和无效/被拦渠道。 */
export function filterCompliantCompanyChannels(pkg: Record<string, unknown>): {
  companyChannels: MemberPublicCompanyChannel[];
  socialProfiles: MemberPublicSocialProfile[];
} {
  if (!hasPackagePublicContactAccess(pkg)) {
    return { companyChannels: [], socialProfiles: [] };
  }
  const channels: MemberPublicCompanyChannel[] = [];
  const seenChannels = new Set<string>();
  for (const ch of recordRows(pkg.company_channels)) {
    const channel = safeText(ch.channel).toLowerCase();
    const value = safeText(ch.value);
    const status = safeText(ch.status).toUpperCase();
    const suppression = followupRecord(ch.suppression);
    if (!channel || !value || UNUSABLE_STATUSES.has(status) || suppression?.suppressed === true) continue;
    // 受限个人邮箱不通过公司渠道透出
    if (channel === 'email' && safeText(ch.email_type).toLowerCase() === 'personal') continue;
    if (channel === 'form_url' && !safeHttpUrl(value)) continue;
    if (channel === 'supplier_portal' && !isLiveSupplierPortal(ch)) continue;
    const key = `${channel}:${channel === 'supplier_portal' ? value : value.toLowerCase()}`;
    if (seenChannels.has(key)) continue;
    seenChannels.add(key);
    channels.push({
      channel,
      value,
      status: status || 'UNVERIFIED',
      ...(channel === 'supplier_portal' ? { subject_verified: true, contactTier: 'C1' } : {}),
      ...(ch.review === 'PENDING' ? { review: 'PENDING', review_reason: 'IMAGE_OCR', source: 'image_ocr' } : {}),
      ...(followupUuid(ch.imageReviewId) ? { imageReviewId: followupUuid(ch.imageReviewId)! } : {}),
      ...(['BLOCKED', 'PROFILE_VIEW_ONLY', 'MANUAL_DIRECT', 'AUTO_EMAIL_ELIGIBLE'].includes(String(ch.outreach_mode))
        ? { outreach_mode: ch.outreach_mode as EngineChannel['outreach_mode'] } : {}),
      sourceUrl: safeHttpUrl(ch.source_url),
      phoneExt: safeText(ch.phone_ext) || null,
    });
  }
  for (const pt of recordRows(pkg.contact_points)) {
    const kind = safeText(pt.kind).toLowerCase();
    const status = safeText(pt.status).toUpperCase();
    const url = safeHttpUrl(pt.url);
    if (kind !== 'contact_form' || !url || UNUSABLE_STATUSES.has(status)) continue;
    const key = `form_url:${url.toLowerCase()}`;
    if (seenChannels.has(key)) continue;
    seenChannels.add(key);
    channels.push({
      channel: 'form_url',
      value: url,
      status: status || 'UNVERIFIED',
      sourceUrl: url,
      phoneExt: null,
    });
  }

  const profiles: MemberPublicSocialProfile[] = [];
  const seenProfiles = new Set<string>();
  for (const item of recordRows(pkg.social_profiles)) {
    const platform = safeText(item.platform).toLowerCase();
    const url = safeHttpUrl(item.url);
    const suppression = followupRecord(item.suppression);
    if (!platform || !url || suppression?.suppressed === true) continue;
    const key = `${platform}:${url.toLowerCase()}`;
    if (seenProfiles.has(key)) continue;
    seenProfiles.add(key);
    profiles.push({
      platform,
      url,
      source: safeText(item.source) || null,
    });
  }

  return { companyChannels: channels, socialProfiles: profiles };
}

// A delivery snapshot or the unified view cannot independently grant portal
// access. Keep only the same verified live C1 endpoint in each representation.
export function scopeSupplierPortals(pkg: Record<string, unknown>, assigned: boolean): Record<string, unknown> {
  const rows = recordRows(pkg.company_channels);
  const delivery = followupRecord(pkg.qualifiedDelivery);
  const points = recordRows(pkg.contact_points);
  const suggested = followupRecord(pkg.suggested_contact_path);
  const unified = recordRows(pkg.unifiedContactMethods);
  const delivered = recordRows(delivery?.company_channels);
  const key = (row: Record<string, unknown>) => companyContactKey('supplier_portal', row.value ?? row.url);
  const isPortal = (row: Record<string, unknown>) =>
    ['supplier_portal', 'supplier_page'].includes(safeText(row.channel ?? row.kind).toLowerCase());
  // Legacy supplier_page URLs can also occur under contact_form or form_url.
  // Drop aliases even for an owner: no duplicate touch action for a C1 URL.
  const aliases = new Set([...rows, ...points, ...unified, ...delivered, ...(suggested ? [suggested] : [])]
    .filter(isPortal).map(key).filter(Boolean));
  const ordinary = (row: Record<string, unknown>) => !isPortal(row) && !aliases.has(key(row));
  const current = assigned && hasPackagePublicContactAccess(pkg) ? rows.filter(isLiveSupplierPortal) : [];
  const visible = (row: Record<string, unknown>) => ordinary(row) || (row.channel === 'supplier_portal' &&
    current.some(live => live.value === row.value && live.source_url === (row.source_url ?? row.sourceUrl)));
  return {
    ...pkg,
    ...(Array.isArray(pkg.company_channels) && { company_channels: rows.filter(row =>
      ordinary(row) || current.includes(row)) }),
    ...(Array.isArray(pkg.unifiedContactMethods) && { unifiedContactMethods: unified.filter(visible) }),
    ...(Array.isArray(pkg.contact_points) && { contact_points: points.filter(ordinary) }),
    ...(suggested && !ordinary(suggested) && { suggested_contact_path: null }),
    ...(delivery && Array.isArray(delivery.company_channels) && {
      qualifiedDelivery: { ...delivery, company_channels: delivered.filter(visible) },
    }),
  };
}

/**
 * 在 BFF 返回 GET /api/leads/:leadId/package 时补充成员权限元信息并确保不透出个人邮箱（S-154）：
 * - 既有能力不收窄：本空间所有活跃成员继续可查看合规公开的公司渠道、社媒与表单，不因未分配被清空；
 * - 仍剔除可能误混入公司渠道的个人邮箱（email_type === 'personal'）；
 * - 附带 memberContactAccess（assigned / hasAssignedOwner / canAccessLead），供前端控制新放宽的
 *   决策人公开职务与来源及找人请求面板（线索有负责人时仅负责人和管理员可用，无负责人时全空间成员可用）。
 */
export async function applyMemberLeadPackageAccess(
  prisma: PrismaService,
  tenant: Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role'>,
  leadId: string,
  body: unknown,
): Promise<unknown> {
  const envelope = followupRecord(body);
  let pkg = followupRecord(envelope?.data);
  if (!envelope || !pkg) return body;

  if (tenant.role === 'admin') {
    return {
      ...envelope,
      data: {
        ...scopeSupplierPortals(pkg, pkg.lead_id === leadId),
        memberContactAccess: {
          assigned: true,
          hasAssignedOwner: false,
          canAccessLead: true,
          channelsRestrictedByAssignment: false,
        },
      },
    };
  }

  const company = followupRecord(pkg.company);
  const buyerCompanyId = followupUuid(company?.canonical_company_id);
  const { assignment, mayReview } = await prisma.withWorkspace(tenant.workspaceId, async (tx) => {
    const assignment = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, { leadId, buyerCompanyId });
    const mayReview = assignment.assigned;
    return { assignment, mayReview };
  });

  // 所有活跃成员继续可见合规公开公司渠道，但过滤可能误混入的个人邮箱（email_type === 'personal'）。
  pkg = scopeSupplierPortals(pkg, assignment.assigned && pkg.lead_id === leadId);
  const sanitizedCompanyChannels = recordRows(pkg.company_channels).filter(
    (ch) => !(safeText(ch.channel).toLowerCase() === 'email' && safeText(ch.email_type).toLowerCase() === 'personal'),
  );
  const sanitizedDelivery = followupRecord(pkg.qualifiedDelivery);
  const nextQualifiedDelivery = sanitizedDelivery
    ? {
        ...sanitizedDelivery,
        ...(Array.isArray(sanitizedDelivery.company_channels)
          ? {
              company_channels: recordRows(sanitizedDelivery.company_channels).filter(
                (ch) => !(safeText(ch.channel).toLowerCase() === 'email' && safeText(ch.email_type).toLowerCase() === 'personal'),
              ),
            }
          : {}),
      }
    : undefined;

  return {
    ...envelope,
    data: {
      ...pkg,
      ...(pkg.company_channels === undefined ? {} : { company_channels: sanitizedCompanyChannels }),
      ...(nextQualifiedDelivery ? { qualifiedDelivery: nextQualifiedDelivery } : {}),
      memberContactAccess: {
        assigned: assignment.assigned,
        mayReviewImageContacts: mayReview,
        hasAssignedOwner: assignment.hasAssignedOwner,
        canAccessLead: assignment.canAccessLead,
        channelsRestrictedByAssignment: false,
      },
    },
  };
}

/** 解析 ISO 周（如 2026-W50）对应的 UTC 起止时间 [start, end)；缺省取当前 UTC 周。 */
export function resolveIsoWeekRange(rawWeek?: string): { week: string; start: Date; end: Date } | null {
  if (rawWeek !== undefined && rawWeek !== '') {
    const match = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(rawWeek.trim());
    if (!match) return null;
    const year = Number(match[1]);
    const weekNum = Number(match[2]);
    // ISO 8601 第 1 周包含 1 月 4 日；周一为一周起点。
    const jan4 = new Date(Date.UTC(year, 0, 4));
    const jan4Day = jan4.getUTCDay() || 7;
    const week1Monday = new Date(jan4.getTime() - (jan4Day - 1) * 86_400_000);
    const start = new Date(week1Monday.getTime() + (weekNum - 1) * 7 * 86_400_000);
    const end = new Date(start.getTime() + 7 * 86_400_000);
    // 校验第 53 周是否真实属于该 ISO 年
    const verify = isoWeekOfDate(start);
    if (verify !== `${year}-W${String(weekNum).padStart(2, '0')}`) return null;
    return { week: verify, start, end };
  }
  const now = new Date();
  const week = isoWeekOfDate(now);
  return resolveIsoWeekRange(week);
}

export function isoWeekOfDate(date: Date): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
