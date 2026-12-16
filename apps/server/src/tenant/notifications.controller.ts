import { Controller, Delete, Get, NotFoundException, Optional, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { RealtimeEventsService } from './realtime-events.service.js';
import { PLANNER_RECOVERY_NOTIFICATION } from '../campaign/campaign-plan-recovery.js';
import {
  CONTACT_LOOKUP_DECIDED_NOTIFICATION,
  CONTACT_LOOKUP_REQUEST_NOTIFICATION,
  ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
  ONBOARDING_SUGGESTION_NOTIFICATION,
} from '../followup/member-lead-access.js';
import { JOIN_NOTIFICATION, JOIN_QUEUE_FULL_NOTIFICATION } from './join-requests.service.js';
import { TenantGuard, type TenantRequestContext } from './tenant.guard.js';

const ADMIN_ONLY_PERSONAL_TYPES = [
  JOIN_NOTIFICATION,
  JOIN_QUEUE_FULL_NOTIFICATION,
  ONBOARDING_SUGGESTION_NOTIFICATION,
  CONTACT_LOOKUP_REQUEST_NOTIFICATION,
];
const MEMBER_PERSONAL_TYPES = [
  PLANNER_RECOVERY_NOTIFICATION,
  ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
  CONTACT_LOOKUP_DECIDED_NOTIFICATION,
];
const PERSONAL_TYPES = [...ADMIN_ONLY_PERSONAL_TYPES, ...MEMBER_PERSONAL_TYPES];

const PRIVACY_REQUEST = 'outreach.reply.data_deletion';
const HIDDEN_QUOTA_TYPES = ['WorkspaceQuotaWarning', 'WorkspaceQuotaExceeded'];

function linkFor(type: string, refId: string | null): string | undefined {
  // P5：不依赖 refId 的类型先判，避免 refId 为空时被上面的 run 兜底吞掉。
  if (type === PRIVACY_REQUEST || type === 'outreach.recipient_review.pending') {
    return '/outreach?tab=replies';
  }
  if (type === PLANNER_RECOVERY_NOTIFICATION && refId) {
    const [campaignId, jobId] = refId.split('/');
    if (campaignId && jobId) return `/outreach/campaigns/${encodeURIComponent(campaignId)}?job=${encodeURIComponent(jobId)}`;
  }
  if (type === JOIN_NOTIFICATION || type === JOIN_QUEUE_FULL_NOTIFICATION) return '/settings/members';
  if (type === ONBOARDING_SUGGESTION_NOTIFICATION || type === ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION) {
    return '/companies';
  }
  if ((type === CONTACT_LOOKUP_REQUEST_NOTIFICATION || type === CONTACT_LOOKUP_DECIDED_NOTIFICATION) && refId) {
    return `/leads/${encodeURIComponent(refId)}?tab=people`;
  }
  if (type === 'SanctionsHoldDetected') return '/leads?queue=sanctions_hold';
  if (!refId) return type.startsWith('DiscoveryRun') ? '/find-buyers' : undefined;
  if (type.startsWith('DiscoveryRun')) return `/runs/${refId}`;
  if (type === 'LeadQualified') return '/leads?queue=recommended';
  if (type.startsWith('Claim')) return '/companies';
  return undefined;
}

/** 站内通知中心(PRD §14.4):只读列表 + 已读/删除，不承载业务判断。 */
@Controller('api/notifications')
@UseGuards(TenantGuard)
export class NotificationsController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly realtime?: RealtimeEventsService,
  ) {}

  private personalNotifications(tenant: TenantRequestContext): Prisma.NotificationWhereInput {
    return {
      userId: tenant.userId,
      type: { in: tenant.role === 'admin' ? PERSONAL_TYPES : MEMBER_PERSONAL_TYPES },
    };
  }

  private sharedExclusions(tenant: TenantRequestContext): string[] {
    return tenant.role === 'admin' ? PERSONAL_TYPES : [...PERSONAL_TYPES, PRIVACY_REQUEST];
  }

  private accessibleNotifications(tenant: TenantRequestContext): Prisma.NotificationWhereInput {
    return {
      workspaceId: tenant.workspaceId,
      OR: [
        { type: { notIn: this.sharedExclusions(tenant) } },
        this.personalNotifications(tenant),
      ],
    };
  }

  @Get()
  async list(@Req() req: Request) {
    const tenant = req.tenant!;
    const visible = { ...this.accessibleNotifications(tenant), type: { notIn: HIDDEN_QUOTA_TYPES } };
    const { rows, unreadCount } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const items = await tx.notification.findMany({
        where: visible,
        orderBy: { createdAt: 'desc' },
        take: 50,
      });
      const count = await tx.notification.count({
        where: { ...visible, readAt: null },
      });
      return { rows: items, unreadCount: count };
    });
    return {
      data: {
        unreadCount,
        items: rows.map((row) => ({
          id: row.id,
          type: row.type,
          refId: row.refId,
          title: row.title,
          titleEn: row.titleEn,
          readAt: row.readAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
          link: linkFor(row.type, row.refId),
        })),
      },
    };
  }

  @Post('read-all')
  async readAll(@Req() req: Request) {
    const tenant = req.tenant!;
    const { shared, personal } = await this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      const shared = await tx.notification.updateMany({
        where: { workspaceId: tenant.workspaceId, type: { notIn: [...HIDDEN_QUOTA_TYPES, ...this.sharedExclusions(tenant)] }, readAt: null },
        data: { readAt: new Date() },
      });
      const personal = await tx.notification.updateMany({
        where: { workspaceId: tenant.workspaceId, ...this.personalNotifications(tenant), readAt: null },
        data: { readAt: new Date() },
      });
      return { shared: shared.count, personal: personal.count };
    });
    if (shared) this.realtime?.publish(
      tenant.workspaceId,
      'notification.created',
      { action: 'read_all', updated: shared },
      { coalesceKey: 'read_all' },
    );
    if (personal) this.realtime?.refreshRecipient(tenant.workspaceId, tenant.userId);
    return { data: { updated: shared + personal } };
  }

  @Post(':notificationId/read')
  async read(@Req() req: Request, @Param('notificationId') notificationId: string) {
    const tenant = req.tenant!;
    const personal = await this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      const where = { ...this.accessibleNotifications(tenant), id: notificationId };
      const row = await tx.notification.findFirst({ where, select: { type: true } });
      if (!row) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'notification not found' } });
      await tx.notification.updateMany({ where: { ...where, readAt: null }, data: { readAt: new Date() } });
      return PERSONAL_TYPES.includes(row.type);
    });
    if (personal) this.realtime?.refreshRecipient(tenant.workspaceId, tenant.userId);
    else this.realtime?.publish(
      tenant.workspaceId,
      'notification.created',
      { action: 'read', notificationId },
      { coalesceKey: `read:${notificationId}` },
    );
    return { data: { ok: true } };
  }

  @Delete(':notificationId')
  async remove(@Req() req: Request, @Param('notificationId') notificationId: string) {
    const tenant = req.tenant!;
    const personal = await this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      const where = { ...this.accessibleNotifications(tenant), id: notificationId };
      const row = await tx.notification.findFirst({ where, select: { type: true } });
      if (!row) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'notification not found' } });
      await tx.notification.deleteMany({ where });
      return PERSONAL_TYPES.includes(row.type);
    });
    if (personal) this.realtime?.refreshRecipient(tenant.workspaceId, tenant.userId);
    else this.realtime?.publish(
      tenant.workspaceId,
      'notification.created',
      { action: 'removed', notificationId },
      { coalesceKey: `removed:${notificationId}` },
    );
    return { data: { ok: true } };
  }
}
