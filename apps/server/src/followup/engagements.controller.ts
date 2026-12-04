import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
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

@Controller('api/followup/engagements')
@UseGuards(TenantGuard)
export class FollowupEngagementsController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('by-qualified-lead/:qualifiedLeadId')
  @Header('Cache-Control', 'no-store')
  byQualifiedLead(
    @Req() req: Request, @Param('qualifiedLeadId') id: string,
    @Query('after') after?: string, @Query('limit') limit?: string,
  ) {
    return this.detail(req.tenant!.workspaceId, { qualifiedLeadId: followupUuid(id) ?? invalid() }, after, limit);
  }

  @Get(':engagementId')
  @Header('Cache-Control', 'no-store')
  byId(
    @Req() req: Request, @Param('engagementId') id: string,
    @Query('after') after?: string, @Query('limit') limit?: string,
  ) {
    return this.detail(req.tenant!.workspaceId, { engagementId: followupUuid(id) ?? invalid() }, after, limit);
  }

  private async detail(
    workspaceId: string, key: { engagementId: string } | { qualifiedLeadId: string },
    after?: string, limit?: string,
  ) {
    if (!this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) notFound();
    if (limit !== undefined && (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit))) invalid();
    const cursorId = after === undefined ? null : followupUuid(after) ?? invalid();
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
        where: {
          ...scope,
          ...(cursor && { OR: [
            { createdAt: { gt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { gt: cursor.id } },
          ] }),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: pageSize + 1,
        select: deliverySummary,
      });
      const items = rows.slice(0, pageSize);
      return {
        data: {
          ...engagement,
          selectedDelivery: selected,
          deliveries: { items, nextCursor: rows.length > pageSize ? items.at(-1)!.id : null },
          touches: { items: [], nextCursor: null },
          threads: { items: [], nextCursor: null },
        },
      };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
