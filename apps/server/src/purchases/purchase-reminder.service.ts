import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { conflict, forbidden, invalid, missing, uuid } from './purchase-command.js';

const safeText = (max = 500) =>
  z.string().trim().min(1).max(max).refine((s) => !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(s));

const createReminderSchema = z.strictObject({
  commandId: uuid,
  conversationId: uuid,
  messageId: uuid.optional(),
  messageExcerpt: safeText(300).optional(),
  projectId: uuid.optional(),
  quoteVersionId: uuid.optional(),
  dueAt: z.iso.datetime({ offset: true }),
  timeZone: safeText(80),
  note: safeText(400),
});

const updateReminderSchema = z.strictObject({
  version: z.number().int().positive(),
  dueAt: z.iso.datetime({ offset: true }).optional(),
  timeZone: safeText(80).optional(),
  note: safeText(400).optional(),
  status: z.enum(['open', 'done', 'cancelled']).optional(),
});

function assertValidTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    invalid();
  }
}

@Injectable()
export class PurchaseReminderService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    ctx: TenantRequestContext,
    query: { conversationId?: string; status?: string },
  ) {
    const conversationId = query.conversationId ? uuid.safeParse(query.conversationId) : null;
    if (conversationId && !conversationId.success) invalid();
    const status =
      query.status && ['open', 'done', 'cancelled'].includes(query.status)
        ? query.status
        : undefined;

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true },
      });
      if (!me) forbidden();

      // 严格按当前成员隔离：个人提醒不向其他成员（含管理员）暴露
      const rows = await tx.chatPersonalReminder.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          membershipId: me.id,
          ...(conversationId?.success ? { conversationId: conversationId.data } : {}),
          ...(status ? { status } : {}),
        },
        orderBy: [{ status: 'asc' }, { dueAt: 'asc' }, { createdAt: 'desc' }],
        take: 100,
      });

      return rows.map((row) => ({
        id: row.id,
        conversationId: row.conversationId,
        messageId: row.messageId,
        messageExcerpt: row.messageExcerpt,
        projectId: row.projectId,
        quoteVersionId: row.quoteVersionId,
        dueAt: row.dueAt.toISOString(),
        timeZone: row.timeZone,
        note: row.note,
        status: row.status,
        completedAt: row.completedAt?.toISOString() ?? null,
        version: row.version,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      }));
    });
  }

  async create(ctx: TenantRequestContext, raw: unknown) {
    const parsed = createReminderSchema.safeParse(raw);
    if (!parsed.success) invalid();
    const input = parsed.data;
    assertValidTimeZone(input.timeZone);
    const dueAt = new Date(input.dueAt);
    if (Number.isNaN(dueAt.getTime())) invalid();

    // 不依赖 purchaseMode 是否开启：未开通采购时也能为任何聊天消息设个人提醒
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true, role: true },
      });
      if (!me) forbidden();

      if (input.projectId) {
        const project = await tx.purchaseProject.findFirst({
          where: { workspaceId: ctx.workspaceId, id: input.projectId },
          select: { id: true, ownerMembershipId: true },
        });
        if (!project) missing();
        if (me.role !== 'admin' && project.ownerMembershipId && project.ownerMembershipId !== me.id) {
          forbidden();
        }
      }
      if (input.quoteVersionId) {
        const quote = await tx.purchaseQuoteVersion.findFirst({
          where: { workspaceId: ctx.workspaceId, id: input.quoteVersionId },
          select: { id: true, project: { select: { ownerMembershipId: true } } },
        });
        if (!quote) missing();
        if (
          me.role !== 'admin' &&
          quote.project.ownerMembershipId &&
          quote.project.ownerMembershipId !== me.id
        ) {
          forbidden();
        }
      }

      const existing = await tx.chatPersonalReminder.findUnique({
        where: {
          workspaceId_membershipId_commandId: {
            workspaceId: ctx.workspaceId,
            membershipId: me.id,
            commandId: input.commandId,
          },
        },
      });
      if (existing) {
        return {
          id: existing.id,
          conversationId: existing.conversationId,
          messageId: existing.messageId,
          messageExcerpt: existing.messageExcerpt,
          projectId: existing.projectId,
          quoteVersionId: existing.quoteVersionId,
          dueAt: existing.dueAt.toISOString(),
          timeZone: existing.timeZone,
          note: existing.note,
          status: existing.status,
          completedAt: existing.completedAt?.toISOString() ?? null,
          version: existing.version,
        };
      }

      const created = await tx.chatPersonalReminder.create({
        data: {
          workspaceId: ctx.workspaceId,
          membershipId: me.id,
          conversationId: input.conversationId,
          messageId: input.messageId ?? null,
          messageExcerpt: input.messageExcerpt ?? null,
          projectId: input.projectId ?? null,
          quoteVersionId: input.quoteVersionId ?? null,
          dueAt,
          timeZone: input.timeZone,
          note: input.note,
          commandId: input.commandId,
        },
      });

      return {
        id: created.id,
        conversationId: created.conversationId,
        messageId: created.messageId,
        messageExcerpt: created.messageExcerpt,
        projectId: created.projectId,
        quoteVersionId: created.quoteVersionId,
        dueAt: created.dueAt.toISOString(),
        timeZone: created.timeZone,
        note: created.note,
        status: created.status,
        completedAt: created.completedAt?.toISOString() ?? null,
        version: created.version,
      };
    });
  }

  async update(ctx: TenantRequestContext, reminderId: string, raw: unknown) {
    if (!uuid.safeParse(reminderId).success) invalid();
    const parsed = updateReminderSchema.safeParse(raw);
    if (!parsed.success) invalid();
    const input = parsed.data;
    if (input.timeZone) assertValidTimeZone(input.timeZone);
    const dueAt = input.dueAt ? new Date(input.dueAt) : undefined;
    if (dueAt && Number.isNaN(dueAt.getTime())) invalid();

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true },
      });
      if (!me) forbidden();

      const current = await tx.chatPersonalReminder.findFirst({
        where: { workspaceId: ctx.workspaceId, membershipId: me.id, id: reminderId },
      });
      if (!current) missing();
      if (current.version !== input.version) {
        conflict('REMINDER_VERSION_CONFLICT', '提醒已更新，请刷新后重试');
      }

      const nextStatus = input.status ?? current.status;
      const completedAt =
        nextStatus === 'done'
          ? current.completedAt ?? new Date()
          : nextStatus === 'open'
            ? null
            : current.completedAt;

      const updated = await tx.chatPersonalReminder.updateMany({
        where: {
          workspaceId: ctx.workspaceId,
          membershipId: me.id,
          id: reminderId,
          version: input.version,
        },
        data: {
          ...(dueAt ? { dueAt } : {}),
          ...(input.timeZone ? { timeZone: input.timeZone } : {}),
          ...(input.note ? { note: input.note } : {}),
          status: nextStatus,
          completedAt,
          version: current.version + 1,
        },
      });
      if (updated.count !== 1) {
        conflict('REMINDER_VERSION_CONFLICT', '提醒已更新，请刷新后重试');
      }

      const fresh = await tx.chatPersonalReminder.findFirstOrThrow({
        where: { workspaceId: ctx.workspaceId, membershipId: me.id, id: reminderId },
      });
      return {
        id: fresh.id,
        conversationId: fresh.conversationId,
        messageId: fresh.messageId,
        messageExcerpt: fresh.messageExcerpt,
        projectId: fresh.projectId,
        quoteVersionId: fresh.quoteVersionId,
        dueAt: fresh.dueAt.toISOString(),
        timeZone: fresh.timeZone,
        note: fresh.note,
        status: fresh.status,
        completedAt: fresh.completedAt?.toISOString() ?? null,
        version: fresh.version,
      };
    });
  }
}
