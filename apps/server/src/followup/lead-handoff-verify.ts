import { HttpException } from '@nestjs/common';
import type { EngineHttp } from '../bff/engine-http.js';
import { heldReviewDrafts } from '../outreach/outreach-recipient-review.store.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { originalActor, rejectCustomer } from '../tenant/employee-customer-access.js';
import type { OutreachTenant } from '../outreach/outreach-consent.service.js';
import { availableEngagementWhere } from './ownership.js';
import { followupRecord, followupUuid } from './delivery-projection.js';

const CONFIRMED_STATUSES = new Set(['QUALIFIED', 'CONTACTED', 'CONVERTED']);
const SANCTIONS_BLOCKED = new Set(['potential_match', 'confirmed_true_hit']);
const UNUSABLE_CHANNEL_STATUSES = new Set(['BLOCKED', 'INVALID']);
const MAX_QUEUE_SCAN_PAGES = 50;

export interface LeadHandoffVerifyResult {
  confirmed: boolean;
  suppressed: boolean;
  sanctionsHold: boolean;
  reason: string;
  lead: Record<string, unknown> | null;
}

function safeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function recordRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(followupRecord).filter((item): item is Record<string, unknown> => item !== null);
}

function hasAnyLivePackageChannel(pkg: Record<string, unknown>): boolean {
  const companyChannels = recordRows(pkg.company_channels).filter((ch) => {
    const status = safeText(ch.status).toUpperCase();
    const suppression = followupRecord(ch.suppression);
    return !UNUSABLE_CHANNEL_STATUSES.has(status) && suppression?.suppressed !== true;
  });
  if (companyChannels.length > 0) return true;
  const contactPoints = recordRows(pkg.contact_points).filter((pt) => {
    const status = safeText(pt.status).toUpperCase();
    return !UNUSABLE_CHANNEL_STATUSES.has(status);
  });
  if (contactPoints.length > 0) return true;
  const socialProfiles = recordRows(pkg.social_profiles).filter((sp) => {
    const suppression = followupRecord(sp.suppression);
    return suppression?.suppressed !== true;
  });
  if (socialProfiles.length > 0) return true;
  return Boolean(followupRecord(pkg.suggested_contact_path));
}

export async function localCompanyCheck(
  prisma: PrismaService, tenant: OutreachTenant, leadId: string, buyerCompanyId: string | null,
  companyName: string | null, companyDomain: string | null, crypto?: PiiCryptoService,
) {
  // 查询本空间真实 PostgreSQL（强制 RLS）：核对快照禁联、跟进暂停、公司级退订与拒联待核。
  return prisma.withWorkspace(tenant.workspaceId, async (tx) => {
    const [qualified, deliveries, companyEngagements] = await Promise.all([
      tx.qualifiedLead.findFirst({
        where: { workspaceId: tenant.workspaceId, leadId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { icpId: true, snapshot: true },
      }),
      tx.followupDelivery.findMany({
        where: { workspaceId: tenant.workspaceId, leadId },
        orderBy: [{ createdAt: 'desc' }],
        take: 5,
        select: {
          icpId: true,
          engagement: { select: { state: true, holdReason: true } },
        },
      }),
      buyerCompanyId
        ? tx.followupEngagement.findMany({
            where: { workspaceId: tenant.workspaceId, buyerCompanyId },
            select: { state: true, holdReason: true },
          })
        : Promise.resolve([]),
    ]);

    const snap = followupRecord(qualified?.snapshot);
    const icpId =
      followupUuid(qualified?.icpId) ??
      followupUuid(deliveries[0]?.icpId) ??
      followupUuid(snap?.icp_id) ??
      null;

    if (snap?.redacted === true || snap?.suppressed === true) {
      return { suppressed: true, reason: 'snapshot_suppressed', icpId };
    }

    const allEngagements = [
      ...deliveries.map((d) => d.engagement),
      ...companyEngagements,
    ];
    for (const eng of allEngagements) {
      if (
        ['paused', 'closed'].includes(eng.state) ||
        (eng.holdReason && eng.holdReason !== 'live_qualification_required')
      ) {
        return { suppressed: true, reason: 'engagement_suppressed_or_held', icpId };
      }
    }

    if (buyerCompanyId) {
      const latestCompanyConsent = await tx.outreachConsent.findFirst({
        where: { workspaceId: tenant.workspaceId, contactRef: buyerCompanyId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { status: true },
      });
      if (latestCompanyConsent?.status === 'OPT_OUT') {
        return { suppressed: true, reason: 'company_opt_out', icpId };
      }
    }

    if (companyName || companyDomain) {
      const held = await heldReviewDrafts(
        tx,
        tenant.workspaceId,
        [
          {
            id: 'company-probe',
            recipientEmail: companyDomain ? `probe@${companyDomain}` : '',
            companyName,
          },
        ],
        crypto,
        true,
      );
      if (held.has('company-probe')) {
        return { suppressed: true, reason: 'company_recipient_review_hold', icpId };
      }
    }

    return { suppressed: false, reason: 'ok', icpId };
  });
}

export function requireDraftSession(tenant: OutreachTenant) {
  originalActor(tenant);
  if (tenant.role !== 'member') rejectCustomer('CUSTOMER_ACTION_DENIED');
}

async function verifyAssignedHandoff(
  prisma: PrismaService, engine: EngineHttp, tenant: OutreachTenant, leadId: string, crypto?: PiiCryptoService,
): Promise<LeadHandoffVerifyResult> {
  const deny = (reason: string, suppressed = false, sanctionsHold = false): LeadHandoffVerifyResult =>
    ({ confirmed: false, suppressed, sanctionsHold, reason, lead: null });
  requireDraftSession(tenant);
  if (!crypto?.enabled) rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
  try {
    // Lead-level only. No delivery default, even when there is just one option.
    const result = await engine.employeeLeadRead(prisma, tenant,
      { purpose: 'legacy.assigned-draft', action: 'legacy-handoff', leadId }, crypto);
    if (!('lead' in result) || result.lead.leadId !== leadId) {
      rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
    }
    const { lead } = result;
    if (result.suppressed) return deny('lead_suppressed', true);
    if (result.sanctionsHold) return deny('sanctions_hold', false, true);
    if (!CONFIRMED_STATUSES.has(lead.status)) return deny('status_not_confirmed');
    if (!result.hasChannel) return deny('company_channels_suppressed_or_empty', true);
    const local = await localCompanyCheck(prisma, tenant, leadId, lead.buyerCompanyId,
      safeText(lead.companyName) || null, safeText(lead.domain).toLowerCase() || null, crypto);
    if (!local.icpId || local.icpId !== lead.icpId) return deny('not_found');
    if (local.suppressed) return deny(local.reason, true);
    if (lead.queue !== 'recommended') return deny('queue_not_recommended');
    return {
      confirmed: true, suppressed: false, sanctionsHold: false, reason: 'verified_recommended',
      lead: {
        id: lead.leadId, icpId: lead.icpId, queue: lead.queue, status: lead.status,
        company: { name: lead.companyName, domain: lead.domain, country: lead.country },
      },
    };
  } catch (error) {
    if (error instanceof HttpException) {
      if (error.getStatus() === 404) return deny('not_found');
      throw error;
    }
    rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
  }
}

/**
 * S-186 服务端按线索 ID 直查核验：
 * 1. 先核验引擎线索档案包的状态、制裁与公司级禁联清空信号；
 * 2. 管理员进一步直查引擎 canonical-companies/:id 核对公司状态是否为 SUPPRESSED；
 * 3. 在本空间 PostgreSQL（RLS 保护）内核对 qualified_lead 快照、followup_engagement 暂停/关闭、
 *    outreach_consent 公司级退订及 outreach_recipient_review 公司/域名级拒联待核或已确认；
 * 4. 用真实引擎队列查询 GET /leads?icpId=...&queue=recommended&status=... 返回真实 Lead 对象，
 *    绝不伪造 queue='recommended'、queueBasis 或 hasNamedContactEmail。
 */
export async function verifyLeadHandoff(
  prisma: PrismaService,
  engine: EngineHttp,
  tenant: OutreachTenant,
  leadId: string,
  crypto?: PiiCryptoService,
): Promise<LeadHandoffVerifyResult> {
  if (!tenant.senderActor && tenant.role !== 'admin') {
    return verifyAssignedHandoff(prisma, engine, tenant, leadId, crypto);
  }
  if (tenant.role !== 'admin') {
    const { workspaceId } = tenant;
    const restricted = await prisma.withWorkspace(workspaceId, async tx => {
      const where = { workspaceId, leadId };
      const visible = await tx.followupDelivery.findFirst({
        where: { ...where, engagement: availableEngagementWhere(workspaceId, false) }, select: { id: true },
      });
      return !visible && !!await tx.followupDelivery.findFirst({ where, select: { id: true } });
    }, { isolationLevel: 'RepeatableRead' });
    if (restricted) {
      return { confirmed: false, suppressed: false, sanctionsHold: false, reason: 'not_found', lead: null };
    }
  }
  let pkgRes;
  try {
    pkgRes = await engine.call(tenant, 'GET', `/leads/${encodeURIComponent(leadId)}/package`, {
      timeoutMs: 10_000,
      redirect: 'error',
      ...(tenant.senderActor ? { cache: 'no-store' as const } : {}),
    });
  } catch {
    return { confirmed: false, suppressed: false, sanctionsHold: false, reason: 'engine_unavailable', lead: null };
  }
  if (pkgRes.status >= 400) {
    return { confirmed: false, suppressed: false, sanctionsHold: false, reason: 'not_found', lead: null };
  }
  const pkg = followupRecord(followupRecord(pkgRes.body)?.data);
  if (!pkg || followupUuid(pkg.lead_id) !== leadId) {
    return { confirmed: false, suppressed: false, sanctionsHold: false, reason: 'not_found', lead: null };
  }

  const pkgStatus = safeText(pkg.status).toUpperCase();
  const sanctions = followupRecord(pkg.sanctions);
  const sanctionsStatus = safeText(sanctions?.status);
  if (pkgStatus === 'SUPPRESSED') {
    return { confirmed: false, suppressed: true, sanctionsHold: false, reason: 'lead_suppressed', lead: null };
  }
  if (SANCTIONS_BLOCKED.has(sanctionsStatus)) {
    return { confirmed: false, suppressed: false, sanctionsHold: true, reason: 'sanctions_hold', lead: null };
  }
  if (!CONFIRMED_STATUSES.has(pkgStatus)) {
    return { confirmed: false, suppressed: false, sanctionsHold: false, reason: 'status_not_confirmed', lead: null };
  }

  // 引擎在 canonicalCompany.status === 'SUPPRESSED' 时会清空档案包的全部联系渠道与建议路径，
  // 即便 lead.status 仍为 QUALIFIED，也不得放行显示为已确认可建稿。
  if (!hasAnyLivePackageChannel(pkg)) {
    return {
      confirmed: false,
      suppressed: true,
      sanctionsHold: false,
      reason: 'company_channels_suppressed_or_empty',
      lead: null,
    };
  }

  const company = followupRecord(pkg.company);
  const buyerCompanyId = followupUuid(company?.canonical_company_id);
  const companyName = safeText(company?.name) || null;
  const companyDomain = safeText(company?.domain).toLowerCase() || null;

  // 管理员额外核对引擎买家主体的实时状态，阻断已禁联公司。
  if (tenant.role === 'admin' && buyerCompanyId) {
    try {
      const compRes = await engine.call(tenant, 'GET', `/canonical-companies/${encodeURIComponent(buyerCompanyId)}`, {
        timeoutMs: 8_000,
        redirect: 'error',
      });
      if (compRes.status === 200) {
        const compObj = followupRecord(followupRecord(followupRecord(compRes.body)?.data)?.company);
        if (safeText(compObj?.status).toUpperCase() === 'SUPPRESSED') {
          return { confirmed: false, suppressed: true, sanctionsHold: false, reason: 'company_suppressed', lead: null };
        }
      }
    } catch {
      // 仅管理员附加核对，不阻断下方真实库与队列核验；真正受限时下方仍有通道与库内规则兜底。
    }
  }

  const localCheck = await localCompanyCheck(prisma, tenant, leadId, buyerCompanyId, companyName, companyDomain, crypto);
  if (localCheck.suppressed) {
    return {
      confirmed: false,
      suppressed: true,
      sanctionsHold: false,
      reason: localCheck.reason,
      lead: null,
    };
  }

  // The authenticated worker can only read this package. Bind the answer
  // to the original lead and local profile, without scanning other leads or
  // returning a fabricated list row. Past or incomplete packages fail closed.
  if (tenant.senderActor) {
    const proof = followupRecord(pkg.outreach_recommendation);
    if (pkgRes.status !== 200 || !localCheck.icpId || !proof ||
        followupUuid(proof.icp_id) !== localCheck.icpId || typeof proof.recommended !== 'boolean') {
      return { confirmed: false, suppressed: false, sanctionsHold: false, reason: 'queue_verify_failed', lead: null };
    }
    return {
      confirmed: proof.recommended,
      suppressed: false,
      sanctionsHold: false,
      reason: proof.recommended ? 'verified_recommended' : 'queue_not_recommended',
      lead: null,
    };
  }

  // 走真实引擎队列核验（按精准 icpId + status 过滤，返回真实 Lead 行，绝不伪造 queue/queueBasis/hasNamedContactEmail）。
  const scanQueue = async (icpId: string | null): Promise<Record<string, unknown> | null> => {
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < MAX_QUEUE_SCAN_PAGES; pageIndex += 1) {
      const query: Record<string, string> = {
        queue: 'recommended',
        status: pkgStatus,
        limit: '100',
        ...(icpId ? { icpId } : {}),
        ...(cursor ? { cursor } : {}),
      };
      const res = await engine.call(tenant, 'GET', '/leads', { query, timeoutMs: 10_000, redirect: 'error' });
      if (res.status >= 400) return null;
      const body = followupRecord(res.body);
      const rows = recordRows(body?.data);
      const matched = rows.find((row) => followupUuid(row.id) === leadId);
      if (matched) return matched;
      const page = followupRecord(body?.page);
      const next = safeText(page?.next_cursor);
      if (!next || next === cursor) break;
      cursor = next;
    }
    return null;
  };

  let verifiedLead: Record<string, unknown> | null = null;
  try {
    verifiedLead = await scanQueue(localCheck.icpId);
    if (!verifiedLead && localCheck.icpId) {
      verifiedLead = await scanQueue(null);
    }
  } catch {
    return { confirmed: false, suppressed: false, sanctionsHold: false, reason: 'queue_verify_failed', lead: null };
  }

  if (
    !verifiedLead ||
    safeText(verifiedLead.queue) !== 'recommended' ||
    !CONFIRMED_STATUSES.has(safeText(verifiedLead.status).toUpperCase())
  ) {
    return {
      confirmed: false,
      suppressed: false,
      sanctionsHold: false,
      reason: 'queue_not_recommended',
      lead: null,
    };
  }

  return {
    confirmed: true,
    suppressed: false,
    sanctionsHold: false,
    reason: 'verified_recommended',
    lead: verifiedLead,
  };
}
