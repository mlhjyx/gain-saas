import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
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
import type { Request } from 'express';
import { EngineHttp } from '../bff/engine-http.js';
import { readDraftHandoff } from './draft-source.js';
import { verifyLeadHandoff } from './lead-handoff-verify.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { followupUuid } from './delivery-projection.js';

const deliverySummary = {
  id: true,
  qualifiedLeadId: true,
  qualificationEventId: true,
  leadId: true,
  icpId: true,
  icpVersion: true,
  snapshotVersion: true,
  contactRevision: true,
  candidateBatchRef: true,
  campaignId: true,
  validUntil: true,
  createdAt: true,
  contactPlans: {
    orderBy: { revision: 'desc' },
    select: { id: true, status: true, missingReason: true },
    take: 1,
  },
} satisfies Prisma.FollowupDeliverySelect;

function notFound(): never {
  throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该跟进档案不存在' } });
}

function invalid(): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '跟进档案编号或分页参数无效' } });
}

type SummaryQuery = { after?: string; afterTouch?: string; afterThread?: string; limit?: string };

function cutoff(cursor: { id: string; createdAt: Date } | null) {
  return cursor ? { OR: [
    { createdAt: { gt: cursor.createdAt } },
    { createdAt: cursor.createdAt, id: { gt: cursor.id } },
  ] } : {};
}

function page<T extends { id: string }>(rows: T[], pageSize: number) {
  const items = rows.slice(0, pageSize);
  return { items, nextCursor: rows.length > pageSize ? items.at(-1)!.id : null };
}

@Controller('api/followup/engagements')
@UseGuards(TenantGuard)
export class FollowupEngagementsController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly engine: EngineHttp,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /** S-186：按线索 ID 走服务端真实队列核验与公司级禁联判断，绝不伪造 queue='recommended'。 */
  @Get('by-lead/:leadId/verify-handoff')
  @Header('Cache-Control', 'no-store')
  async verifyHandoff(@Req() req: Request, @Param('leadId') id: string) {
    const leadId = followupUuid(id) ?? invalid();
    return {
      data: await verifyLeadHandoff(this.prisma, this.engine, req.tenant!, leadId, this.crypto),
    };
  }

  @Get('by-lead/:leadId')
  @Header('Cache-Control', 'no-store')
  async byLead(
    @Req() req: Request, @Param('leadId') id: string, @Query('qualifiedLeadId') requested?: string,
  ) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    const leadId = followupUuid(id) ?? invalid();
    const qualifiedLeadId = requested === undefined ? null : followupUuid(requested) ?? invalid();
    return { data: await readDraftHandoff(
      this.prisma, this.engine, req.tenant!, leadId, qualifiedLeadId, this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED,
      this.crypto,
    ) };
  }

  @Get('by-qualified-lead/:qualifiedLeadId')
  @Header('Cache-Control', 'no-store')
  byQualifiedLead(
    @Req() req: Request, @Param('qualifiedLeadId') id: string,
    @Query() query: SummaryQuery,
  ) {
    return this.detail(req.tenant!.workspaceId, { qualifiedLeadId: followupUuid(id) ?? invalid() }, query);
  }

  @Get(':engagementId')
  @Header('Cache-Control', 'no-store')
  byId(
    @Req() req: Request, @Param('engagementId') id: string,
    @Query() query: SummaryQuery,
  ) {
    return this.detail(req.tenant!.workspaceId, { engagementId: followupUuid(id) ?? invalid() }, query);
  }

  /** 管理员为跟进档案指派或取消负责人（供成员按分配范围查看决策人公开职务与公司渠道）。 */
  @Post(':engagementId/owner')
  @UseGuards(AdminGuard)
  async assignOwner(
    @Req() req: Request,
    @Param('engagementId') rawId: string,
    @Body() rawBody: unknown,
  ) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    const tenant = req.tenant!;
    const engagementId = followupUuid(rawId) ?? invalid();
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) invalid();
    const rawOwner = (rawBody as Record<string, unknown>).ownerMembershipId;
    const ownerMembershipId = rawOwner === null
      ? null
      : typeof rawOwner === 'string'
        ? followupUuid(rawOwner) ?? invalid()
        : invalid();

    const { updated, previousOwnerMembershipId } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const engagement = await tx.followupEngagement.findFirst({
        where: { workspaceId: tenant.workspaceId, id: engagementId },
        select: { id: true, ownerMembershipId: true },
      });
      if (!engagement) notFound();
      if (ownerMembershipId !== null) {
        const target = await tx.membership.findFirst({
          where: {
            workspaceId: tenant.workspaceId,
            id: ownerMembershipId,
            status: 'active',
            user: { status: 'active' },
          },
          select: { id: true },
        });
        if (!target) {
          throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '目标成员不在当前活跃工作空间内' } });
        }
      }
      const next = await tx.followupEngagement.update({
        where: { id: engagement.id },
        data: { ownerMembershipId },
        select: { id: true, ownerMembershipId: true, updatedAt: true },
      });
      return { updated: next, previousOwnerMembershipId: engagement.ownerMembershipId };
    });

    await this.audit?.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'followup.engagement.assign_owner',
      target: engagementId,
      detail: { ownerMembershipId, previousOwnerMembershipId },
    });

    return {
      data: {
        id: updated.id,
        ownerMembershipId: updated.ownerMembershipId,
        updatedAt: updated.updatedAt.toISOString(),
      },
    };
  }

  /** 活跃成员（或管理员）自助领取当前没有有效负责人的跟进档案，不能抢占已有有效负责人的线索。 */
  @Post(':engagementId/claim')
  async claimOwner(
    @Req() req: Request,
    @Param('engagementId') rawId: string,
  ) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    const tenant = req.tenant!;
    const engagementId = followupUuid(rawId) ?? invalid();

    const { updated, previousOwnerMembershipId } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const caller = await tx.membership.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          userId: tenant.userId,
          status: 'active',
          user: { status: 'active' },
        },
        select: { id: true },
      });
      if (!caller) {
        throw new ForbiddenException({ error: { code: 'FORBIDDEN', message: '当前账号不是本空间的有效成员' } });
      }
      const engagement = await tx.followupEngagement.findFirst({
        where: { workspaceId: tenant.workspaceId, id: engagementId },
        select: {
          id: true,
          ownerMembershipId: true,
          ownerMembership: {
            select: {
              id: true,
              workspaceId: true,
              status: true,
              user: { select: { status: true } },
            },
          },
        },
      });
      if (!engagement) notFound();

      const hasActiveOwner =
        Boolean(engagement.ownerMembershipId) &&
        engagement.ownerMembership?.id === engagement.ownerMembershipId &&
        engagement.ownerMembership.workspaceId === tenant.workspaceId &&
        engagement.ownerMembership.status === 'active' &&
        engagement.ownerMembership.user.status === 'active';
      if (hasActiveOwner) {
        throw new ConflictException({
          error: { code: 'ENGAGEMENT_ALREADY_ASSIGNED', message: '该跟进已有负责人，不能重复领取' },
        });
      }

      const claimed = await tx.followupEngagement.updateMany({
        where: {
          workspaceId: tenant.workspaceId,
          id: engagement.id,
          ownerMembershipId: engagement.ownerMembershipId,
        },
        data: { ownerMembershipId: caller.id },
      });
      if (claimed.count === 0) {
        throw new ConflictException({
          error: { code: 'ENGAGEMENT_ALREADY_ASSIGNED', message: '该跟进已有负责人，请刷新后核对' },
        });
      }
      const fresh = await tx.followupEngagement.findFirstOrThrow({
        where: { workspaceId: tenant.workspaceId, id: engagement.id },
        select: { id: true, ownerMembershipId: true, updatedAt: true },
      });
      return { updated: fresh, previousOwnerMembershipId: engagement.ownerMembershipId };
    });

    await this.audit?.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'followup.engagement.claim_owner',
      target: engagementId,
      detail: { ownerMembershipId: updated.ownerMembershipId, previousOwnerMembershipId },
    });

    return {
      data: {
        id: updated.id,
        ownerMembershipId: updated.ownerMembershipId,
        updatedAt: updated.updatedAt.toISOString(),
      },
    };
  }

  private async detail(
    workspaceId: string, key: { engagementId: string } | { qualifiedLeadId: string },
    { after, afterTouch, afterThread, limit }: SummaryQuery,
  ) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    if (limit !== undefined && (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit))) invalid();
    const cursorId = after === undefined ? null : followupUuid(after) ?? invalid();
    const touchCursorId = afterTouch === undefined ? null : followupUuid(afterTouch) ?? invalid();
    const threadCursorId = afterThread === undefined ? null : followupUuid(afterThread) ?? invalid();
    const pageSize = limit === undefined ? 25 : Number(limit);

    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const selected = 'qualifiedLeadId' in key ? await tx.followupDelivery.findUnique({
        where: { workspaceId_qualifiedLeadId: { workspaceId, qualifiedLeadId: key.qualifiedLeadId } },
        select: deliverySummary,
      }) : null;
      const engagement = await tx.followupEngagement.findFirst({
        where: {
          workspaceId,
          ...('engagementId' in key ? { id: key.engagementId } : {
            deliveries: { some: { workspaceId, qualifiedLeadId: key.qualifiedLeadId } },
          }),
        },
        select: {
          id: true, buyerCompanyId: true, productLineId: true, sellerCompanyId: true,
          ownerMembershipId: true, state: true, holdReason: true, version: true, createdAt: true, updatedAt: true,
        },
      });
      if (!engagement) notFound();
      const scope = { workspaceId, engagementId: engagement.id };
      const cursor = cursorId ? await tx.followupDelivery.findFirst({
        where: { ...scope, id: cursorId }, select: { id: true, createdAt: true },
      }) : null;
      if (cursorId && !cursor) invalid();
      const rows = await tx.followupDelivery.findMany({
        where: { ...scope, ...cutoff(cursor) },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: pageSize + 1,
        select: deliverySummary,
      });
      const summary = await this.activity(tx, scope, touchCursorId, threadCursorId, pageSize);
      return {
        data: {
          ...engagement,
          selectedDelivery: selected,
          deliveries: page(rows, pageSize),
          ...summary,
        },
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  private async activity(
    tx: Prisma.TransactionClient, scope: { workspaceId: string; engagementId: string },
    touchId: string | null, threadId: string | null, limit: number,
  ) {
    if (!this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED) return { touches: page([], limit), threads: page([], limit) };
    const [touchCursor, threadCursor] = await Promise.all([
      touchId ? tx.followupTouch.findFirst({ where: { ...scope, id: touchId }, select: { id: true } }) : null,
      threadId ? tx.followupThread.findFirst({ where: { ...scope, id: threadId, claimState: 'linked' }, select: { id: true } }) : null,
    ]);
    if ((touchId && !touchCursor) || (threadId && !threadCursor)) invalid();
    const [touches, threads] = await Promise.all([
      tx.followupTouch.findMany({
        where: scope, take: limit + 1,
        ...(touchCursor && { cursor: { id: touchCursor.id }, skip: 1 }),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, deliveryId: true, draftId: true, createdAt: true, channel: true,
          draft: { select: { status: true } } },
      }),
      tx.followupThread.findMany({
        where: { ...scope, claimState: 'linked' }, take: limit + 1,
        ...(threadCursor && { cursor: { id: threadCursor.id }, skip: 1 }),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, touchId: true, createdAt: true,
          messages: {
            where: { erasedAt: null }, orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }], take: 10,
            select: { id: true, direction: true, sendId: true, replyId: true, arrivedAt: true,
              send: { select: { attempt: true, status: true, deliveryState: true } } },
          } },
      }),
    ]);
    return { touches: page(touches, limit), threads: page(threads, limit) };
  }
}
