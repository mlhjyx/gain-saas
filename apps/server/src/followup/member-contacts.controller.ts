import type { ImageContactReview } from '../service/engine-token.signer.js';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  Header,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { EngineHttp } from '../bff/engine-http.js';
import { withQualifiedDelivery } from '../bff/qualified-delivery.js';
import { injectPlatformLawfulBasis } from '../bff/routes.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { RealtimeEventsService } from '../tenant/realtime-events.service.js';
import { TenantGuard, type TenantRequestContext } from '../tenant/tenant.guard.js';
import { followupRecord, followupUuid } from './delivery-projection.js';
import {
  CONTACT_LOOKUP_DECIDED_NOTIFICATION,
  CONTACT_LOOKUP_REQUEST_NOTIFICATION,
  extractPublicRolesFromSnapshot,
  extractPublicSourcesFromPackage,
  filterCompliantCompanyChannels,
  hasPackagePublicContactAccess,
  resolveIsoWeekRange,
  resolveMemberLeadAssignment,
  scopeSupplierPortals,
} from './member-lead-access.js';

const reviewBody = z.strictObject({
  targetId: z.uuid().transform(id => id.toLowerCase()),
  kind: z.enum(['company', 'personal', 'published']),
  decision: z.enum(['VALID', 'INVALID']),
  expectedStatus: z.enum(['PENDING', 'VALID']),
  basis: z.enum(['official_image', 'independent_source', 'direct_confirmation', 'incorrect_reading', 'no_longer_valid']),
}) satisfies z.ZodType<ImageContactReview>;

const lookupRequestBodySchema = z.strictObject({
  actionKind: z.enum(['discover', 'enrich', 'verify']).default('discover'),
  requestFreshPaid: z.boolean().optional().default(false),
  note: z.string().trim().max(500).optional(),
});

const decideLookupSchema = z.strictObject({
  executeNow: z.boolean().optional().default(false),
  decisionNote: z.string().trim().max(500).optional(),
});

const resolveUncertainSchema = z.strictObject({
  decisionNote: z.string().trim().max(500).optional(),
});

/** 付费找人 EXECUTING 超过 10 分钟视为结果不确定（如服务重启中断），自动转为 EXECUTION_UNCERTAIN 且不自动重放。 */
export const LOOKUP_EXECUTING_TTL_MS = 10 * 60_000;

async function expireStaleExecutingRequests(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  filter?: { id?: string; leadId?: string },
): Promise<number> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - LOOKUP_EXECUTING_TTL_MS);
  const res = await tx.contactLookupRequest.updateMany({
    where: {
      workspaceId,
      status: 'EXECUTING',
      updatedAt: { lte: cutoff },
      ...(filter?.id ? { id: filter.id } : {}),
      ...(filter?.leadId ? { leadId: filter.leadId } : {}),
    },
    data: {
      status: 'EXECUTION_UNCERTAIN',
      decidedAt: now,
      updatedAt: now,
    },
  });
  return res.count;
}

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

function assignmentRequired(): never {
  throw new ForbiddenException({
    error: {
      code: 'LEAD_ASSIGNMENT_REQUIRED',
      message: '该线索已分配给其他成员负责，联系人公开职务、来源与联系人查找请求仅负责人和管理员可用',
    },
  });
}

function requireLookupBuyer(pkg: Record<string, unknown>, companyId: string) {
  if (followupUuid(followupRecord(pkg.company)?.canonical_company_id) !== companyId ||
      !hasPackagePublicContactAccess(pkg) || pkg.status === 'REJECTED') {
    throw new ConflictException({
      error: { code: 'CONTACT_ACCESS_RESTRICTED', message: '线索主体已变化或当前受限，不能发起联系人查找' },
    });
  }
  const fit = followupRecord(pkg.fit);
  const streaming = fit && ['buyerRunId', 'buyerVerification', 'buyerContactEligible'].some(key => Object.hasOwn(fit, key));
  if (fit?.verdict !== 'match' || (streaming &&
      (followupRecord(fit.buyerVerification)?.status !== 'verified' || fit.buyerContactEligible !== true))) {
    throw new ConflictException({
      error: { code: 'BUYER_NOT_ELIGIBLE', message: '请刷新线索，确认买家核实依据及交付名单仍然有效。' },
    });
  }
}

function serializeLookupRequest(row: {
  id: string;
  leadId: string;
  canonicalCompanyId: string;
  companyName: string | null;
  requesterUserId: string;
  actionKind: string;
  note: string | null;
  status: string;
  reusedCount: number;
  reusedSummary: unknown;
  requiresPaidExecution: boolean;
  decidedByUserId: string | null;
  decisionNote: string | null;
  decidedAt: Date | null;
  executedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  const effectiveStatus =
    row.status === 'EXECUTING' && row.updatedAt.getTime() <= Date.now() - LOOKUP_EXECUTING_TTL_MS
      ? 'EXECUTION_UNCERTAIN'
      : row.status;
  return {
    id: row.id,
    leadId: row.leadId,
    canonicalCompanyId: row.canonicalCompanyId,
    companyName: row.companyName,
    requesterUserId: row.requesterUserId,
    actionKind: row.actionKind,
    note: row.note,
    status: effectiveStatus,
    reusedCount: row.reusedCount,
    reusedSummary: row.reusedSummary ?? null,
    requiresPaidExecution: row.requiresPaidExecution,
    decidedByUserId: row.decidedByUserId,
    decisionNote: row.decisionNote,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    executedAt: row.executedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * 成员权限放宽（K 组：S-153、S-154、S-156、S-158）：
 * - S-153：获分配成员查看决策人已公开职务与来源（不含受限个人联系方式）；
 * - S-154：获分配成员查看合规公开公司渠道（未分配线索与跨空间一律不可见）；
 * - S-156：获分配成员发起联系人查找请求，优先自动复用已有结果，新增费用需管理员授权；
 * - S-158：成员查看自己获分配范围的脱敏周报汇总，原始 CSV 导出仍限管理员。
 */
@Controller('api/followup')
@UseGuards(TenantGuard)
export class MemberContactsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: EngineHttp,
    private readonly audit: AuditService,
    @Optional() private readonly realtime?: RealtimeEventsService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  private async fetchLiveLeadPackage(tenant: TenantRequestContext, leadId: string): Promise<Record<string, unknown>> {
    let result;
    try {
      result = await this.engine.call(tenant, 'GET', `/leads/${encodeURIComponent(leadId)}/package`, {
        timeoutMs: 10_000,
        redirect: 'error',
      });
    } catch {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '无法读取该线索档案' } });
    }
    if (result.status >= 400) {
      throw this.engine.clientException(result.status, result.body, result.headers);
    }
    const pkg = followupRecord(followupRecord(result.body)?.data);
    if (!pkg || followupUuid(pkg.lead_id) !== leadId) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该线索档案不存在' } });
    }
    return pkg;
  }

  @Post('leads/:leadId/image-contacts/review')
  @Header('Cache-Control', 'no-store')
  async reviewImageContact(@Req() req: Request, @Param('leadId') rawId: string, @Body() raw: unknown) {
    const { workspaceId, userId } = req.tenant!;
    const leadId = followupUuid(rawId) ?? invalid('leadId 必须是有效的 UUID');
    const parsed = reviewBody.safeParse(raw);
    if (!parsed.success || (parsed.data.decision === 'VALID' && (parsed.data.kind === 'published' ||
        parsed.data.expectedStatus !== 'PENDING' || ['incorrect_reading', 'no_longer_valid'].includes(parsed.data.basis)))) {
      throw new BadRequestException({ error: { code: 'IMAGE_REVIEW_INVALID' } });
    }
    const input = parsed.data;
    const access = await this.prisma.withWorkspace(workspaceId, tx =>
      resolveMemberLeadAssignment(tx, workspaceId, userId, { leadId }));
    if (!access.isAdmin && (!access.assigned || input.kind !== 'company')) {
      throw new ForbiddenException({ error: { code: 'IMAGE_REVIEW_FORBIDDEN' } });
    }
    if (!access.isAdmin) {
      const pkg = await this.fetchLiveLeadPackage(req.tenant!, leadId);
      const row = filterCompliantCompanyChannels(pkg).companyChannels.find(ch => ch.imageReviewId === input.targetId);
      if (!row) throw new NotFoundException({ error: { code: 'IMAGE_CONTACT_NOT_FOUND' } });
      if ((row.status === 'VALID' ? 'VALID' : 'PENDING') !== input.expectedStatus) {
        throw new ConflictException({ error: { code: 'IMAGE_REVIEW_CONFLICT' } });
      }
      const current = await this.prisma.withWorkspace(workspaceId, tx =>
        resolveMemberLeadAssignment(tx, workspaceId, userId, { leadId }));
      if (!current.assigned || current.isAdmin) throw new ForbiddenException({ error: { code: 'IMAGE_REVIEW_FORBIDDEN' } });
    }
    const actor = { workspaceId, userId, role: access.isAdmin ? 'admin' as const : 'member' as const };
    let result;
    try {
      result = await this.engine.reviewImageContact(actor, leadId, input);
    } catch {
      throw new GatewayTimeoutException({ error: { code: 'IMAGE_REVIEW_UNCERTAIN' } });
    }
    if (result.status >= 400) throw this.engine.clientException(result.status, result.body, result.headers);
    const data = followupRecord(followupRecord(result.body)?.data);
    if (data?.status !== input.decision || typeof data.changed !== 'boolean') {
      throw new GatewayTimeoutException({ error: { code: 'IMAGE_REVIEW_UNCERTAIN' } });
    }
    return { data: { status: input.decision, changed: data.changed } };
  }

  /** S-153 & S-154：获分配成员读取决策人已公开职务、来源与合规公开公司渠道（零个人 PII）。 */
  @Get('leads/:leadId/member-contacts')
  @Header('Cache-Control', 'no-store')
  async memberLeadContacts(@Req() req: Request, @Param('leadId') rawLeadId: string) {
    const tenant = req.tenant!;
    const leadId = followupUuid(rawLeadId) ?? invalid('leadId 必须是有效的 UUID');
    const pkg = await this.fetchLiveLeadPackage(tenant, leadId);
    const company = followupRecord(pkg.company);
    const buyerCompanyId = followupUuid(company?.canonical_company_id);

    const local = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const assignment = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
        leadId,
        buyerCompanyId,
      });
      if (!assignment.canAccessLead) return { assignment, qualified: null, requests: [] };
      await expireStaleExecutingRequests(tx, tenant.workspaceId, { leadId });
      const [qualified, requests] = await Promise.all([
        tx.qualifiedLead.findFirst({
          where: { workspaceId: tenant.workspaceId, leadId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { snapshot: true, createdAt: true },
        }),
        tx.contactLookupRequest.findMany({
          where: {
            workspaceId: tenant.workspaceId,
            leadId,
            ...(assignment.isAdmin ? {} : { requesterUserId: tenant.userId }),
          },
          orderBy: [{ createdAt: 'desc' }],
          take: 20,
        }),
      ]);
      return { assignment, qualified, requests };
    });

    if (!local.assignment.canAccessLead) {
      assignmentRequired();
    }

    const accessAllowed = hasPackagePublicContactAccess(pkg);
    if (!accessAllowed) {
      return {
        data: {
          leadId,
          canonicalCompanyId: buyerCompanyId,
          assigned: local.assignment.assigned,
          hasAssignedOwner: local.assignment.hasAssignedOwner,
          canAccessLead: local.assignment.canAccessLead,
          restricted: true,
          personalContactsAllowed: local.assignment.isAdmin,
          roles: [],
          sources: [],
          companyChannels: [],
          socialProfiles: [],
          publishedNumberSummary: null,
          lookupRequests: local.requests.map(serializeLookupRequest),
        },
      };
    }

    const deliveredEnvelope = await withQualifiedDelivery(this.prisma, tenant.workspaceId, leadId, { data: pkg });
    const currentPkg = followupRecord(followupRecord(deliveredEnvelope)?.data) ?? pkg;
    // The projection read crosses a transaction boundary. Recheck ownership
    // before releasing either the portal or its official source.
    const hasPortal = Array.isArray(currentPkg.company_channels) &&
      currentPkg.company_channels.some(row => followupRecord(row)?.channel === 'supplier_portal');
    if (hasPortal && local.assignment.assigned) {
      const current = await this.prisma.withWorkspace(tenant.workspaceId, tx =>
        resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, { leadId, buyerCompanyId }));
      if (!current.assigned || current.membershipId !== local.assignment.membershipId) assignmentRequired();
    }
    const filteredPkg = scopeSupplierPortals(currentPkg, local.assignment.assigned);
    const roles = extractPublicRolesFromSnapshot(local.qualified?.snapshot);
    const sources = extractPublicSourcesFromPackage(filteredPkg);
    const { companyChannels, socialProfiles } = filterCompliantCompanyChannels(filteredPkg);
    const publishedNumberSummary = followupRecord(filteredPkg.published_number_summary);

    return {
      data: {
        leadId,
        canonicalCompanyId: buyerCompanyId,
        assigned: local.assignment.assigned,
        hasAssignedOwner: local.assignment.hasAssignedOwner,
        canAccessLead: local.assignment.canAccessLead,
        restricted: false,
        personalContactsAllowed: local.assignment.isAdmin,
        roles,
        sources,
        companyChannels,
        socialProfiles,
        publishedNumberSummary: publishedNumberSummary ?? null,
        lookupRequests: local.requests.map(serializeLookupRequest),
      },
    };
  }

  /** S-156：获分配成员发起联系人查找请求，优先自动复用已有结果，产生新费用需管理员授权。 */
  @Post('leads/:leadId/contact-lookup-requests')
  async createLookupRequest(
    @Req() req: Request,
    @Param('leadId') rawLeadId: string,
    @Body() rawBody: unknown,
  ) {
    const tenant = req.tenant!;
    const leadId = followupUuid(rawLeadId) ?? invalid('leadId 必须是有效的 UUID');
    const parsed = lookupRequestBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) invalid('联系人查找请求参数不合法');
    const { actionKind, requestFreshPaid, note } = parsed.data;

    const pkg = await this.fetchLiveLeadPackage(tenant, leadId);
    const company = followupRecord(pkg.company);
    const canonicalCompanyId = followupUuid(company?.canonical_company_id);
    if (!canonicalCompanyId) {
      throw new ConflictException({
        error: { code: 'COMPANY_REFERENCE_MISSING', message: '该线索缺少有效的买家主体标识' },
      });
    }
    if (!hasPackagePublicContactAccess(pkg)) {
      throw new ConflictException({
        error: { code: 'CONTACT_ACCESS_RESTRICTED', message: '该线索处于禁联或制裁受限状态，不能发起联系人查找' },
      });
    }
    const companyName = typeof company?.name === 'string' ? company.name.trim().slice(0, 200) || null : null;

    const { outcome, adminUserIds } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const assignment = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
        leadId,
        buyerCompanyId: canonicalCompanyId,
      });
      if (!assignment.canAccessLead || !assignment.membershipId) {
        assignmentRequired();
      }

      const qualified = await tx.qualifiedLead.findFirst({
        where: { workspaceId: tenant.workspaceId, leadId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { snapshot: true },
      });
      const existingRoles = extractPublicRolesFromSnapshot(qualified?.snapshot);
      const { companyChannels } = filterCompliantCompanyChannels(pkg);

      // 自动复用已有结果：当 actionKind 为 discover 且已有决策人记录且未显式要求新付费查找时直接复用。
      if (actionKind === 'discover' && existingRoles.length > 0 && !requestFreshPaid) {
        const reused = await tx.contactLookupRequest.create({
          data: {
            id: randomUUID(),
            workspaceId: tenant.workspaceId,
            leadId,
            canonicalCompanyId,
            companyName,
            requesterUserId: tenant.userId,
            requesterMembershipId: assignment.membershipId,
            actionKind,
            note: note || null,
            status: 'REUSED_EXISTING',
            reusedCount: existingRoles.length,
            reusedSummary: {
              publicRoleCount: existingRoles.length,
              companyChannelCount: companyChannels.length,
            } satisfies Prisma.InputJsonObject,
            requiresPaidExecution: false,
          },
        });
        return {
          outcome: { reusedExisting: true, deduplicated: false, request: reused, roles: existingRoles },
          adminUserIds: [] as string[],
        };
      }

      // 即使未显式要求新付费查找，复用落空也会转为付费申请。
      requireLookupBuyer(pkg, canonicalCompanyId);
      // 先将超过 10 分钟未返回的 EXECUTING 转为 EXECUTION_UNCERTAIN（不自动重放），并避免重复提交新的付费申请。
      await expireStaleExecutingRequests(tx, tenant.workspaceId, { leadId });
      // 防止同一线索同类操作重复堆积待授权、执行中或结果不确定的申请；命中他人申请时脱敏，不泄露他人备注与用户 ID。
      const existingPending = await tx.contactLookupRequest.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          leadId,
          actionKind,
          status: { in: ['PENDING_APPROVAL', 'EXECUTING', 'EXECUTION_UNCERTAIN'] },
        },
        orderBy: [{ createdAt: 'desc' }],
      });
      if (existingPending) {
        const sanitizedExisting =
          tenant.role === 'admin' || existingPending.requesterUserId === tenant.userId
            ? existingPending
            : {
                ...existingPending,
                requesterUserId: '',
                note: null,
              };
        return {
          outcome: { reusedExisting: false, deduplicated: true, request: sanitizedExisting, roles: existingRoles },
          adminUserIds: [] as string[],
        };
      }

      const created = await tx.contactLookupRequest.create({
        data: {
          id: randomUUID(),
          workspaceId: tenant.workspaceId,
          leadId,
          canonicalCompanyId,
          companyName,
          requesterUserId: tenant.userId,
          requesterMembershipId: assignment.membershipId,
          actionKind,
          note: note || null,
          status: 'PENDING_APPROVAL',
          reusedCount: existingRoles.length,
          reusedSummary: {
            publicRoleCount: existingRoles.length,
            companyChannelCount: companyChannels.length,
          } satisfies Prisma.InputJsonObject,
          requiresPaidExecution: true,
        },
      });

      const admins = await tx.membership.findMany({
        where: { workspaceId: tenant.workspaceId, status: 'active', role: 'admin', user: { status: 'active' } },
        select: { userId: true },
      });
      const adminIds = admins.map((a) => a.userId).filter((uid) => uid !== tenant.userId);
      if (adminIds.length > 0) {
        const label = companyName ?? leadId.slice(0, 8);
        await tx.notification.createMany({
          data: adminIds.map((userId) => ({
            workspaceId: tenant.workspaceId,
            userId,
            type: CONTACT_LOOKUP_REQUEST_NOTIFICATION,
            refId: leadId,
            title: `成员提交了「${label}」的联系人查找授权请求，请前往联系人面板审批`,
            titleEn: `A member requested paid contact lookup approval for ${label}.`,
          })),
        });
      }

      return {
        outcome: { reusedExisting: false, deduplicated: false, request: created, roles: existingRoles },
        adminUserIds: adminIds,
      };
    });

    for (const adminId of adminUserIds) {
      this.realtime?.refreshRecipient(tenant.workspaceId, adminId);
    }

    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: outcome.reusedExisting ? 'contacts.lookup_request.reused' : 'contacts.lookup_request.submit',
      target: outcome.request.id,
      detail: { leadId, canonicalCompanyId, actionKind, requiresPaidExecution: outcome.request.requiresPaidExecution },
    });

    return {
      data: {
        reusedExisting: outcome.reusedExisting,
        deduplicated: outcome.deduplicated,
        request: serializeLookupRequest(outcome.request),
        roles: outcome.roles,
      },
    };
  }

  /** S-156：查询联系人查找请求列表（管理员看全空间，成员仅看本人发起且已分配的线索）。 */
  @Get('contact-lookup-requests')
  @Header('Cache-Control', 'no-store')
  async listLookupRequests(
    @Req() req: Request,
    @Query('status') status?: string,
    @Query('leadId') rawLeadId?: string,
  ) {
    const tenant = req.tenant!;
    const leadId = rawLeadId ? followupUuid(rawLeadId) ?? invalid('leadId 必须是 UUID') : undefined;
    const allowedStatuses = new Set([
      'REUSED_EXISTING',
      'PENDING_APPROVAL',
      'EXECUTING',
      'APPROVED',
      'EXECUTED',
      'EXECUTION_UNCERTAIN',
      'VERIFIED_CLOSED',
      'REJECTED',
    ]);
    if (status && !allowedStatuses.has(status)) invalid('status 参数不合法');

    const rows = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await expireStaleExecutingRequests(tx, tenant.workspaceId, leadId ? { leadId } : undefined);
      if (tenant.role !== 'admin') {
        if (leadId) {
          const assignment = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, { leadId });
          if (!assignment.canAccessLead) assignmentRequired();
        }
        return tx.contactLookupRequest.findMany({
          where: {
            workspaceId: tenant.workspaceId,
            requesterUserId: tenant.userId,
            ...(leadId ? { leadId } : {}),
            ...(status ? { status } : {}),
          },
          orderBy: [{ createdAt: 'desc' }],
          take: 50,
        });
      }
      return tx.contactLookupRequest.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          ...(leadId ? { leadId } : {}),
          ...(status ? { status } : {}),
        },
        orderBy: [{ createdAt: 'desc' }],
        take: 100,
      });
    });

    return { data: rows.map(serializeLookupRequest) };
  }

  // Read the engine outside the transaction. Recheck ownership and claim the same row by CAS below.
  private async lookupForDecision(
    tenant: TenantRequestContext, requestId: string, expected: 'PENDING_APPROVAL' | 'EXECUTION_UNCERTAIN',
  ) {
    const current = await this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      await expireStaleExecutingRequests(tx, tenant.workspaceId, { id: requestId });
      return tx.contactLookupRequest.findFirst({ where: { id: requestId, workspaceId: tenant.workspaceId } });
    });
    if (current?.status === expected) {
      const pkg = await this.fetchLiveLeadPackage(tenant, current.leadId);
      requireLookupBuyer(pkg, current.canonicalCompanyId);
    }
    return current;
  }

  private async lookupClaimWhere(
    tx: Prisma.TransactionClient, tenant: TenantRequestContext,
    current: { id: string; leadId: string; canonicalCompanyId: string; requesterUserId: string;
      requesterMembershipId: string; status: string; actionKind: string; updatedAt: Date },
  ) {
    const { id, leadId, canonicalCompanyId, requesterUserId, requesterMembershipId, status, actionKind, updatedAt } = current;
    const { workspaceId } = tenant;
    const actor = await resolveMemberLeadAssignment(tx, workspaceId, tenant.userId, {});
    if (!actor.isAdmin) {
      throw new ForbiddenException({ error: { code: 'ADMIN_REQUIRED', message: '该操作需要管理员权限' } });
    }
    const access = requesterUserId === tenant.userId ? actor : await resolveMemberLeadAssignment(tx, workspaceId, requesterUserId, {
      leadId, buyerCompanyId: canonicalCompanyId,
    });
    if (!access.canAccessLead || access.membershipId !== requesterMembershipId) assignmentRequired();
    return { id, workspaceId, leadId, canonicalCompanyId, requesterUserId, requesterMembershipId, status, actionKind, updatedAt };
  }

  /**
   * 公共执行步骤：在请求已被原子占位为 EXECUTING（updatedAt = claimAt）后，
   * 携带稳定的 attemptId（请求主键 UUID）与 Idempotency-Key 调用引擎付费接口。
   */
  private async executeClaimedLookup(
    tenant: TenantRequestContext,
    existing: {
      id: string;
      leadId: string;
      canonicalCompanyId: string;
      companyName: string | null;
      requesterUserId: string;
      actionKind: string;
    },
    options: { claimAt: Date; decisionNote: string | null; isRetry: boolean },
  ) {
    const { claimAt, decisionNote, isRetry } = options;
    const enginePath = existing.actionKind === 'discover'
      ? `/canonical-companies/${encodeURIComponent(existing.canonicalCompanyId)}/discover-contacts`
      : `/canonical-companies/${encodeURIComponent(existing.canonicalCompanyId)}/enrich-contacts`;
    const attemptPassthroughEnabled = Boolean(
      this.config?.ENGINE_DISCOVER_ATTEMPT_ID_ENABLED || this.config?.ENGINE_RETRY_ATTEMPT_ID_ENABLED,
    );
    const rawPayload = existing.actionKind === 'discover'
      ? { leadId: existing.leadId, ...(attemptPassthroughEnabled ? { attemptId: existing.id } : {}) }
      : { leadId: existing.leadId, attemptId: existing.id };
    const body = injectPlatformLawfulBasis(rawPayload);
    const idempotencyKey = `contact-lookup:${existing.id}`;

    let res;
    try {
      res = await this.engine.call(tenant, 'POST', enginePath, {
        body,
        headers: { 'idempotency-key': idempotencyKey },
        timeoutMs: 240_000,
      });
    } catch {
      // 网络中断或超时不能回退为 PENDING_APPROVAL，避免上游已扣费后被再次触发。
      const uncertainAt = new Date();
      await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        tx.contactLookupRequest.updateMany({
          where: { id: existing.id, workspaceId: tenant.workspaceId, status: 'EXECUTING', updatedAt: claimAt },
          data: { status: 'EXECUTION_UNCERTAIN', decidedAt: uncertainAt, updatedAt: uncertainAt },
        }),
      );
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'contacts.lookup_request.execution_uncertain',
        target: existing.id,
        detail: { leadId: existing.leadId, actionKind: existing.actionKind, isRetry, reason: 'network_or_timeout' },
      });
      throw new GatewayTimeoutException({
        error: {
          code: 'LOOKUP_EXECUTION_UNCERTAIN',
          message: '付费联系人查找超时或上游无响应，请求已锁定为待核实，请先核实是否已经返回联系人结果，再决定关闭或重新执行',
        },
      });
    }

    if (res.status >= 400) {
      const uncertainUpstream = res.status >= 500 || res.status === 408 || res.status === 409 || res.status === 429;
      const now = new Date();
      if (uncertainUpstream) {
        await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
          tx.contactLookupRequest.updateMany({
            where: { id: existing.id, workspaceId: tenant.workspaceId, status: 'EXECUTING', updatedAt: claimAt },
            data: { status: 'EXECUTION_UNCERTAIN', decidedAt: now, updatedAt: now },
          }),
        );
        await this.audit.record({
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: 'contacts.lookup_request.execution_uncertain',
          target: existing.id,
          detail: { leadId: existing.leadId, actionKind: existing.actionKind, isRetry, upstreamStatus: res.status },
        });
      } else if (isRetry) {
        // 重新执行遇到明确 4xx：仍保持待核实，避免丢失上次结果未确认的历史状态。
        await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
          tx.contactLookupRequest.updateMany({
            where: { id: existing.id, workspaceId: tenant.workspaceId, status: 'EXECUTING', updatedAt: claimAt },
            data: { status: 'EXECUTION_UNCERTAIN', updatedAt: now },
          }),
        );
      } else {
        // 首次执行遇到明确前置 4xx 校验失败（未进入扣费执行）：恢复为 PENDING_APPROVAL，避免永久锁死。
        await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
          tx.contactLookupRequest.updateMany({
            where: { id: existing.id, workspaceId: tenant.workspaceId, status: 'EXECUTING', updatedAt: claimAt },
            data: { status: 'PENDING_APPROVAL', decidedByUserId: null, decisionNote: null, updatedAt: now },
          }),
        );
      }
      throw this.engine.clientException(res.status, res.body, res.headers);
    }

    const executedAt = new Date();
    const executionResult = followupRecord(res.body)?.data ?? null;
    const updated = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const finalized = await tx.contactLookupRequest.updateMany({
        where: { id: existing.id, workspaceId: tenant.workspaceId, status: 'EXECUTING', updatedAt: claimAt },
        data: {
          status: 'EXECUTED',
          decidedByUserId: tenant.userId,
          decisionNote: decisionNote || null,
          decidedAt: executedAt,
          executedAt,
          updatedAt: executedAt,
        },
      });
      const row = await tx.contactLookupRequest.findFirstOrThrow({
        where: { id: existing.id, workspaceId: tenant.workspaceId },
      });
      if (finalized.count > 0 && existing.requesterUserId !== tenant.userId) {
        const label = existing.companyName ?? existing.leadId.slice(0, 8);
        await tx.notification.create({
          data: {
            workspaceId: tenant.workspaceId,
            userId: existing.requesterUserId,
            type: CONTACT_LOOKUP_DECIDED_NOTIFICATION,
            refId: existing.leadId,
            title: `管理员已批准并执行「${label}」的联系人查找请求`,
            titleEn: `An admin approved and ran your contact lookup request for ${label}.`,
          },
        });
      }
      return row;
    });

    if (existing.requesterUserId !== tenant.userId) {
      this.realtime?.refreshRecipient(tenant.workspaceId, existing.requesterUserId);
    }
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: isRetry ? 'contacts.lookup_request.retry_execute' : 'contacts.lookup_request.approve',
      target: existing.id,
      detail: {
        leadId: existing.leadId,
        actionKind: existing.actionKind,
        executed: true,
        isRetry,
        attemptId: existing.id,
        idempotencyKey,
      },
    });

    return {
      data: {
        request: serializeLookupRequest(updated),
        ...(executionResult !== null ? { executionResult } : {}),
      },
    };
  }

  /** S-156：管理员批准成员的联系人查找请求（条件更新原子占位 + 稳定幂等键，防止并发与超时重复扣费）。 */
  @Post('contact-lookup-requests/:requestId/approve')
  @UseGuards(AdminGuard)
  async approveLookupRequest(
    @Req() req: Request,
    @Param('requestId') rawId: string,
    @Body() rawBody: unknown,
  ) {
    const tenant = req.tenant!;
    const requestId = followupUuid(rawId) ?? invalid('requestId 必须是 UUID');
    const parsed = decideLookupSchema.safeParse(rawBody ?? {});
    if (!parsed.success) invalid('审批参数不合法');
    const { executeNow, decisionNote } = parsed.data;

    // 第一步：先收敛超过 10 分钟的 EXECUTING，再用条件更新占住 PENDING_APPROVAL 行，防止并发双点或超时自动重放。
    const current = await this.lookupForDecision(tenant, requestId, 'PENDING_APPROVAL');
    const claimResult = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      if (!current) return { kind: 'not_found' as const };
      if (current.status !== 'PENDING_APPROVAL') {
        return { kind: 'already_handled' as const, status: current.status };
      }

      const shouldExecute = executeNow && (current.actionKind === 'discover' || current.actionKind === 'enrich');
      const claimAt = new Date();
      const claimed = await tx.contactLookupRequest.updateMany({
        where: await this.lookupClaimWhere(tx, tenant, current),
        data: shouldExecute
          ? {
              status: 'EXECUTING',
              decidedByUserId: tenant.userId,
              decisionNote: decisionNote || null,
              updatedAt: claimAt,
            }
          : {
              status: 'APPROVED',
              decidedByUserId: tenant.userId,
              decisionNote: decisionNote || null,
              decidedAt: claimAt,
              updatedAt: claimAt,
            },
      });
      if (claimed.count === 0) {
        const fresh = await tx.contactLookupRequest.findFirst({
          where: { id: current.id, workspaceId: tenant.workspaceId },
          select: { status: true },
        });
        return { kind: 'already_handled' as const, status: fresh?.status ?? 'EXECUTING' };
      }

      if (!shouldExecute) {
        const updated = await tx.contactLookupRequest.findFirstOrThrow({
          where: { id: current.id, workspaceId: tenant.workspaceId },
        });
        if (current.requesterUserId !== tenant.userId) {
          const label = current.companyName ?? current.leadId.slice(0, 8);
          await tx.notification.create({
            data: {
              workspaceId: tenant.workspaceId,
              userId: current.requesterUserId,
              type: CONTACT_LOOKUP_DECIDED_NOTIFICATION,
              refId: current.leadId,
              title: `管理员已批准「${label}」的联系人查找请求`,
              titleEn: `An admin approved your contact lookup request for ${label}.`,
            },
          });
        }
        return { kind: 'approved_only' as const, row: updated };
      }
      return { kind: 'claimed_for_execution' as const, row: current, claimAt };
    });

    if (claimResult.kind === 'not_found') {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '找不到对应的联系人查找请求' } });
    }
    if (claimResult.kind === 'already_handled') {
      if (claimResult.status === 'EXECUTING') {
        throw new ConflictException({
          error: { code: 'LOOKUP_ALREADY_EXECUTING', message: '该联系人查找请求正在执行中，请勿重复发起付费查找' },
        });
      }
      if (claimResult.status === 'EXECUTION_UNCERTAIN') {
        throw new ConflictException({
          error: {
            code: 'LOOKUP_EXECUTION_UNCERTAIN',
            message: '上次付费查找超时或结果未确认，请先核实是否已经返回联系人结果，再决定关闭或重新执行',
          },
        });
      }
      throw new ConflictException({ error: { code: 'REQUEST_ALREADY_DECIDED', message: '该请求已处理，无需重复审批' } });
    }

    if (claimResult.kind === 'approved_only') {
      const updated = claimResult.row;
      if (updated.requesterUserId !== tenant.userId) {
        this.realtime?.refreshRecipient(tenant.workspaceId, updated.requesterUserId);
      }
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'contacts.lookup_request.approve',
        target: updated.id,
        detail: { leadId: updated.leadId, actionKind: updated.actionKind, executed: false },
      });
      return { data: { request: serializeLookupRequest(updated) } };
    }

    return this.executeClaimedLookup(tenant, claimResult.row, {
      claimAt: claimResult.claimAt,
      decisionNote: decisionNote || null,
      isRetry: false,
    });
  }

  /**
   * S-156 恢复操作 1（EXECUTION_UNCERTAIN）：管理员核实结果后关闭该待核实请求，标记结束并在说明中记录「已核实」。
   */
  @Post('contact-lookup-requests/:requestId/close')
  @UseGuards(AdminGuard)
  async closeUncertainLookupRequest(
    @Req() req: Request,
    @Param('requestId') rawId: string,
    @Body() rawBody: unknown,
  ) {
    const tenant = req.tenant!;
    const requestId = followupUuid(rawId) ?? invalid('requestId 必须是 UUID');
    const parsed = resolveUncertainSchema.safeParse(rawBody ?? {});
    if (!parsed.success) invalid('关闭参数不合法');
    const rawNote = parsed.data.decisionNote?.trim() ?? '';
    const verifiedNote = rawNote
      ? (rawNote.includes('已核实') ? rawNote : `已核实：${rawNote}`).slice(0, 500)
      : '已核实，关闭该待核实请求';

    const result = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await expireStaleExecutingRequests(tx, tenant.workspaceId, { id: requestId });
      const current = await tx.contactLookupRequest.findFirst({
        where: { id: requestId, workspaceId: tenant.workspaceId },
      });
      if (!current) return { kind: 'not_found' as const };
      if (current.status === 'EXECUTING') return { kind: 'executing' as const };
      if (current.status !== 'EXECUTION_UNCERTAIN') {
        return { kind: 'not_uncertain' as const, status: current.status };
      }

      const now = new Date();
      const claimed = await tx.contactLookupRequest.updateMany({
        where: { id: current.id, workspaceId: tenant.workspaceId, status: 'EXECUTION_UNCERTAIN' },
        data: {
          status: 'VERIFIED_CLOSED',
          decidedByUserId: tenant.userId,
          decisionNote: verifiedNote,
          decidedAt: now,
          updatedAt: now,
        },
      });
      if (claimed.count === 0) {
        const fresh = await tx.contactLookupRequest.findFirst({
          where: { id: current.id, workspaceId: tenant.workspaceId },
          select: { status: true },
        });
        return fresh?.status === 'EXECUTING'
          ? { kind: 'executing' as const }
          : { kind: 'not_uncertain' as const, status: fresh?.status ?? 'VERIFIED_CLOSED' };
      }

      const row = await tx.contactLookupRequest.findFirstOrThrow({
        where: { id: current.id, workspaceId: tenant.workspaceId },
      });
      if (current.requesterUserId !== tenant.userId) {
        const label = current.companyName ?? current.leadId.slice(0, 8);
        await tx.notification.create({
          data: {
            workspaceId: tenant.workspaceId,
            userId: current.requesterUserId,
            type: CONTACT_LOOKUP_DECIDED_NOTIFICATION,
            refId: current.leadId,
            title: `管理员已核实并关闭「${label}」的联系人查找请求`,
            titleEn: `An admin verified and closed your contact lookup request for ${label}.`,
          },
        });
      }
      return { kind: 'closed' as const, row };
    });

    if (result.kind === 'not_found') {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '找不到对应的联系人查找请求' } });
    }
    if (result.kind === 'executing') {
      throw new ConflictException({
        error: { code: 'LOOKUP_ALREADY_EXECUTING', message: '该请求正在执行中，无法关闭' },
      });
    }
    if (result.kind === 'not_uncertain') {
      throw new ConflictException({
        error: { code: 'REQUEST_ALREADY_DECIDED', message: '只有结果待核实的请求才能执行核实后关闭' },
      });
    }

    const updated = result.row;
    if (updated.requesterUserId !== tenant.userId) {
      this.realtime?.refreshRecipient(tenant.workspaceId, updated.requesterUserId);
    }
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'contacts.lookup_request.verify_close',
      target: updated.id,
      detail: { leadId: updated.leadId, actionKind: updated.actionKind, decisionNote: verifiedNote },
    });

    return { data: { request: serializeLookupRequest(updated) } };
  }

  /**
   * S-156 恢复操作 2（EXECUTION_UNCERTAIN）：管理员确认未返回结果后，复用原 attemptId 和 Idempotency-Key 走同一占位流程重新执行。
   */
  @Post('contact-lookup-requests/:requestId/retry')
  @UseGuards(AdminGuard)
  async retryUncertainLookupRequest(
    @Req() req: Request,
    @Param('requestId') rawId: string,
    @Body() rawBody: unknown,
  ) {
    const tenant = req.tenant!;
    const requestId = followupUuid(rawId) ?? invalid('requestId 必须是 UUID');
    const parsed = resolveUncertainSchema.safeParse(rawBody ?? {});
    if (!parsed.success) invalid('重新执行参数不合法');
    const decisionNote = parsed.data.decisionNote?.trim() || null;

    const current = await this.lookupForDecision(tenant, requestId, 'EXECUTION_UNCERTAIN');
    const claimResult = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      if (!current) return { kind: 'not_found' as const };
      if (current.status === 'EXECUTING') return { kind: 'executing' as const };
      if (current.status !== 'EXECUTION_UNCERTAIN') {
        return { kind: 'not_uncertain' as const, status: current.status };
      }
      if (current.actionKind !== 'discover' && current.actionKind !== 'enrich') {
        return { kind: 'unsupported_action' as const };
      }

      const claimAt = new Date();
      const claimed = await tx.contactLookupRequest.updateMany({
        where: await this.lookupClaimWhere(tx, tenant, current),
        data: {
          status: 'EXECUTING',
          decidedByUserId: tenant.userId,
          ...(decisionNote ? { decisionNote } : {}),
          updatedAt: claimAt,
        },
      });
      if (claimed.count === 0) {
        const fresh = await tx.contactLookupRequest.findFirst({
          where: { id: current.id, workspaceId: tenant.workspaceId },
          select: { status: true },
        });
        return fresh?.status === 'EXECUTING'
          ? { kind: 'executing' as const }
          : { kind: 'not_uncertain' as const, status: fresh?.status ?? 'EXECUTED' };
      }
      return { kind: 'claimed_for_retry' as const, row: current, claimAt };
    });

    if (claimResult.kind === 'not_found') {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '找不到对应的联系人查找请求' } });
    }
    if (claimResult.kind === 'executing') {
      throw new ConflictException({
        error: { code: 'LOOKUP_ALREADY_EXECUTING', message: '该联系人查找请求正在执行中，请勿重复发起付费查找' },
      });
    }
    if (claimResult.kind === 'not_uncertain') {
      throw new ConflictException({
        error: { code: 'REQUEST_ALREADY_DECIDED', message: '只有结果待核实的请求才能用同一防重复标识重新执行' },
      });
    }
    if (claimResult.kind === 'unsupported_action') {
      invalid('该请求类型不支持重新执行付费查找');
    }

    return this.executeClaimedLookup(tenant, claimResult.row, {
      claimAt: claimResult.claimAt,
      decisionNote: decisionNote ?? claimResult.row.decisionNote,
      isRetry: true,
    });
  }

  /** S-156：管理员驳回成员的联系人查找请求。 */
  @Post('contact-lookup-requests/:requestId/reject')
  @UseGuards(AdminGuard)
  async rejectLookupRequest(
    @Req() req: Request,
    @Param('requestId') rawId: string,
    @Body() rawBody: unknown,
  ) {
    const tenant = req.tenant!;
    const requestId = followupUuid(rawId) ?? invalid('requestId 必须是 UUID');
    const parsed = decideLookupSchema.safeParse(rawBody ?? {});
    if (!parsed.success) invalid('驳回参数不合法');
    const { decisionNote } = parsed.data;

    const result = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await expireStaleExecutingRequests(tx, tenant.workspaceId, { id: requestId });
      const current = await tx.contactLookupRequest.findFirst({
        where: { id: requestId, workspaceId: tenant.workspaceId },
      });
      if (!current) return { kind: 'not_found' as const };
      if (current.status !== 'PENDING_APPROVAL') {
        return { kind: 'already_handled' as const, status: current.status };
      }
      const claimed = await tx.contactLookupRequest.updateMany({
        where: { id: current.id, workspaceId: tenant.workspaceId, status: 'PENDING_APPROVAL' },
        data: {
          status: 'REJECTED',
          decidedByUserId: tenant.userId,
          decisionNote: decisionNote || null,
          decidedAt: new Date(),
        },
      });
      if (claimed.count === 0) {
        const fresh = await tx.contactLookupRequest.findFirst({
          where: { id: current.id, workspaceId: tenant.workspaceId },
          select: { status: true },
        });
        return { kind: 'already_handled' as const, status: fresh?.status ?? 'EXECUTING' };
      }
      const row = await tx.contactLookupRequest.findFirstOrThrow({
        where: { id: current.id, workspaceId: tenant.workspaceId },
      });
      if (current.requesterUserId !== tenant.userId) {
        const label = current.companyName ?? current.leadId.slice(0, 8);
        await tx.notification.create({
          data: {
            workspaceId: tenant.workspaceId,
            userId: current.requesterUserId,
            type: CONTACT_LOOKUP_DECIDED_NOTIFICATION,
            refId: current.leadId,
            title: `管理员已驳回「${label}」的联系人查找请求`,
            titleEn: `An admin declined your contact lookup request for ${label}.`,
          },
        });
      }
      return { kind: 'rejected' as const, row };
    });

    if (result.kind === 'not_found') {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '找不到对应的联系人查找请求' } });
    }
    if (result.kind === 'already_handled') {
      if (result.status === 'EXECUTING') {
        throw new ConflictException({
          error: { code: 'LOOKUP_ALREADY_EXECUTING', message: '该请求正在执行中，无法驳回' },
        });
      }
      if (result.status === 'EXECUTION_UNCERTAIN') {
        throw new ConflictException({
          error: {
            code: 'LOOKUP_EXECUTION_UNCERTAIN',
            message: '该请求执行结果尚未确认，请先核实是否已返回联系人结果，再选择「核实后关闭」或重新执行',
          },
        });
      }
      throw new ConflictException({ error: { code: 'REQUEST_ALREADY_DECIDED', message: '该请求已处理，无需重复操作' } });
    }

    const updated = result.row;
    if (updated.requesterUserId !== tenant.userId) {
      this.realtime?.refreshRecipient(tenant.workspaceId, updated.requesterUserId);
    }
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'contacts.lookup_request.reject',
      target: updated.id,
      detail: { leadId: updated.leadId, actionKind: updated.actionKind },
    });

    return { data: { request: serializeLookupRequest(updated) } };
  }

  /**
   * S-158：成员查看本人获分配范围的脱敏周报汇总（不含个人邮箱、电话、姓名，不提供 CSV 导出）。
   * 原始周报与作战清表 CSV 导出仍由 GET /api/reports/weekly 和 /api/reports/battle-csv 限管理员控制。
   */
  @Get('reports/weekly-summary')
  @Header('Cache-Control', 'no-store')
  async memberWeeklySummary(
    @Req() req: Request,
    @Query('week') rawWeek?: string,
    @Query('icpId') rawIcpId?: string,
  ) {
    const tenant = req.tenant!;
    const range = resolveIsoWeekRange(rawWeek);
    if (!range) invalid('week 参数必须为有效的 ISO 周格式，例如 2026-W50');
    const icpId = rawIcpId ? followupUuid(rawIcpId) ?? invalid('icpId 必须是 UUID') : undefined;

    const data = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const membership = await tx.membership.findFirst({
        where: { workspaceId: tenant.workspaceId, userId: tenant.userId, status: 'active', user: { status: 'active' } },
        select: { id: true, role: true },
      });
      if (!membership) {
        throw new ForbiddenException({ error: { code: 'FORBIDDEN', message: '无权查看该空间周报' } });
      }
      const isAdmin = membership.role === 'admin';

      const engagementWhere: Prisma.FollowupEngagementWhereInput = {
        workspaceId: tenant.workspaceId,
        ...(isAdmin ? {} : { ownerMembershipId: membership.id }),
        ...(icpId ? { productLineId: icpId } : {}),
      };
      const projectWhere: Prisma.PurchaseProjectWhereInput = {
        workspaceId: tenant.workspaceId,
        ...(isAdmin ? {} : { ownerMembershipId: membership.id }),
      };

      const weekDeliveryWhere: Prisma.FollowupDeliveryWhereInput = {
        workspaceId: tenant.workspaceId,
        ...(icpId ? { icpId } : {}),
        createdAt: { gte: range.start, lt: range.end },
        engagement: engagementWhere,
      };

      const [
        engagements,
        deliveriesInWeek,
        weekDeliveredCount,
        weekContactedCount,
        projectsInWeek,
        totalAssignedDeliveries,
      ] = await Promise.all([
        tx.followupEngagement.findMany({
          where: engagementWhere,
          select: { id: true, state: true, buyerCompanyId: true, productLineId: true },
        }),
        tx.followupDelivery.findMany({
          where: weekDeliveryWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 100,
          select: {
            id: true,
            leadId: true,
            icpId: true,
            createdAt: true,
            engagement: { select: { state: true, buyerCompanyId: true } },
            qualifiedLead: { select: { snapshot: true } },
            touches: { select: { id: true }, take: 1 },
          },
        }),
        tx.followupDelivery.count({ where: weekDeliveryWhere }),
        tx.followupDelivery.count({
          where: {
            ...weekDeliveryWhere,
            touches: { some: {} },
          },
        }),
        tx.purchaseProject.count({
          where: {
            ...projectWhere,
            createdAt: { gte: range.start, lt: range.end },
          },
        }),
        tx.followupDelivery.count({
          where: {
            workspaceId: tenant.workspaceId,
            ...(icpId ? { icpId } : {}),
            engagement: engagementWhere,
          },
        }),
      ]);

      // 脱敏转换：只返回公司名、域名、国家、状态、公开职务数量与是否有公司级公开渠道，绝不返回个人邮箱/电话/姓名。
      const items = deliveriesInWeek.map((row) => {
        const snap = followupRecord(row.qualifiedLead.snapshot);
        const companyRef = followupRecord(snap?.company_ref);
        const companyName = typeof companyRef?.name === 'string' && companyRef.name.trim()
          ? companyRef.name.trim()
          : '—';
        const domain = typeof companyRef?.domain === 'string' && companyRef.domain.trim()
          ? companyRef.domain.trim()
          : null;
        const country = typeof companyRef?.country === 'string' && companyRef.country.trim()
          ? companyRef.country.trim().toUpperCase()
          : null;
        const roles = extractPublicRolesFromSnapshot(snap);
        const rawChannels = Array.isArray(snap?.company_channels) ? snap.company_channels : [];
        return {
          leadId: row.leadId,
          icpId: row.icpId,
          companyName,
          domain,
          country,
          engagementState: row.engagement.state,
          deliveredAt: row.createdAt.toISOString(),
          publicRoleCount: roles.length,
          hasCompanyChannel: rawChannels.length > 0,
          contacted: row.touches.length > 0,
        };
      });

      const activeEngagements = engagements.filter((e) => !['closed', 'paused'].includes(e.state)).length;

      return {
        week: range.week,
        rangeStart: range.start.toISOString(),
        rangeEnd: range.end.toISOString(),
        scope: isAdmin ? ('workspace' as const) : ('assigned_member' as const),
        desensitized: true,
        exportAllowed: isAdmin,
        summary: {
          assignedEngagementsTotal: engagements.length,
          activeEngagementsCount: activeEngagements,
          assignedLeadsTotal: totalAssignedDeliveries,
          weekDeliveredCount,
          weekContactedCount,
          weekPurchaseProjectsCount: projectsInWeek,
        },
        items,
      };
    });

    return { data };
  }
}
