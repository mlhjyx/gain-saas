import { requireLegacyWriter } from '../purchases/purchase-scope.js';
import { forbidden } from '../purchases/purchase-command.js';
import { visiblePurchaseProjectWhere } from '../purchases/purchase-sources.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { StoredResponseCheck } from '../shared/idempotency.interceptor.js';
import { followupRecord, followupUuid, lockFollowupProjection } from '../followup/delivery-projection.js';
import {
  appendFollowupOutcome, assertOutcomeCommand, canonicalDigest, isOutcomeCalendarDate, linkLeadOutcome,
  lockOutcomeCommand, outcomeCommandId,
} from '../followup/followup-outcome.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';

/**
 * M2 步 10：QGO / SAO / Opportunity Outcome（Growth Core）。
 * 设计 docs/superpowers/plans/2026-11-08-qgo-domain-m2-step10.md（APPROVED）：
 * - 只有已接受（LeadQualified 影子行存在）的线索可以提升为 QGO（D-10-b 证据门：≥1 条证据 + next_step）；
 * - SAO 必须人工接受/拒绝（D-10-c），拒绝需理由；
 * - Outcome v0 闭集 7 枚举（D-10-d），append-only；
 * - 全部 workspace 过滤 + 跨租户 404；人工动作写 audit_log。
 */

export const OUTCOME_VALUES = [
  'REPLIED',
  'MEETING_BOOKED',
  'QUOTE_SENT',
  'WON',
  'LOST',
  'NO_RESPONSE',
  'DISQUALIFIED',
] as const;
export type OutcomeValue = (typeof OUTCOME_VALUES)[number];

export interface QgoEvidenceItem {
  type: string;
  url?: string;
  retrievedAt?: string;
  support?: string;
}

/** 提升入参按 unknown 接收：控制器原样透传请求体，规范化与校验集中在服务层（可测）。 */
export interface PromoteQgoInput {
  leadRef?: unknown;
  evidence?: unknown;
  nextStep?: unknown;
  campaignId?: unknown;
}

export interface OutcomeInput {
  outcome: OutcomeValue;
  occurredAt?: string;
  evidenceRef?: string;
  note?: string;
  commandId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** S-246：常用商机拒绝原因预设码与默认说明。 */
export const QGO_DECLINE_PRESET_REASONS = {
  BUDGET_MISMATCH: '预算或起订量不匹配',
  NO_CURRENT_DEMAND: '近期暂无明确采购需求',
  WRONG_PRODUCT_FIT: '产品规格或品类不匹配',
  NO_DECISION_MAKER: '暂未触达有效采购决策人',
  UNRESPONSIVE: '多次跟进无回复',
  DUPLICATE_OPPORTUNITY: '与已有商机或采购项目重复',
  OTHER: '其他原因',
} as const;
export type QgoDeclinePresetCode = keyof typeof QGO_DECLINE_PRESET_REASONS;

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

/** 证据条目规范化（结构 + 长度边界；URL 只收 http/https）。空数组 → QGO_EVIDENCE_REQUIRED。 */
export function normalizeQgoEvidence(input: unknown): QgoEvidenceItem[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new BadRequestException({
      error: {
        code: 'QGO_EVIDENCE_REQUIRED',
        message: '提升为商机至少需要一条需求/时机证据（如客户回复、官网采购页、招标命中、海关信号）',
      },
    });
  }
  // S-245：保留全部证据来源，不再按 10 条拦截。
  return input.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(`evidence[${index}] 必须是对象`);
    const item = raw as Record<string, unknown>;
    const type = typeof item.type === 'string' ? item.type.trim() : '';
    if (!type || type.length > 64) invalid(`evidence[${index}].type 必须是 1–64 字符`);
    const url = typeof item.url === 'string' ? item.url.trim() : undefined;
    if (url !== undefined) {
      if (url.length === 0 || url.length > 2048) invalid(`evidence[${index}].url 长度不合法`);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return invalid(`evidence[${index}].url 不是合法 URL`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        invalid(`evidence[${index}].url 只接受 http/https`);
      }
    }
    const retrievedAt = typeof item.retrievedAt === 'string' ? item.retrievedAt.trim() : undefined;
    if (retrievedAt !== undefined && Number.isNaN(Date.parse(retrievedAt))) {
      invalid(`evidence[${index}].retrievedAt 不是合法时间`);
    }
    const support = typeof item.support === 'string' ? item.support.trim() : undefined;
    if (support !== undefined && support.length > 500) invalid(`evidence[${index}].support 最多 500 字符`);
    return {
      type,
      ...(url === undefined ? {} : { url }),
      ...(retrievedAt === undefined ? {} : { retrievedAt }),
      ...(support === undefined || support.length === 0 ? {} : { support }),
    };
  });
}

type QgoRow = Prisma.QgoGetPayload<Record<string, never>>;

// Imported projects keep the QGO id. An unimported historical record retains
// its workspace visibility, even after the switch to read-only or paused mode.
async function restrictedProjects(tx: Prisma.TransactionClient, ctx: TenantRequestContext) {
  const { workspaceId, userId } = ctx;
  const member = await tx.membership.findFirst({
    where: { workspaceId, userId, status: 'active', user: { status: 'active' } },
    select: { id: true, role: true, workspace: { select: {
      status: true, onboardingCompanyId: true, purchaseMode: { select: { sellerCompanyId: true } },
    } } },
  });
  if (!member || member.workspace.status !== 'ACTIVE') forbidden();
  const { purchaseMode, onboardingCompanyId } = member.workspace;
  if (purchaseMode && purchaseMode.sellerCompanyId !== onboardingCompanyId) forbidden();
  if (!purchaseMode || member.role === 'admin') return null;
  return { workspaceId, NOT: visiblePurchaseProjectWhere(workspaceId, { id: member.id, admin: false }) };
}

async function restrictedQgo(tx: Prisma.TransactionClient, ctx: TenantRequestContext, id: string) {
  const restricted = await restrictedProjects(tx, ctx);
  return restricted && await tx.purchaseProject.findFirst({ where: { ...restricted, id }, select: { id: true } });
}

// The stored response is returned only while the original object is still
// visible. Resolve it through the current workspace, including legacy receipts
// generated before the same-id purchase project was imported.
export function checkOpportunityReceipt(kind: 'promote' | 'decision' | 'outcome'): StoredResponseCheck {
  return async (tx, req, body) => {
    const ctx = req.tenant!;
    const { workspaceId } = ctx;
    const data = followupRecord(followupRecord(body)?.data);
    const id = followupUuid((kind === 'promote' ? followupRecord(data?.qgo) : data)?.id);
    const missing = () => new NotFoundException({ error: { code: 'NOT_FOUND', message: '商机记录不存在' } });
    if (!id) throw missing();
    let qgoId = id;
    if (kind === 'outcome') {
      const saoId = followupUuid(req.params.id);
      if (!saoId || saoId !== followupUuid(data?.saoId)) throw missing();
      const outcome = await tx.opportunityOutcome.findFirst({
        where: { id, workspaceId, saoId, sao: { workspaceId } },
        select: { sao: { select: { qgoId: true } } },
      });
      if (!outcome) throw missing();
      qgoId = outcome.sao.qgoId;
    } else {
      const leadRef = kind === 'promote' && typeof req.body?.leadRef === 'string'
        ? followupUuid(req.body.leadRef.trim()) : null;
      if (kind === 'promote' ? !leadRef : id !== followupUuid(req.params.id)) throw missing();
      const row = await tx.qgo.findFirst({
        where: { workspaceId, id, ...(leadRef && { leadRef }) }, select: { id: true },
      });
      if (!row) throw missing();
    }
    if (await restrictedQgo(tx, ctx, qgoId)) throw missing();
  };
}

// There is no Prisma relation between these tables. Bound the id sets and
// filter before deriving page boundaries, totals or loading QGO evidence.
async function* visibleQgoBatches(
  tx: Prisma.TransactionClient,
  where: Prisma.QgoWhereInput,
  restricted: Prisma.PurchaseProjectWhereInput,
  page?: { cursor?: string },
) {
  const take = page ? 128 : 1024;
  let cursor = page?.cursor;
  if (cursor) {
    // A cursor supplied by the caller must itself be visible in this list.
    if (!await tx.qgo.findFirst({ where: { ...where, id: cursor }, select: { id: true } }) ||
        await tx.purchaseProject.findFirst({ where: { ...restricted, id: cursor }, select: { id: true } })) return;
  }
  for (;;) {
    const candidates = await tx.qgo.findMany({
      where, select: { id: true, sao: { select: { id: true } } },
      orderBy: page ? [{ createdAt: 'desc' }, { id: 'asc' }] : { id: 'asc' },
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take,
    });
    if (!candidates.length) return;
    const hidden = await tx.purchaseProject.findMany({
      where: { ...restricted, id: { in: candidates.map(row => row.id) } }, select: { id: true },
    });
    const excluded = new Set(hidden.map(row => row.id));
    yield candidates.filter(row => !excluded.has(row.id));
    if (candidates.length < take) return;
    cursor = candidates[candidates.length - 1]!.id;
  }
}

export async function visibleOpportunityCounts(tx: Prisma.TransactionClient, ctx: TenantRequestContext) {
  const where = { workspaceId: ctx.workspaceId };
  const restricted = await restrictedProjects(tx, ctx);
  if (!restricted) return { qgos: await tx.qgo.count({ where }), saos: await tx.sao.count({ where }) };
  let qgos = 0, saos = 0;
  for await (const batch of visibleQgoBatches(tx, where, restricted)) {
    qgos += batch.length;
    for (const row of batch) if (row.sao) saos++;
  }
  return { qgos, saos };
}

function serializeQgo(
  row: QgoRow,
  sao?: { id: string; state: string; decidedAt: Date; reason: string | null } | null,
  outcomes?: Array<Record<string, unknown>>,
) {
  return {
    id: row.id,
    leadRef: row.leadRef,
    canonicalCompanyRef: row.canonicalCompanyRef,
    icpRef: row.icpRef,
    campaignId: row.campaignId,
    title: row.title,
    score: row.score,
    evidence: row.evidence,
    nextStep: row.nextStep,
    state: row.state,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    sao: sao
      ? { id: sao.id, state: sao.state, decidedAt: sao.decidedAt.toISOString(), reason: sao.reason }
      : null,
    ...(outcomes === undefined ? {} : { outcomes }),
  };
}

@Injectable()
export class QgoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** 从已接受的线索（LeadQualified 影子行）提升为 QGO：证据门 + 幂等（workspace, leadRef）。 */
  async promote(ctx: TenantRequestContext, input: PromoteQgoInput) {
    const leadRef = typeof input.leadRef === 'string' ? input.leadRef.trim() : '';
    if (!UUID.test(leadRef)) invalid('leadRef 必须是 UUID');
    const evidence = normalizeQgoEvidence(input.evidence);
    const nextStep = typeof input.nextStep === 'string' ? input.nextStep.trim() : '';
    if (!nextStep || nextStep.length > 500) invalid('nextStep 必须是 1–500 字符');
    const campaignId =
      input.campaignId === undefined || input.campaignId === null ? undefined : String(input.campaignId);
    if (campaignId !== undefined && !UUID.test(campaignId)) invalid('campaignId 必须是 UUID');

    const outcome = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, ctx.workspaceId);
      await lockFollowupClass(tx, ctx.workspaceId, 'shared');
      if (campaignId !== undefined) {
        const campaign = await tx.campaign.findFirst({
          where: { id: campaignId, workspaceId: ctx.workspaceId },
          select: { id: true },
        });
        if (!campaign) {
          throw new NotFoundException({ error: { code: 'CAMPAIGN_NOT_FOUND', message: 'campaign 不存在' } });
        }
      }

      const existing = await tx.qgo.findFirst({
        where: { workspaceId: ctx.workspaceId, leadRef },
        select: { id: true },
      });
      if (existing) {
        // 幂等重放：返回同一 QGO（不覆盖证据/下一步——提升是「一次性」的人类动作）。
        return { qgo: await this.detailRowTx(tx, ctx, existing.id), created: false as const };
      }

      await requireLegacyWriter(tx, ctx.workspaceId);
      const qualified = await tx.qualifiedLead.findFirst({
        where: { workspaceId: ctx.workspaceId, leadId: leadRef },
      });
      if (!qualified) {
        throw new ConflictException({
          error: {
            code: 'LEAD_NOT_QUALIFIED',
            message: '只有已接受（LeadQualified）的线索才能提升为商机；请先在「买家线索」里接受该线索',
          },
        });
      }
      const snapshot = qualified.snapshot as {
        company_ref?: { canonical_company_id?: unknown; name?: unknown };
        icp_id?: unknown;
        scores?: { total?: unknown };
      } | null;
      const canonicalCompanyRef = snapshot?.company_ref?.canonical_company_id;
      if (typeof canonicalCompanyRef !== 'string' || !UUID.test(canonicalCompanyRef)) {
        throw new ConflictException({
          error: { code: 'LEAD_NOT_QUALIFIED', message: '线索快照缺少公司引用，无法提升' },
        });
      }
      const title =
        typeof snapshot?.company_ref?.name === 'string' && snapshot.company_ref.name.trim()
          ? snapshot.company_ref.name.trim().slice(0, 200)
          : '未命名商机';
      const score = typeof snapshot?.scores?.total === 'number' ? snapshot.scores.total : null;
      const icpRef = typeof snapshot?.icp_id === 'string' && UUID.test(snapshot.icp_id) ? snapshot.icp_id : null;

      const created = await tx.qgo.create({
        data: {
          workspaceId: ctx.workspaceId,
          leadRef,
          canonicalCompanyRef,
          icpRef,
          ...(campaignId === undefined ? {} : { campaignId }),
          title,
          score,
          evidence: evidence as unknown as Prisma.InputJsonValue,
          nextStep,
          state: 'OPEN',
          createdBy: ctx.userId,
        },
      });
      await tx.auditLog.create({ data: {
        realm: 'tenant', actorId: ctx.userId, workspaceId: ctx.workspaceId, action: 'qgo.promote',
        target: created.id, detail: { leadRef, evidenceCount: evidence.length, campaignId: campaignId ?? null },
      } });
      await appendFollowupOutcome(tx, {
        workspaceId: ctx.workspaceId, origin: { kind: 'qgo', id: created.id },
        stamp: { kind: 'qgo', id: created.id }, eventType: 'legacy_opportunity_created',
        producerCode: 'legacy_opportunity', actorKind: 'user', actorRef: ctx.userId,
        observed: 'seller_confirmed', occurredAt: created.createdAt,
        link: await linkLeadOutcome(tx, ctx.workspaceId, created, created.id),
        evidence: { kind: 'seller_record', id: created.id },
      });
      return { qgo: serializeQgo(created), created: true as const };
    });
    return outcome;
  }

  async list(
    ctx: TenantRequestContext,
    opts: { state?: string; campaignId?: string; limit: number; cursor?: string },
  ) {
    if (opts.state !== undefined && !['OPEN', 'CONVERTED', 'DROPPED'].includes(opts.state)) {
      invalid('state 只接受 OPEN | CONVERTED | DROPPED');
    }
    if (opts.campaignId !== undefined && !UUID.test(opts.campaignId)) invalid('campaignId 必须是 UUID');
    const rows = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const restricted = await restrictedProjects(tx, ctx);
      const where: Prisma.QgoWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(opts.state ? { state: opts.state } : {}),
        ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
      };
      if (restricted) {
        const ids: string[] = [];
        for await (const batch of visibleQgoBatches(tx, where, restricted, opts)) {
          ids.push(...batch.map(row => row.id));
          if (ids.length > opts.limit) break;
        }
        if (!ids.length) return [];
        where.id = { in: ids };
      }
      return tx.qgo.findMany({
        where,
        take: opts.limit + 1,
        ...(!restricted && opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        include: { sao: { select: { id: true, state: true, decidedAt: true, reason: true } } },
      });
    }, { isolationLevel: 'RepeatableRead' });
    const page = rows.slice(0, opts.limit);
    const hasMore = rows.length > opts.limit;
    return {
      data: page.map((row) => serializeQgo(row, row.sao)),
      nextCursor: hasMore ? page[page.length - 1]!.id : null,
      hasMore,
    };
  }

  async detail(ctx: TenantRequestContext, id: string) {
    if (!UUID.test(id)) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'qgo not found' } });
    return this.detailRow(ctx, id);
  }

  private async detailRow(ctx: TenantRequestContext, id: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) => this.detailRowTx(tx, ctx, id),
      { isolationLevel: 'RepeatableRead' });
  }

  private async detailRowTx(tx: Prisma.TransactionClient, ctx: TenantRequestContext, id: string) {
    if (await restrictedQgo(tx, ctx, id)) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'qgo not found' } });
    }
    const row = await tx.qgo.findFirst({
      where: { id, workspaceId: ctx.workspaceId },
      include: {
        sao: {
          include: { outcomes: { orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }] } },
        },
      },
    });
    if (!row) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'qgo not found' } });
    const outcomes = row.sao?.outcomes.map((outcome) => ({
      id: outcome.id,
      outcome: outcome.outcome,
      occurredAt: outcome.occurredAt.toISOString(),
      source: outcome.source,
      evidenceRef: outcome.evidenceRef,
      note: outcome.note,
      createdAt: outcome.createdAt.toISOString(),
    }));
    return serializeQgo(row, row.sao, outcomes);
  }

  /** 人工接受：OPEN → CONVERTED + SAO(ACCEPTED)，同一事务；非 OPEN → 409（D-10-c）。 */
  async accept(ctx: TenantRequestContext, id: string) {
    const result = await this.decide(ctx, id, 'ACCEPTED', undefined);
    await this.audit.record({
      realm: 'tenant',
      actorId: ctx.userId,
      workspaceId: ctx.workspaceId,
      action: 'qgo.accept',
      target: id,
      detail: { saoId: result.saoId },
    });
    return this.detailRow(ctx, id);
  }

  /** 人工拒绝：OPEN → DROPPED + SAO(DECLINED)，可选常用拒绝原因预设或手填理由（S-246）。 */
  async decline(ctx: TenantRequestContext, id: string, reason: unknown, reasonCode?: unknown) {
    const rawDetail = typeof reason === 'string' ? reason.trim() : '';
    const rawCode = typeof reasonCode === 'string' ? reasonCode.trim().toUpperCase() : '';
    let resolvedReason = rawDetail;
    if (rawCode) {
      if (!(rawCode in QGO_DECLINE_PRESET_REASONS)) {
        invalid('拒绝原因选项不合法');
      }
      if (rawCode === 'OTHER') {
        if (!rawDetail) invalid('选择“其他原因”时请补充拒绝理由（1–1000 字符）');
        resolvedReason = rawDetail;
      } else {
        const presetLabel = QGO_DECLINE_PRESET_REASONS[rawCode as QgoDeclinePresetCode];
        resolvedReason = rawDetail ? `${presetLabel}：${rawDetail}` : presetLabel;
      }
    }
    if (!resolvedReason || resolvedReason.length > 1000) invalid('拒绝必须选择常用原因或填写理由（1–1000 字符）');
    const result = await this.decide(ctx, id, 'DECLINED', resolvedReason);
    await this.audit.record({
      realm: 'tenant',
      actorId: ctx.userId,
      workspaceId: ctx.workspaceId,
      action: 'qgo.decline',
      target: id,
      detail: { saoId: result.saoId, reason: resolvedReason, ...(rawCode ? { reasonCode: rawCode } : {}) },
    });
    return this.detailRow(ctx, id);
  }

  private async decide(
    ctx: TenantRequestContext,
    id: string,
    state: 'ACCEPTED' | 'DECLINED',
    reason: string | undefined,
  ): Promise<{ saoId: string; decidedAt: Date }> {
    if (!UUID.test(id)) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'qgo not found' } });
    const decidedAt = new Date();
    const saoId = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, ctx.workspaceId);
      await requireLegacyWriter(tx, ctx.workspaceId);
      const qgo = await tx.qgo.findFirst({ where: { id, workspaceId: ctx.workspaceId } });
      if (!qgo) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'qgo not found' } });
      // CAS：只有 OPEN 能被裁决；否则 409（含并发双击）。
      const cas = await tx.qgo.updateMany({
        where: { id, workspaceId: ctx.workspaceId, state: 'OPEN' },
        data: { state: state === 'ACCEPTED' ? 'CONVERTED' : 'DROPPED' },
      });
      if (cas.count === 0) {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `qgo is ${qgo.state}; only OPEN can be decided` },
        });
      }
      const sao = await tx.sao.create({
        data: {
          workspaceId: ctx.workspaceId,
          qgoId: id,
          state,
          decidedBy: ctx.userId,
          decidedAt,
          ...(reason === undefined ? {} : { reason }),
        },
      });
      return sao.id;
    });
    return { saoId, decidedAt };
  }

  /** Outcome 登记（append-only）：只有 ACCEPTED 的 SAO 可登记；枚举闭集。 */
  async addOutcome(ctx: TenantRequestContext, saoId: string, input: OutcomeInput) {
    if (!UUID.test(saoId)) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'sao not found' } });
    const outcome = String(input.outcome ?? '');
    if (!(OUTCOME_VALUES as readonly string[]).includes(outcome)) {
      throw new BadRequestException({
        error: {
          code: 'INVALID_OUTCOME',
          message: `outcome 只接受 ${OUTCOME_VALUES.join(' | ')}`,
        },
      });
    }
    let occurredAt = new Date();
    if (input.occurredAt !== undefined) {
      occurredAt = new Date(Date.parse(input.occurredAt));
      if (!isOutcomeCalendarDate(occurredAt)) invalid('occurredAt 必须是 0001 至 9999 年的有效时间');
    }
    const note = typeof input.note === 'string' ? input.note.trim() : undefined;
    if (note !== undefined && note.length > 2000) invalid('note 最多 2000 字符');
    const evidenceRef = typeof input.evidenceRef === 'string' ? input.evidenceRef.trim() : undefined;
    if (evidenceRef !== undefined && evidenceRef.length > 2048) invalid('evidenceRef 最多 2048 字符');

    const commandId = outcomeCommandId(input.commandId);
    const digest = commandId ? canonicalDigest({
      saoId: saoId.toLowerCase(), actor: ctx.userId, outcome,
      occurredAt: input.occurredAt === undefined ? null : occurredAt.toISOString(), evidenceRef: evidenceRef ?? null,
      note: note ?? null,
    }) : undefined;
    const created = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, ctx.workspaceId);
      await lockFollowupClass(tx, ctx.workspaceId, 'shared');
      const sao = await tx.sao.findFirst({
        where: { id: saoId, workspaceId: ctx.workspaceId },
        select: {
          id: true,
          qgoId: true,
          state: true,
          qgo: {
            select: {
              leadRef: true,
              icpRef: true,
              canonicalCompanyRef: true,
            },
          },
        },
      });
      if (!sao || await restrictedQgo(tx, ctx, sao.qgoId)) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'sao not found' } });
      }
      if (sao.state !== 'ACCEPTED') {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: '只有已接受（ACCEPTED）的商机可以登记结果' },
        });
      }
      if (commandId) {
        await lockOutcomeCommand(tx, ctx.workspaceId, 'outcome', commandId);
        const replay = await tx.opportunityOutcome.findUnique({
          where: { workspaceId_commandId: { workspaceId: ctx.workspaceId, commandId } },
        });
        if (replay) {
          assertOutcomeCommand(replay.commandDigest, digest);
          return replay;
        }
      }
      await requireLegacyWriter(tx, ctx.workspaceId);
      const created = await tx.opportunityOutcome.create({
        data: {
          workspaceId: ctx.workspaceId,
          saoId,
          outcome,
          occurredAt,
          source: 'MANUAL',
          actorKind: 'user', commandId, commandDigest: digest,
          ...(evidenceRef === undefined || evidenceRef.length === 0 ? {} : { evidenceRef }),
          ...(note === undefined || note.length === 0 ? {} : { note }),
          createdBy: ctx.userId,
        },
      });
      await tx.auditLog.create({ data: {
        realm: 'tenant', actorId: ctx.userId, workspaceId: ctx.workspaceId,
        action: 'opportunity.outcome', target: saoId, detail: { outcome, occurredAt: occurredAt.toISOString() },
      } });
      if (outcome === 'WON' || outcome === 'REPLIED') {
        await appendFollowupOutcome(tx, {
          workspaceId: ctx.workspaceId, origin: { kind: 'outcome', id: created.id },
          stamp: { kind: 'outcome', id: created.id },
          eventType: outcome === 'REPLIED' ? 'seller_reported_reply' : 'won',
          producerCode: 'seller_record', actorKind: 'user', actorRef: ctx.userId, observed: 'seller_confirmed',
          occurredAt: created.occurredAt,
          link: sao.qgo ? await linkLeadOutcome(tx, ctx.workspaceId, sao.qgo, sao.id) : { context: null },
          evidence: { kind: 'seller_record', id: created.id },
          ...(outcome === 'WON' ? { held: 'FOLLOWUP_STAGE_FACT_MISSING' } : {}),
        });
      }
      return created;
    });
    return {
      id: created.id,
      saoId: created.saoId,
      outcome: created.outcome,
      occurredAt: created.occurredAt.toISOString(),
      source: created.source,
      evidenceRef: created.evidenceRef,
      note: created.note,
      createdAt: created.createdAt.toISOString(),
    };
  }
}
