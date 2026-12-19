import { Prisma } from '@prisma/client';
import { ConflictException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { hashOutreachAudience, hashOutreachDraftSet } from './outreach-content.js';
import { normalizeCountry } from './outreach-jurisdiction.js';

export { hashOutreachAudience, hashOutreachDraftSet } from './outreach-content.js';

/**
 * ExecutionAuthorization v2 的只读消费（第 5 章 D5-4 / P4-03）。
 *
 * scope v2 契约（campaign-authz/v2，存 campaign_execution_authorization.scope）：
 * actions[] 中 `outreach.email.send` 一项绑定 batchId + 收件人集合哈希 + 内容哈希 +
 * caps/schedule/jurisdiction。执行器只读校验并逐封消费 uses；签发与撤销仍由
 * campaign 模块独占。
 */
export const OUTREACH_AUTHZ_ACTION = 'outreach.email.send';
export const OUTREACH_AUTHZ_SCOPE_VERSION = 'campaign-authz/v2';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash64 = z.string().regex(/^[0-9a-f]{64}$/);
const isoDate = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), '必须是可解析的时间');

const manualReplyBindingSchema = z.object({
  replyId: z.string().regex(UUID_RE),
  version: z.number().int().positive(),
  requestId: z.string().regex(UUID_RE),
  sendId: z.string().regex(UUID_RE),
  mailboxId: z.string().regex(UUID_RE),
  draftId: z.string().regex(UUID_RE),
  approvalId: z.string().regex(UUID_RE),
  headersHash: hash64,
});

export type ManualReplyAuthorizationBinding = z.infer<typeof manualReplyBindingSchema>;

const actionSchema = z.object({
  type: z.literal(OUTREACH_AUTHZ_ACTION),
  batchId: z.string().regex(UUID_RE),
  audience: z.object({
    contactRefsHash: hash64,
    count: z.number().int().positive(),
    sizeCap: z.number().int().positive().optional(),
  }),
  template: z.object({
    contentHash: hash64,
    draftSetHash: hash64.optional(),
  }),
  caps: z
    .object({
      perMailboxDaily: z.number().int().positive().optional(),
      perMailboxWeekly: z.number().int().positive().optional(),
      perDomainHourly: z.number().int().positive().optional(),
      catchAllPerDomainDaily: z.number().int().min(0).optional(),
      catchAllPerMailboxDaily: z.number().int().min(0).optional(),
      batchMax: z.number().int().positive().optional(),
    })
    .optional(),
  schedule: z
    .object({
      notBefore: isoDate,
      notAfter: isoDate,
      windowLocal: z.string().optional(),
      weekdays: z.array(z.number().int().min(1).max(7)).optional(),
      timezonePolicy: z.string().optional(),
    })
    .optional(),
  jurisdiction: z
    .object({
      policyVersion: z.string().optional(),
      allowedCountries: z.array(z.string()).optional(),
      deniedCountries: z.array(z.string()).optional(),
    })
    .optional(),
  manualReply: manualReplyBindingSchema.optional(),
});

const scopeSchema = z.object({
  schemaVersion: z.literal(OUTREACH_AUTHZ_SCOPE_VERSION),
  purpose: z.enum(['ORDINARY', 'MANUAL_REPLY']).optional(),
  actions: z.array(actionSchema),
});

export type OutreachAuthorizationAction = z.infer<typeof actionSchema>;

export interface OutreachAuthorizationBatch {
  id: string;
  campaignId: string | null;
  authorizationId: string | null;
  contentHash: string | null;
}

export interface OutreachAuthorizationDraft {
  id: string;
  contactRef: string;
  countryCode: string | null;
  contentHash?: string | null;
}

export interface OutreachAuthorizationGrant {
  authorizationId: string;
  campaignId: string;
  batchId: string;
  maxUses: number;
  usedUses: number;
  remainingUses: number;
  /** 授权过期时刻；批次中途过期由 consumeForDraft 复查。 */
  expiresAt: Date;
  action: OutreachAuthorizationAction;
}


function reject(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

@Injectable()
export class OutreachAuthorizationConsumer {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 批次级授权校验（在任何投递前执行）。任一不满足即 409，整批拒绝。
   * `pendingDraftIds` 为本次切片待投递的草稿，用于检查剩余授权次数。
   */
  async authorizeBatch(
    tenant: OutreachTenant,
    batch: OutreachAuthorizationBatch,
    drafts: ReadonlyArray<OutreachAuthorizationDraft>,
    pendingDraftIds: ReadonlyArray<string>,
    options: {
      ignoreExpiry?: boolean;
      expectedPurpose?: 'ORDINARY' | 'MANUAL_REPLY';
      manualReplyBinding?: ManualReplyAuthorizationBinding;
    } = {},
  ): Promise<OutreachAuthorizationGrant> {
    const expectedPurpose = options.expectedPurpose ?? 'ORDINARY';
    const ignoreExpiry = expectedPurpose === 'MANUAL_REPLY' ? false : options.ignoreExpiry === true;
    const pendingCount = pendingDraftIds.length;
    if (!batch.authorizationId || !UUID_RE.test(batch.authorizationId)) {
      reject(
        'CAMPAIGN_AUTHORIZATION_INVALID',
        '批次未绑定执行授权（ExecutionAuthorization），拒绝发送',
      );
    }
    const row = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.campaignExecutionAuthorization.findFirst({
        where: { id: batch.authorizationId!, workspaceId: tenant.workspaceId },
      }),
    );
    if (!row) {
      reject('CAMPAIGN_AUTHORIZATION_INVALID', '执行授权不存在或不属于当前工作空间');
    }
    if ((row.purpose ?? 'ORDINARY') !== expectedPurpose) {
      reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '执行授权用途与当前发送类型不符');
    }
    if (row.state === 'REVOKED' || row.revokedAt) {
      reject('CAMPAIGN_AUTHORIZATION_REVOKED', '执行授权已被撤销，拒绝发送');
    }
    if (row.state !== 'ISSUED') {
      reject('CAMPAIGN_AUTHORIZATION_INVALID', `执行授权状态为 ${row.state}，不可用`);
    }
    const now = Date.now();
    if (!ignoreExpiry && row.expiresAt.getTime() <= now) {
      reject('CAMPAIGN_AUTHORIZATION_EXPIRED', '执行授权已过期，需重新签发');
    }
    if (batch.campaignId && row.campaignId !== batch.campaignId) {
      reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '授权所属 campaign 与批次不一致');
    }

    const parsed = scopeSchema.safeParse(row.scope);
    if (!parsed.success) {
      reject(
        'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH',
        '授权 scope 不是 campaign-authz/v2 的 outreach 契约（v1 授权不能用于发送）',
      );
    }
    if (expectedPurpose === 'MANUAL_REPLY') {
      if (parsed.data.purpose !== 'MANUAL_REPLY' || row.maxUses !== 1 || row.uses !== 0 || drafts.length !== 1) {
        reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '人工回复授权必须为单次有效且用途匹配');
      }
    } else if (parsed.data.purpose && parsed.data.purpose !== 'ORDINARY') {
      reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '人工回复授权不能用于普通外联发送');
    }
    const action = parsed.data.actions.find((item) => item.batchId === batch.id);
    if (!action) {
      reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '授权 scope 未覆盖该批次');
    }
    if (expectedPurpose === 'MANUAL_REPLY') {
      const expected = options.manualReplyBinding;
      const bound = action.manualReply;
      if (
        !expected ||
        !bound ||
        bound.replyId !== expected.replyId ||
        bound.version !== expected.version ||
        bound.requestId !== expected.requestId ||
        bound.sendId !== expected.sendId ||
        bound.mailboxId !== expected.mailboxId ||
        bound.draftId !== expected.draftId ||
        bound.approvalId !== expected.approvalId ||
        bound.headersHash !== expected.headersHash
      ) {
        reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '人工回复授权绑定与当前回复尝试不一致');
      }
    } else if (action.manualReply) {
      reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '人工回复授权不能用于普通外联批次');
    }
    if (!batch.contentHash || action.template.contentHash !== batch.contentHash) {
      reject(
        'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH',
        '批次内容哈希与授权签发时冻结的内容哈希不符',
      );
    }
    if (
      action.template.draftSetHash &&
      action.template.draftSetHash !== hashOutreachDraftSet(drafts)
    ) {
      reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '草稿集与授权签发时不一致（疑似替换单封）');
    }
    if (
      action.audience.contactRefsHash !==
      hashOutreachAudience(drafts.map((draft) => draft.contactRef))
    ) {
      reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '收件人集合与授权签发时不一致');
    }
    if (action.audience.count !== drafts.length) {
      reject(
        'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH',
        `收件人数 ${drafts.length} 与授权 ${action.audience.count} 不符`,
      );
    }
    if (action.audience.sizeCap && drafts.length > action.audience.sizeCap) {
      reject(
        'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH',
        `批次规模超过授权的单批上限 ${action.audience.sizeCap}`,
      );
    }
    if (action.caps?.batchMax && drafts.length > action.caps.batchMax) {
      reject(
        'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH',
        `批次规模超过授权 caps.batchMax ${action.caps.batchMax}`,
      );
    }
    if (action.schedule && !ignoreExpiry) {
      const notBefore = Date.parse(action.schedule.notBefore);
      const notAfter = Date.parse(action.schedule.notAfter);
      if (now < notBefore || now >= notAfter) {
        reject(
          'OUTREACH_SCHEDULE_OUT_OF_WINDOW',
          `当前时间不在授权计划的发送区间内（${action.schedule.notBefore} — ${action.schedule.notAfter}）`,
        );
      }
    }
    const denied = new Set(
      (action.jurisdiction?.deniedCountries ?? []).map((country) => normalizeCountry(country)),
    );
    const allowed = new Set(
      (action.jurisdiction?.allowedCountries ?? []).map((country) => normalizeCountry(country)),
    );
    for (const draft of drafts) {
      const country = normalizeCountry(draft.countryCode);
      // 未知国家不在这里整批拒绝：由逐封法域门按 REVIEW_REQUIRED 跳过（fail-closed 但不误伤整批）。
      if (!country) continue;
      if (denied.has(country)) {
        reject(
          'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH',
          `批次包含授权排除的国家 ${country}`,
        );
      }
      if (allowed.size > 0 && !allowed.has(country)) {
        reject(
          'OUTREACH_AUTHORIZATION_SCOPE_MISMATCH',
          `批次包含授权范围外的国家 ${country || 'UNKNOWN'}`,
        );
      }
    }

    // 只统计「本张授权」已消费的草稿：批次改绑新授权后，旧授权的消费不抵扣新授权。
    const consumedRows = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachSend.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          batchId: batch.id,
          authorizationId: row.id,
          draftId: { in: drafts.map((draft) => draft.id) },
          authorizationUse: { not: null },
        },
        select: { draftId: true, authorizationUse: true },
      }),
    );
    const consumedDraftIds = new Set(consumedRows.map((row) => row.draftId as string));
    // 只为本切片里「尚未消费过」的草稿要 uses（重试沿用旧序号，不重复计数）。
    const neededUses = pendingDraftIds.filter((id) => !consumedDraftIds.has(id)).length;
    const remainingUses = Math.max(row.maxUses - row.uses, 0);
    if (remainingUses < neededUses) {
      reject(
        'CAMPAIGN_AUTHORIZATION_USES_EXHAUSTED',
        `执行授权剩余次数 ${remainingUses} 不足本次待发 ${neededUses} 封`,
      );
    }

    if (row.uses > new Set(consumedRows.map((send) => send.authorizationUse)).size) {
      reject('OUTREACH_LEGACY_HANDOFF_UNCONFIRMED', '已有授权用量缺少逐封台账，需核对后处理');
    }

    return {
      authorizationId: row.id,
      campaignId: row.campaignId,
      batchId: batch.id,
      maxUses: row.maxUses,
      usedUses: row.uses,
      remainingUses,
      expiresAt: row.expiresAt,
      action,
    };
  }

  /**
   * 由逐封准发事务调用。锁住授权行，使撤销和准发有明确的先后顺序。
   * 仅同一草稿、同一授权下已由管理员批准的重试可沿用消费序号。
   */
  async consumeForDraft(
    tenant: OutreachTenant,
    grant: OutreachAuthorizationGrant,
    draftId: string,
    options: { ignoreExpiry?: boolean; expectedPurpose?: 'ORDINARY' | 'MANUAL_REPLY' } = {},
  ): Promise<number> {
    const expectedPurpose = options.expectedPurpose ?? 'ORDINARY';
    const ignoreExpiry = expectedPurpose === 'MANUAL_REPLY' ? false : options.ignoreExpiry === true;
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await tx.$executeRaw?.(Prisma.sql`
        SELECT id FROM public.campaign_execution_authorization
        WHERE id = ${grant.authorizationId}::uuid AND workspace_id = ${tenant.workspaceId}::uuid
        FOR UPDATE
      `);
      const current = await tx.campaignExecutionAuthorization.findFirst({
        where: { id: grant.authorizationId, workspaceId: tenant.workspaceId },
      });
      if (!current || (current.purpose ?? 'ORDINARY') !== expectedPurpose) {
        reject('OUTREACH_AUTHORIZATION_SCOPE_MISMATCH', '执行授权用途不匹配，拒绝发送');
      }
      if (current.state === 'REVOKED' || current.revokedAt) {
        reject('CAMPAIGN_AUTHORIZATION_REVOKED', '执行授权已被撤销，拒绝发送');
      }
      if (current.state !== 'ISSUED') {
        reject('CAMPAIGN_AUTHORIZATION_INVALID', '执行授权已不可用，拒绝发送');
      }
      const now = Date.now();
      if (!ignoreExpiry && Math.min(grant.expiresAt.getTime(), current.expiresAt.getTime()) <= now) {
        reject('CAMPAIGN_AUTHORIZATION_EXPIRED', '执行授权在发送过程中过期，拒绝继续发送');
      }
      if (!ignoreExpiry && grant.action.schedule && (
        now < Date.parse(grant.action.schedule.notBefore) ||
        now >= Date.parse(grant.action.schedule.notAfter)
      )) {
        reject('OUTREACH_SCHEDULE_OUT_OF_WINDOW', '当前时间不在授权计划的发送区间内');
      }
      if (expectedPurpose === 'MANUAL_REPLY') {
        if (current.maxUses !== 1 || current.uses !== 0) {
          reject('CAMPAIGN_AUTHORIZATION_USES_EXHAUSTED', '人工回复一次性授权已消耗，禁止重复使用');
        }
        const existingManual = await tx.outreachSend.findFirst({
          where: {
            workspaceId: tenant.workspaceId,
            batchId: grant.batchId,
            draftId,
          },
          select: { id: true },
        });
        if (existingManual) {
          reject('CAMPAIGN_AUTHORIZATION_USES_EXHAUSTED', '人工回复已存在发送记录，禁止重复消费授权');
        }
      } else {
        const existing = await tx.outreachSend.findFirst({
          where: {
            workspaceId: tenant.workspaceId,
            batchId: grant.batchId,
            draftId,
            authorizationId: grant.authorizationId,
            authorizationUse: { not: null },
          },
          select: { authorizationUse: true },
        });
        if (existing?.authorizationUse != null) return existing.authorizationUse;
      }

      const nextUse = current.uses + 1;
      const updated = await tx.campaignExecutionAuthorization.updateMany({
        where: {
          id: grant.authorizationId,
          workspaceId: tenant.workspaceId,
          purpose: expectedPurpose,
          state: 'ISSUED',
          revokedAt: null,
          ...(ignoreExpiry ? {} : { expiresAt: { gt: new Date(now) } }),
          uses: expectedPurpose === 'MANUAL_REPLY' ? 0 : { lt: current.maxUses },
        },
        data: { uses: { increment: 1 } },
      });
      if (updated.count === 0) {
        reject('CAMPAIGN_AUTHORIZATION_USES_EXHAUSTED', '执行授权次数已耗尽，拒绝发送');
      }
      return nextUse;
    });
  }
}
