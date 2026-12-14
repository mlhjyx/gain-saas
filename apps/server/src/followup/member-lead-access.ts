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
  assigned: boolean;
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

export interface MemberPublicCompanyChannel {
  channel: string;
  value: string;
  status: string;
  sourceUrl: string | null;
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
 * 核验当前登录用户在工作空间内是否为管理员，或是否已被分配到该线索/买家公司。
 * 必须在 prisma.withWorkspace(workspaceId, ...) 事务内调用（同时受 PostgreSQL RLS 保护）。
 * 未分配（ownerMembershipId 为空）、分配给他人、或跨工作空间一律返回 assigned: false。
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
    return { membershipId: null, isAdmin: false, assigned: false, engagementIds: [], purchaseProjectIds: [] };
  }
  if (membership.role === 'admin') {
    return { membershipId: membership.id, isAdmin: true, assigned: true, engagementIds: [], purchaseProjectIds: [] };
  }

  const leadId = target.leadId ? followupUuid(target.leadId) : null;
  const buyerCompanyId = target.buyerCompanyId ? followupUuid(target.buyerCompanyId) : null;
  if (!leadId && !buyerCompanyId) {
    return { membershipId: membership.id, isAdmin: false, assigned: false, engagementIds: [], purchaseProjectIds: [] };
  }

  const engagementOr: Prisma.FollowupEngagementWhereInput[] = [];
  if (buyerCompanyId) engagementOr.push({ buyerCompanyId });
  if (leadId) engagementOr.push({ deliveries: { some: { workspaceId, leadId } } });

  const projectOr: Prisma.PurchaseProjectWhereInput[] = [];
  if (buyerCompanyId) projectOr.push({ buyer: { canonicalId: buyerCompanyId } });
  if (leadId) projectOr.push({ links: { some: { workspaceId, active: true, source: { delivery: { leadId } } } } });

  const [engagements, projects] = await Promise.all([
    tx.followupEngagement.findMany({
      where: { workspaceId, ownerMembershipId: membership.id, OR: engagementOr },
      select: { id: true },
    }),
    tx.purchaseProject.findMany({
      where: { workspaceId, ownerMembershipId: membership.id, OR: projectOr },
      select: { id: true },
    }),
  ]);

  const engagementIds = engagements.map((row) => row.id);
  const purchaseProjectIds = projects.map((row) => row.id);
  return {
    membershipId: membership.id,
    isAdmin: false,
    assigned: engagementIds.length > 0 || purchaseProjectIds.length > 0,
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
    const key = `${channel}:${value.toLowerCase()}`;
    if (seenChannels.has(key)) continue;
    seenChannels.add(key);
    channels.push({
      channel,
      value,
      status: status || 'UNVERIFIED',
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

/**
 * 在 BFF 返回 GET /api/leads/:leadId/package 时执行成员分配权限过滤（S-154）：
 * - 管理员：原样返回，并附带 memberContactAccess.assigned = true；
 * - 获分配成员：保留合规公开公司渠道（过滤 email_type === 'personal' 个人邮箱），附带 assigned = true；
 * - 未分配成员：隐藏公司联系渠道、社媒链接、表单链接与已交付联系方式，附带 assigned = false。
 */
export async function applyMemberLeadPackageAccess(
  prisma: PrismaService,
  tenant: Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role'>,
  leadId: string,
  body: unknown,
): Promise<unknown> {
  const envelope = followupRecord(body);
  const pkg = followupRecord(envelope?.data);
  if (!envelope || !pkg) return body;

  if (tenant.role === 'admin') {
    return {
      ...envelope,
      data: {
        ...pkg,
        memberContactAccess: {
          assigned: true,
          channelsRestrictedByAssignment: false,
        },
      },
    };
  }

  const company = followupRecord(pkg.company);
  const buyerCompanyId = followupUuid(company?.canonical_company_id);
  const assignment = await prisma.withWorkspace(tenant.workspaceId, (tx) =>
    resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, { leadId, buyerCompanyId }),
  );

  if (!assignment.assigned) {
    const {
      qualifiedDelivery: _qd,
      published_number_summary: _pns,
      ...rest
    } = pkg;
    return {
      ...envelope,
      data: {
        ...rest,
        company_channels: [],
        social_profiles: [],
        contact_points: [],
        suggested_contact_path: null,
        memberContactAccess: {
          assigned: false,
          channelsRestrictedByAssignment: true,
        },
      },
    };
  }

  // 获分配成员可见合规公开公司渠道，但过滤可能误混入的个人邮箱（email_type === 'personal'）。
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
      company_channels: sanitizedCompanyChannels,
      ...(nextQualifiedDelivery ? { qualifiedDelivery: nextQualifiedDelivery } : {}),
      memberContactAccess: {
        assigned: true,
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
