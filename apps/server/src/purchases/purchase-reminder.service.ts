import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { conflict, forbidden, invalid, missing, uuid } from './purchase-command.js';

const MAX_RESCHEDULE_HISTORY = 100;

export interface ReminderRescheduleEntry {
  fromVersion: number;
  toVersion: number;
  previousDueAt: string;
  previousTimeZone: string;
  newDueAt: string;
  newTimeZone: string;
  reason: string | null;
  changedAt: string;
}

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
  rescheduleReason: safeText(300).optional(),
});

function normalizeRescheduleHistory(raw: unknown): ReminderRescheduleEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ReminderRescheduleEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.fromVersion === 'number' &&
      typeof rec.toVersion === 'number' &&
      typeof rec.previousDueAt === 'string' &&
      typeof rec.previousTimeZone === 'string' &&
      typeof rec.newDueAt === 'string' &&
      typeof rec.newTimeZone === 'string' &&
      typeof rec.changedAt === 'string'
    ) {
      entries.push({
        fromVersion: rec.fromVersion,
        toVersion: rec.toVersion,
        previousDueAt: rec.previousDueAt,
        previousTimeZone: rec.previousTimeZone,
        newDueAt: rec.newDueAt,
        newTimeZone: rec.newTimeZone,
        reason: typeof rec.reason === 'string' ? rec.reason : null,
        changedAt: rec.changedAt,
      });
    }
  }
  return entries;
}

function toReminderView(row: {
  id: string;
  conversationId: string;
  messageId: string | null;
  messageExcerpt: string | null;
  projectId: string | null;
  quoteVersionId: string | null;
  dueAt: Date;
  timeZone: string;
  originalDueAt?: Date | null;
  originalTimeZone?: string | null;
  rescheduleHistory?: unknown;
  note: string;
  status: string;
  completedAt: Date | null;
  version: number;
  createdAt?: Date;
  updatedAt?: Date;
}) {
  const rescheduleHistory = normalizeRescheduleHistory(row.rescheduleHistory);
  const originalDueAt =
    row.originalDueAt?.toISOString() ?? rescheduleHistory[0]?.previousDueAt ?? row.dueAt.toISOString();
  const originalTimeZone =
    row.originalTimeZone ?? rescheduleHistory[0]?.previousTimeZone ?? row.timeZone;
  return {
    id: row.id,
    conversationId: row.conversationId,
    messageId: row.messageId,
    messageExcerpt: row.messageExcerpt,
    projectId: row.projectId,
    quoteVersionId: row.quoteVersionId,
    dueAt: row.dueAt.toISOString(),
    timeZone: row.timeZone,
    originalDueAt,
    originalTimeZone,
    rescheduleHistory,
    note: row.note,
    status: row.status,
    completedAt: row.completedAt?.toISOString() ?? null,
    version: row.version,
    ...(row.createdAt ? { createdAt: row.createdAt.toISOString() } : {}),
    ...(row.updatedAt ? { updatedAt: row.updatedAt.toISOString() } : {}),
  };
}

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

      return rows.map((row) => toReminderView(row));
    });
  }

  async create(ctx: TenantRequestContext, raw: unknown, confirmation?: { expiresAt: string; enabled: () => boolean }) {
    const parsed = createReminderSchema.safeParse(raw);
    if (!parsed.success) invalid();
    const input = parsed.data;
    assertValidTimeZone(input.timeZone);
    const dueAt = new Date(input.dueAt);
    if (Number.isNaN(dueAt.getTime())) invalid();

    // 不依赖 purchaseMode 是否开启：未开通采购时也能为任何聊天消息设个人提醒
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      if (confirmation) {
        // Serialize the same explicit confirmation before the read/create pair.
        const lock = JSON.stringify(['reminder', ctx.workspaceId, ctx.userId, input.commandId]);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}::text, 8214))`;
        if (!confirmation.enabled() || Date.parse(confirmation.expiresAt) <= Date.now() ||
            !await tx.session.findFirst({ where: {
              jti: ctx.jti, realm: 'tenant', subjectType: 'user', subjectId: ctx.userId,
              workspaceId: ctx.workspaceId, revokedAt: null, expiresAt: { gt: new Date() },
            }, select: { jti: true } })) missing();
      }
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

      if (confirmation && me.role !== ctx.role) forbidden();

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
          select: {
            id: true,
            projectId: true,
            conversationId: true,
            project: { select: { ownerMembershipId: true } },
          },
        });
        if (!quote) missing();
        if (
          me.role !== 'admin' &&
          quote.project.ownerMembershipId &&
          quote.project.ownerMembershipId !== me.id
        ) {
          forbidden();
        }
        if (quote.conversationId !== input.conversationId) {
          conflict('REMINDER_QUOTE_MISMATCH', '所选报价版本不属于当前会话，无法关联提醒');
        }
        if (input.projectId && quote.projectId !== input.projectId) {
          conflict('REMINDER_QUOTE_MISMATCH', '所选报价版本与采购项目不一致，无法关联提醒');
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
        const expectedMessageId = input.messageId ?? null;
        const expectedProjectId = input.projectId ?? null;
        const expectedQuoteVersionId = input.quoteVersionId ?? null;
        const origDueAt = existing.originalDueAt ?? existing.dueAt;
        const origTimeZone = existing.originalTimeZone ?? existing.timeZone;
        const sameOriginal =
          existing.conversationId === input.conversationId &&
          existing.messageId === expectedMessageId &&
          existing.projectId === expectedProjectId &&
          existing.quoteVersionId === expectedQuoteVersionId &&
          origDueAt.getTime() === dueAt.getTime() &&
          origTimeZone === input.timeZone &&
          (existing.version > 1 || existing.note === input.note);
        const sameConfirmationCurrent =
          !confirmation ||
          (existing.note === input.note &&
            existing.dueAt.getTime() === dueAt.getTime() &&
            existing.timeZone === input.timeZone);
        if (!sameOriginal || !sameConfirmationCurrent) {
          conflict('REMINDER_VERSION_CONFLICT', '提醒已保存或已有修改，请重新核对');
        }
        return toReminderView(existing);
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
          originalDueAt: dueAt,
          originalTimeZone: input.timeZone,
          rescheduleHistory: [],
          note: input.note,
          commandId: input.commandId,
        },
      });

      return toReminderView(created);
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

      const nextDueAt = dueAt ?? current.dueAt;
      const nextTimeZone = input.timeZone ?? current.timeZone;
      const dueChanged = dueAt !== undefined && dueAt.getTime() !== current.dueAt.getTime();
      const timeZoneChanged = input.timeZone !== undefined && input.timeZone !== current.timeZone;
      const isReschedule = dueChanged || timeZoneChanged;

      if (input.rescheduleReason !== undefined && !isReschedule) {
        conflict('REMINDER_RESCHEDULE_UNCHANGED', '填写改期原因时请调整提醒时间或显示时区');
      }

      const existingHistory = normalizeRescheduleHistory(current.rescheduleHistory);
      let nextHistory: ReminderRescheduleEntry[] | undefined;
      if (isReschedule) {
        if (existingHistory.length >= MAX_RESCHEDULE_HISTORY) {
          conflict('REMINDER_RESCHEDULE_LIMIT_REACHED', '单个提醒改期记录已达上限，请新建提醒');
        }
        nextHistory = [
          ...existingHistory,
          {
            fromVersion: current.version,
            toVersion: current.version + 1,
            previousDueAt: current.dueAt.toISOString(),
            previousTimeZone: current.timeZone,
            newDueAt: nextDueAt.toISOString(),
            newTimeZone: nextTimeZone,
            reason: input.rescheduleReason ?? null,
            changedAt: new Date().toISOString(),
          },
        ];
      }

      const nextStatus = input.status ?? current.status;
      const completedAt =
        nextStatus === 'done'
          ? current.completedAt ?? new Date()
          : nextStatus === 'open'
            ? null
            : current.completedAt;

      // 原子更新提醒与私有改期历史：严格绑定当前成员与乐观锁版本，绝不写入管理员可读的通用审计表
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
          ...(nextHistory ? { rescheduleHistory: nextHistory as unknown as Prisma.InputJsonValue } : {}),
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
      return toReminderView(fresh);
    });
  }
}
