import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpException,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { components } from '@gain-saas/engine-client';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { RealtimeEventsService } from '../tenant/realtime-events.service.js';
import { TenantGuard, type TenantRequestContext } from '../tenant/tenant.guard.js';
import {
  ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
  ONBOARDING_SUGGESTION_NOTIFICATION,
} from '../followup/member-lead-access.js';
import { followupUuid } from '../followup/delivery-projection.js';
import { EngineHttp } from './engine-http.js';

const TARGET_MARKET = /^[A-Z]{2}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const INDUSTRY_CODE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/;

/** 采纳建议写入引擎的占位过期时间：进程中途重启超过 10 分钟后允许其他管理员重新占位并复核版本写入。 */
export const SUGGESTION_APPLYING_TTL_MS = 10 * 60_000;

/** 引擎 CompanyDto 的本端视图（只取向导用到的字段）。 */
interface EngineCompany {
  id: string;
  name?: string;
  website?: string | null;
  status?: string;
  understandingDeepState?: 'running' | 'ready' | 'failed' | null;
  industry?: string | null;
  industryCode?: string | null;
}

/** 引擎 GET /companies/:id/understanding-preview 的本端视图。 */
interface EnginePreview {
  companyId: string;
  name: string;
  website: string | null;
  status: string;
  state: 'not_started' | 'queued' | 'running' | 'ready' | 'failed';
  failure: { stage: string; code: string } | null;
  partial?: boolean;
  pagesAnalyzed: number;
  industry: {
    raw: string | null;
    suggested: {
      raw: string | null;
      code: string | null;
      label: string | null;
      labelEn: string | null;
      matched: boolean;
    };
    options: Array<{
      code: string;
      label: string;
      labelEn: string;
      labels?: Record<string, string>;
      parentCode?: string | null;
      nace?: string[];
    }>;
  };
  products: Array<{
    name: string;
    source?: string | null;
    sourceUrl?: string | null;
    evidence?: string | null;
  }>;
  markets: Array<{
    code: string;
    name: string;
    evidence: string;
    sourceUrl?: string | null;
  }>;
  updatedAt?: string;
}

function isUnderstandingPending(preview: EnginePreview | null): boolean {
  return preview?.state === 'queued' || preview?.state === 'running';
}

interface OnboardingFacts {
  name?: string;
  industry?: string;
  industryCode?: string;
  targetMarkets?: string[];
  products?: string[];
  productDescription?: string;
  businessEmail?: string;
}

/**
 * 注册引导(SD11)：把向导收集的事实通过引擎 POST /companies 建档，
 * 成功后记录 `onboarding_completed_at` 与引擎 CompanyProfile id。
 * 校验与引擎 CreateCompanyDto 同构（engine 仍是最终校验方）。
 *
 * 2026-11-10「注册即建档」第 1 步：向导反转为 官网 → 理解预览 → 勾选完成。
 * - POST /onboarding/preview：先建/复用草稿档案（官网或名称），触发/重试理解；
 *   草稿 id 记入 onboardingCompanyId（不改 completedAt）。
 * - GET /onboarding/preview：恢复进行中的预览（透传引擎 understanding-preview）。
 * - POST /onboarding/company：把勾选事实写回同一档案（引擎 onboarding-facts）；
 *   没有草稿档案时保留旧的「一次性建档」路径（旧客户端/无预览）。
 */
function parseOnboardingBody(input: unknown): Record<string, unknown> {
  const invalid = (message: string): never => {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
  };
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return invalid('请求体必须是对象');
  }
  const body = input as Record<string, unknown>;
  const allowed = new Set([
    'name',
    'website',
    'industry',
    'industryCode',
    'targetMarkets',
    'products',
    'productDescription',
    'businessEmail',
  ]);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    return invalid('请求体包含未知字段');
  }
  if (body.name !== undefined && (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 200)) {
    return invalid('name 长度须为 1–200');
  }
  if (
    body.website !== undefined &&
    (typeof body.website !== 'string' || body.website.length < 1 || body.website.length > 2000)
  ) {
    return invalid('website 必须是 URL 字符串');
  }
  if (
    body.industry !== undefined &&
    (typeof body.industry !== 'string' || body.industry.length < 1 || body.industry.length > 120)
  ) {
    return invalid('industry 长度须为 1–120');
  }
  if (
    body.industryCode !== undefined &&
    (typeof body.industryCode !== 'string' || !INDUSTRY_CODE.test(body.industryCode))
  ) {
    return invalid('industryCode 格式不合法');
  }
  if (
    body.targetMarkets !== undefined &&
    (!Array.isArray(body.targetMarkets) ||
      body.targetMarkets.length > 20 ||
      !body.targetMarkets.every((m) => typeof m === 'string' && TARGET_MARKET.test(m)))
  ) {
    return invalid('targetMarkets 须为最多 20 个 ISO 3166-1 alpha-2 大写代码');
  }
  if (
    body.products !== undefined &&
    (!Array.isArray(body.products) ||
      body.products.length < 1 ||
      body.products.length > 20 ||
      !body.products.every((p) => typeof p === 'string' && p.length >= 1 && p.length <= 120))
  ) {
    return invalid('products 须为 1–20 个产品名称（每个 1–120 字符）');
  }
  if (
    body.productDescription !== undefined &&
    (typeof body.productDescription !== 'string' ||
      body.productDescription.trim().length < 1 ||
      body.productDescription.length > 2000)
  ) {
    return invalid('productDescription 长度须为 1–2000');
  }
  if (
    body.businessEmail !== undefined &&
    (typeof body.businessEmail !== 'string' || body.businessEmail.length > 254 || !EMAIL.test(body.businessEmail))
  ) {
    return invalid('businessEmail 必须是合法邮箱');
  }
  return {
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(body.website === undefined ? {} : { website: body.website }),
    ...(body.industry === undefined ? {} : { industry: body.industry }),
    ...(body.industryCode === undefined ? {} : { industryCode: body.industryCode }),
    ...(body.targetMarkets === undefined ? {} : { targetMarkets: body.targetMarkets }),
    ...(body.products === undefined ? {} : { products: body.products }),
    ...(body.productDescription === undefined
      ? {}
      : { productDescription: body.productDescription.trim() }),
    ...(body.businessEmail === undefined ? {} : { businessEmail: body.businessEmail }),
  };
}

/** 预览启动入参。manual 为 true 时可以保存官网，理解留待用户另行发起。 */
function parsePreviewBody(input: unknown): {
  website?: string;
  name?: string;
  productDescription?: string;
  manual?: boolean;
} {
  const invalid = (message: string): never => {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
  };
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return invalid('请求体必须是对象');
  }
  const body = input as Record<string, unknown>;
  const allowed = new Set(['website', 'name', 'productDescription', 'manual']);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    return invalid('请求体包含未知字段');
  }
  if (body.name !== undefined && (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 200)) {
    return invalid('name 长度须为 1–200');
  }
  if (
    body.website !== undefined &&
    (typeof body.website !== 'string' || body.website.length < 1 || body.website.length > 2000)
  ) {
    return invalid('website 必须是 URL 字符串');
  }
  if (
    body.productDescription !== undefined &&
    (typeof body.productDescription !== 'string' ||
      body.productDescription.trim().length < 1 ||
      body.productDescription.length > 2000)
  ) {
    return invalid('productDescription 长度须为 1–2000');
  }
  if (body.manual !== undefined && typeof body.manual !== 'boolean') {
    return invalid('manual 必须是布尔值');
  }
  if (body.manual === true && typeof body.name !== 'string') {
    return invalid('手工建档须提供企业名称');
  }
  if (typeof body.website !== 'string' && typeof body.name !== 'string') {
    return invalid('企业名称与官网至少提供一个');
  }
  return {
    ...(body.name === undefined ? {} : { name: body.name as string }),
    ...(body.website === undefined ? {} : { website: body.website as string }),
    ...(body.productDescription === undefined
      ? {}
      : { productDescription: (body.productDescription as string).trim() }),
    ...(body.manual === undefined ? {} : { manual: body.manual as boolean }),
  };
}

@Controller('api/onboarding')
@UseGuards(TenantGuard)
export class OnboardingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly engine: EngineHttp,
    @Optional() private readonly realtime?: RealtimeEventsService,
  ) {}

  /** S-150：普通成员（及管理员）提交建档或企业资料修改建议，最终确认仍归管理员。 */
  @Post('suggestions')
  async submitSuggestion(@Req() req: Request, @Body() raw: unknown) {
    const tenant = req.tenant!;
    const invalid = (message: string): never => {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('请求体必须是对象');
    const body = raw as Record<string, unknown>;
    const kind = body.kind === 'profile_update' ? 'profile_update' : body.kind === undefined || body.kind === 'onboarding' ? 'onboarding' : invalid('kind 须为 onboarding 或 profile_update');
    const companyId = body.companyId === undefined || body.companyId === null || body.companyId === ''
      ? null
      : typeof body.companyId === 'string'
        ? followupUuid(body.companyId) ?? invalid('companyId 必须是 UUID')
        : invalid('companyId 必须是 UUID');
    let baseVersion: number | null = null;
    if (body.expectedVersion !== undefined && body.expectedVersion !== null) {
      if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion) || body.expectedVersion <= 0) {
        return invalid('expectedVersion 必须是正整数');
      }
      baseVersion = body.expectedVersion;
    }
    const note = body.note === undefined || body.note === null
      ? null
      : typeof body.note === 'string' && body.note.trim().length <= 500
        ? body.note.trim() || null
        : invalid('note 长度不能超过 500 字');

    const payload: Record<string, unknown> = {};
    if (body.name !== undefined && body.name !== '') {
      if (typeof body.name !== 'string' || body.name.trim().length < 1 || body.name.trim().length > 200) {
        return invalid('name 长度须为 1–200');
      }
      payload.name = body.name.trim();
    }
    if (body.website !== undefined && body.website !== '') {
      if (typeof body.website !== 'string' || !/^https?:\/\/.+/i.test(body.website.trim()) || body.website.trim().length > 2000) {
        return invalid('website 必须是合法的 http/https 地址');
      }
      payload.website = body.website.trim();
    }
    if (body.industry !== undefined && body.industry !== '') {
      if (typeof body.industry !== 'string' || body.industry.trim().length < 1 || body.industry.trim().length > 120) {
        return invalid('industry 长度须为 1–120');
      }
      payload.industry = body.industry.trim();
    }
    if (body.industryCode !== undefined && body.industryCode !== '') {
      if (typeof body.industryCode !== 'string' || !INDUSTRY_CODE.test(body.industryCode)) {
        return invalid('industryCode 格式不合法');
      }
      payload.industryCode = body.industryCode;
    }
    if (body.targetMarkets !== undefined) {
      if (
        !Array.isArray(body.targetMarkets) ||
        body.targetMarkets.length > 20 ||
        !body.targetMarkets.every((m) => typeof m === 'string' && TARGET_MARKET.test(m))
      ) {
        return invalid('targetMarkets 须为最多 20 个两位大写国家代码');
      }
      payload.targetMarkets = [...new Set(body.targetMarkets as string[])];
    }
    if (body.products !== undefined) {
      if (
        !Array.isArray(body.products) ||
        body.products.length > 20 ||
        !body.products.every((p) => typeof p === 'string' && p.trim().length >= 1 && p.trim().length <= 120)
      ) {
        return invalid('products 须为最多 20 个产品名称（每项 1–120 字）');
      }
      const cleaned = [...new Set((body.products as string[]).map((p) => p.trim()))];
      if (cleaned.length > 0) payload.products = cleaned;
    }
    if (body.productDescription !== undefined && body.productDescription !== '') {
      if (typeof body.productDescription !== 'string' || body.productDescription.trim().length > 2000) {
        return invalid('productDescription 长度须在 2000 字以内');
      }
      payload.productDescription = body.productDescription.trim();
    }
    if (body.businessEmail !== undefined && body.businessEmail !== '') {
      if (typeof body.businessEmail !== 'string' || body.businessEmail.trim().length > 254 || !EMAIL.test(body.businessEmail.trim())) {
        return invalid('businessEmail 必须是合法邮箱');
      }
      payload.businessEmail = body.businessEmail.trim();
    }
    if (Object.keys(payload).length === 0 && !note) {
      return invalid('请至少提供一项修改或建档建议内容');
    }

    // 针对已有企业的修改建议，未传 expectedVersion 时尽力读取当前档案版本，供管理员采纳前核对是否过期。
    if (companyId && baseVersion === null) {
      try {
        const companyRes = await this.callEngine(tenant, 'GET', `/companies/${encodeURIComponent(companyId)}`);
        const liveVersion = (companyRes.body as { data?: { version?: unknown } } | null)?.data?.version;
        if (companyRes.status < 400 && typeof liveVersion === 'number' && Number.isInteger(liveVersion) && liveVersion > 0) {
          baseVersion = liveVersion;
        }
      } catch {
        // 引擎短暂不可读时不阻断成员提交，缺少基线时留待管理员核对。
      }
    }

    const { created, adminIds } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const row = await tx.companyOnboardingSuggestion.create({
        data: {
          id: randomUUID(),
          workspaceId: tenant.workspaceId,
          companyId,
          baseVersion,
          kind,
          payload: payload as Prisma.InputJsonObject,
          note,
          status: 'PENDING',
          submitterUserId: tenant.userId,
        },
      });
      const admins = await tx.membership.findMany({
        where: { workspaceId: tenant.workspaceId, status: 'active', role: 'admin', user: { status: 'active' } },
        select: { userId: true },
      });
      const recipients = admins.map((a) => a.userId).filter((uid) => uid !== tenant.userId);
      if (recipients.length > 0) {
        await tx.notification.createMany({
          data: recipients.map((userId) => ({
            workspaceId: tenant.workspaceId,
            userId,
            type: ONBOARDING_SUGGESTION_NOTIFICATION,
            refId: companyId ?? row.id,
            title: kind === 'onboarding'
              ? '成员提交了企业建档建议，请前往审核并确认'
              : '成员提交了企业资料修改建议，请前往审核并确认',
            titleEn: kind === 'onboarding'
              ? 'A member submitted a company onboarding suggestion for admin review.'
              : 'A member submitted a company profile change suggestion for admin review.',
          })),
        });
      }
      return { created: row, adminIds: recipients };
    });

    for (const adminId of adminIds) {
      this.realtime?.refreshRecipient(tenant.workspaceId, adminId);
    }
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'onboarding.suggestion.submit',
      target: created.id,
      detail: { kind, companyId, fields: Object.keys(payload) },
    });

    return {
      data: {
        id: created.id,
        companyId: created.companyId,
        baseVersion: created.baseVersion,
        kind: created.kind,
        payload: created.payload,
        note: created.note,
        status: created.status,
        submitterUserId: created.submitterUserId,
        decidedByUserId: created.decidedByUserId,
        decisionNote: created.decisionNote,
        decidedAt: created.decidedAt?.toISOString() ?? null,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      },
    };
  }

  /** S-150：查看建档与企业资料修改建议（管理员看全空间，成员仅看本人提交）。 */
  @Get('suggestions')
  async listSuggestions(
    @Req() req: Request,
    @Query('status') status?: string,
    @Query('companyId') rawCompanyId?: string,
  ) {
    const tenant = req.tenant!;
    const allowed = new Set(['PENDING', 'APPLYING', 'APPROVED', 'REJECTED']);
    if (status && !allowed.has(status)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'status 参数无效' } });
    }
    const companyId = rawCompanyId ? followupUuid(rawCompanyId) ?? (() => {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'companyId 必须是 UUID' } });
    })() : undefined;

    const staleCutoff = new Date(Date.now() - SUGGESTION_APPLYING_TTL_MS);
    const statusWhere: Prisma.CompanyOnboardingSuggestionWhereInput =
      status === 'PENDING'
        ? { OR: [{ status: 'PENDING' }, { status: 'APPLYING', updatedAt: { lte: staleCutoff } }] }
        : status === 'APPLYING'
          ? { status: 'APPLYING', updatedAt: { gt: staleCutoff } }
          : status
            ? { status }
            : {};

    const rows = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.companyOnboardingSuggestion.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          ...(tenant.role === 'admin' ? {} : { submitterUserId: tenant.userId }),
          ...statusWhere,
          ...(companyId ? { companyId } : {}),
        },
        orderBy: [{ createdAt: 'desc' }],
        take: 100,
      }),
    );

    return {
      data: rows.map((row) => ({
        id: row.id,
        companyId: row.companyId,
        baseVersion: row.baseVersion,
        kind: row.kind,
        payload: row.payload,
        note: row.note,
        status:
          row.status === 'APPLYING' && row.updatedAt.getTime() <= staleCutoff.getTime()
            ? 'PENDING'
            : row.status,
        submitterUserId: row.submitterUserId,
        decidedByUserId: row.decidedByUserId,
        decisionNote: row.decisionNote,
        decidedAt: row.decidedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    };
  }

  /**
   * S-150：管理员确认/采纳成员提交的建档或资料修改建议。
   * - 针对已有企业（含 ACTIVE 已生效企业）：按状态走带版本的管理员写入接口，
   *   版本不一致或引擎写入失败时回滚为 PENDING，绝不标记已采纳，也不通知成员已采纳；
   * - 针对尚未建档的 onboarding 建议：明确标记 requiresManualOnboarding=true，由管理员按建议完成建档。
   */
  @Post('suggestions/:suggestionId/approve')
  async approveSuggestion(
    @Req() req: Request,
    @Param('suggestionId') rawId: string,
    @Body() rawBody?: unknown,
  ) {
    const tenant = req.tenant!;
    this.assertAdmin(tenant);
    const suggestionId = followupUuid(rawId);
    if (!suggestionId) throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'suggestionId 必须是 UUID' } });
    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? (rawBody as Record<string, unknown>) : {};
    const decisionNote = typeof body.decisionNote === 'string' ? body.decisionNote.trim().slice(0, 500) || null : null;
    let callerExpectedVersion: number | null = null;
    if (body.expectedVersion !== undefined && body.expectedVersion !== null) {
      if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion) || body.expectedVersion <= 0) {
        throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'expectedVersion 必须是正整数' } });
      }
      callerExpectedVersion = body.expectedVersion;
    }

    // 第一步：原子占位，避免两位管理员同时采纳同一条建议；若原 APPLYING 已超过 10 分钟（如服务重启中断），允许重新占位。
    const claim = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const existing = await tx.companyOnboardingSuggestion.findFirst({
        where: { id: suggestionId, workspaceId: tenant.workspaceId },
      });
      if (!existing) return { kind: 'not_found' as const };

      const claimAt = new Date();
      const staleCutoff = new Date(claimAt.getTime() - SUGGESTION_APPLYING_TTL_MS);
      const isStaleApplying =
        existing.status === 'APPLYING' && existing.updatedAt.getTime() <= staleCutoff.getTime();

      if (existing.status === 'APPLYING' && !isStaleApplying) return { kind: 'applying' as const };
      if (existing.status !== 'PENDING' && !isStaleApplying) return { kind: 'decided' as const };
      if (existing.kind === 'profile_update' && !existing.companyId) {
        return { kind: 'missing_company' as const };
      }

      const requiresEngineSync = Boolean(existing.companyId);
      const claimed = await tx.companyOnboardingSuggestion.updateMany({
        where: {
          id: existing.id,
          workspaceId: tenant.workspaceId,
          OR: [
            { status: 'PENDING' },
            { status: 'APPLYING', updatedAt: { lte: staleCutoff } },
          ],
        },
        data: requiresEngineSync
          ? { status: 'APPLYING', updatedAt: claimAt }
          : {
              status: 'APPROVED',
              decidedByUserId: tenant.userId,
              decisionNote,
              decidedAt: claimAt,
              updatedAt: claimAt,
            },
      });
      if (claimed.count === 0) {
        const fresh = await tx.companyOnboardingSuggestion.findFirst({
          where: { id: existing.id, workspaceId: tenant.workspaceId },
          select: { status: true },
        });
        return fresh?.status === 'APPLYING' ? { kind: 'applying' as const } : { kind: 'decided' as const };
      }

      if (!requiresEngineSync) {
        const updated = await tx.companyOnboardingSuggestion.findFirstOrThrow({
          where: { id: existing.id, workspaceId: tenant.workspaceId },
        });
        if (existing.submitterUserId !== tenant.userId) {
          await tx.notification.create({
            data: {
              workspaceId: tenant.workspaceId,
              userId: existing.submitterUserId,
              type: ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
              refId: existing.id,
              title: '管理员已确认收到你提交的建档建议，将在建档时核对采用',
              titleEn: 'An admin acknowledged your company onboarding suggestion.',
            },
          });
        }
        return { kind: 'onboarding_approved' as const, row: updated };
      }
      return { kind: 'claimed_for_apply' as const, row: existing, claimAt };
    });

    if (claim.kind === 'not_found') {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '找不到对应的资料修改建议' } });
    }
    if (claim.kind === 'missing_company') {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '企业资料修改建议缺少有效的 companyId' } });
    }
    if (claim.kind === 'applying') {
      throw new ConflictException({ error: { code: 'SUGGESTION_ALREADY_APPLYING', message: '另一位管理员正在写入该企业资料建议，请稍后刷新' } });
    }
    if (claim.kind === 'decided') {
      throw new ConflictException({ error: { code: 'SUGGESTION_ALREADY_DECIDED', message: '该建议已处理' } });
    }

    if (claim.kind === 'onboarding_approved') {
      const updated = claim.row;
      if (updated.submitterUserId !== tenant.userId) {
        this.realtime?.refreshRecipient(tenant.workspaceId, updated.submitterUserId);
      }
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'onboarding.suggestion.approve',
        target: updated.id,
        detail: { kind: updated.kind, companyId: null, appliedToEngine: false, requiresManualOnboarding: true },
      });
      return {
        data: {
          id: updated.id,
          companyId: updated.companyId,
          baseVersion: updated.baseVersion,
          kind: updated.kind,
          payload: updated.payload,
          note: updated.note,
          status: updated.status,
          decidedAt: updated.decidedAt?.toISOString() ?? null,
          appliedToEngine: false,
          requiresManualOnboarding: true,
          unappliedFields: [] as string[],
        },
      };
    }

    // 第二步：先核对目标档案，最终版本检查由引擎在行锁内完成。
    const existing = claim.row;
    const claimAt = claim.claimAt;
    const companyId = existing.companyId!;
    const rawPayload = existing.payload && typeof existing.payload === 'object' && !Array.isArray(existing.payload)
      ? (existing.payload as Record<string, unknown>)
      : {};
    const manual = () => new ConflictException({
      error: {
        code: 'PROFILE_SUGGESTION_MANUAL',
        message: '建议未采纳，请管理员核对目标企业档案并手动处理。',
      },
    });
    const unappliedFields: string[] = [];
    let updatedCompanyVersion: number;
    try {
      const path = `/companies/${encodeURIComponent(companyId)}`;
      const liveRes = await this.callEngine(tenant, 'GET', path);
      if (liveRes.status >= 400) throw this.engine.clientException(liveRes.status, liveRes.body, liveRes.headers);
      const live = (liveRes.body as { data?: { id?: string; version?: number; status?: string } } | null)?.data;
      const expectedVersion = existing.baseVersion;
      if (!expectedVersion || live?.id !== companyId) throw manual();
      if (live.version !== expectedVersion || (callerExpectedVersion !== null && callerExpectedVersion !== expectedVersion)) {
        throw new ConflictException({
          error: { code: 'PROFILE_SUGGESTION_STALE', message: '档案版本已变化，请核对最新档案后重新提交建议' },
        });
      }

      const keys = Object.keys(rawPayload);
      const allowed = ['name', 'website', 'industry', 'industryCode', 'businessEmail', 'targetMarkets', 'productDescription', 'products'];
      const hasProducts = keys.includes('products');
      const hasWebsite = keys.includes('website');
      if (!keys.length || keys.some(key => !allowed.includes(key)) ||
          (live.status === 'ACTIVE' && (!hasProducts || keys.length !== 1)) ||
          (live.status !== 'ACTIVE' && live.status !== 'DRAFT' && live.status !== 'REVIEW') ||
          (hasWebsite && (hasProducts || live.status !== 'DRAFT'))) throw manual();

      const facts: Record<string, unknown> = { ...rawPayload, expectedVersion };
      if (hasProducts) {
        // 产品接口替换整份选择。保留已确认的产品，旧档案无选择标记时交管理员核对。
        const proposed = z.array(z.string().trim().min(1).max(120)).min(1).max(20).safeParse(rawPayload.products);
        if (!proposed.success || proposed.data.some(name => /^(?:offering:|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$)/i.test(name))) throw manual();
        const offerings = await this.callEngine(tenant, 'GET', path + '/offerings');
        if (offerings.status !== 200) throw manual();
        const parsed = z.object({ data: z.array(z.object({
          id: z.string().min(1), name: z.string(),
          attributes: z.object({ selectedByUser: z.boolean().optional() }).nullable(),
        })) }).safeParse(offerings.body);
        if (!parsed.success) throw manual();
        const rows = parsed.data.data;
        if (rows.length && !rows.some(row => typeof row.attributes?.selectedByUser === 'boolean')) throw manual();
        const normalized = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
        const withdrawn = new Set(rows.filter(row => row.attributes?.selectedByUser === false).map(row => normalized(row.name)));
        if (proposed.data.some(name => withdrawn.has(normalized(name)))) throw manual();
        const selected = rows.filter(row => row.attributes?.selectedByUser === true);
        const products = [
          ...selected.map(row => 'offering:' + row.id),
          ...proposed.data.filter(name => !selected.some(row => row.name === name)),
        ];
        if (products.length > 20) throw manual();
        facts.products = products;
      }

      const result = live.status === 'DRAFT' && !hasProducts
        ? await this.callEngine(tenant, 'PATCH', path, {
            body: rawPayload, headers: { 'x-expected-profile-version': String(expectedVersion) },
          })
        : await this.callEngine(tenant, 'POST', path + '/onboarding-facts', { body: facts });
      if (result.status >= 400) throw this.engine.clientException(result.status, result.body, result.headers);
      const saved = (result.body as { data?: { id?: string; version?: number } } | null)?.data;
      if (result.status !== 200 || saved?.id !== companyId || saved.version !== expectedVersion + 1) {
        throw new ConflictException({ error: { code: 'PROFILE_SUGGESTION_UNVERIFIED', message: '未能核实写入结果，请管理员核对档案' } });
      }
      updatedCompanyVersion = saved.version;
    } catch (err) {
      // 任何版本冲突或引擎写入失败都必须回退为 PENDING（仅回退本次占位，避免误伤后续重新占位），不能对任何一方标记或通知「已采纳」。
      await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        tx.companyOnboardingSuggestion.updateMany({
          where: { id: existing.id, workspaceId: tenant.workspaceId, status: 'APPLYING', updatedAt: claimAt },
          data: { status: 'PENDING', updatedAt: new Date() },
        }),
      );
      throw err;
    }

    const updated = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const finalizedAt = new Date();
      const finalized = await tx.companyOnboardingSuggestion.updateMany({
        where: { id: existing.id, workspaceId: tenant.workspaceId, status: 'APPLYING', updatedAt: claimAt },
        data: {
          status: 'APPROVED',
          decidedByUserId: tenant.userId,
          decisionNote,
          decidedAt: finalizedAt,
          updatedAt: finalizedAt,
        },
      });
      const row = await tx.companyOnboardingSuggestion.findFirstOrThrow({
        where: { id: existing.id, workspaceId: tenant.workspaceId },
      });
      if (finalized.count !== 1) {
        throw new ConflictException({ error: { code: 'PROFILE_SUGGESTION_UNVERIFIED', message: '建议处理状态已变化，请核对档案' } });
      }
      if (existing.submitterUserId !== tenant.userId) {
        await tx.notification.create({
          data: {
            workspaceId: tenant.workspaceId,
            userId: existing.submitterUserId,
            type: ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
            refId: companyId,
            title: '管理员已采纳你的企业资料建议并更新档案',
            titleEn: 'An admin approved your company profile suggestion and updated the profile.',
          },
        });
      }
      return row;
    });

    if (existing.submitterUserId !== tenant.userId) {
      this.realtime?.refreshRecipient(tenant.workspaceId, existing.submitterUserId);
    }
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'onboarding.suggestion.approve',
      target: existing.id,
      detail: {
        kind: existing.kind,
        companyId,
        appliedToEngine: true,
        unappliedFields,
        updatedCompanyVersion,
      },
    });

    return {
      data: {
        id: updated.id,
        companyId: updated.companyId,
        baseVersion: updated.baseVersion,
        kind: updated.kind,
        payload: updated.payload,
        note: updated.note,
        status: updated.status,
        decidedAt: updated.decidedAt?.toISOString() ?? null,
        appliedToEngine: true,
        requiresManualOnboarding: false,
        unappliedFields,
        updatedCompanyVersion,
      },
    };
  }

  /** S-150：管理员驳回成员提交的建档或资料修改建议。 */
  @Post('suggestions/:suggestionId/reject')
  async rejectSuggestion(
    @Req() req: Request,
    @Param('suggestionId') rawId: string,
    @Body() rawBody?: unknown,
  ) {
    const tenant = req.tenant!;
    this.assertAdmin(tenant);
    const suggestionId = followupUuid(rawId);
    if (!suggestionId) throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'suggestionId 必须是 UUID' } });
    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? (rawBody as Record<string, unknown>) : {};
    const decisionNote = typeof body.decisionNote === 'string' ? body.decisionNote.trim().slice(0, 500) || null : null;

    const result = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const existing = await tx.companyOnboardingSuggestion.findFirst({
        where: { id: suggestionId, workspaceId: tenant.workspaceId },
      });
      if (!existing) return { kind: 'not_found' as const };
      const now = new Date();
      const staleCutoff = new Date(now.getTime() - SUGGESTION_APPLYING_TTL_MS);
      const isStaleApplying =
        existing.status === 'APPLYING' && existing.updatedAt.getTime() <= staleCutoff.getTime();
      if (existing.status === 'APPLYING' && !isStaleApplying) return { kind: 'applying' as const };
      if (existing.status !== 'PENDING' && !isStaleApplying) return { kind: 'decided' as const };
      const claimed = await tx.companyOnboardingSuggestion.updateMany({
        where: {
          id: existing.id,
          workspaceId: tenant.workspaceId,
          OR: [
            { status: 'PENDING' },
            { status: 'APPLYING', updatedAt: { lte: staleCutoff } },
          ],
        },
        data: {
          status: 'REJECTED',
          decidedByUserId: tenant.userId,
          decisionNote,
          decidedAt: now,
          updatedAt: now,
        },
      });
      if (claimed.count === 0) {
        const fresh = await tx.companyOnboardingSuggestion.findFirst({
          where: { id: existing.id, workspaceId: tenant.workspaceId },
          select: { status: true },
        });
        return fresh?.status === 'APPLYING' ? { kind: 'applying' as const } : { kind: 'decided' as const };
      }
      const row = await tx.companyOnboardingSuggestion.findFirstOrThrow({
        where: { id: existing.id, workspaceId: tenant.workspaceId },
      });
      if (existing.submitterUserId !== tenant.userId) {
        await tx.notification.create({
          data: {
            workspaceId: tenant.workspaceId,
            userId: existing.submitterUserId,
            type: ONBOARDING_SUGGESTION_DECIDED_NOTIFICATION,
            refId: existing.companyId ?? existing.id,
            title: '管理员已驳回你提交的企业资料建议',
            titleEn: 'An admin declined your company profile suggestion.',
          },
        });
      }
      return { kind: 'rejected' as const, row };
    });

    if (result.kind === 'not_found') {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '找不到对应的资料修改建议' } });
    }
    if (result.kind === 'applying') {
      throw new ConflictException({ error: { code: 'SUGGESTION_ALREADY_APPLYING', message: '另一位管理员正在采纳该建议，无法驳回' } });
    }
    if (result.kind === 'decided') {
      throw new ConflictException({ error: { code: 'SUGGESTION_ALREADY_DECIDED', message: '该建议已处理' } });
    }

    const updated = result.row;
    if (updated.submitterUserId !== tenant.userId) {
      this.realtime?.refreshRecipient(tenant.workspaceId, updated.submitterUserId);
    }
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'onboarding.suggestion.reject',
      target: updated.id,
      detail: { kind: updated.kind, companyId: updated.companyId },
    });

    return {
      data: {
        id: updated.id,
        companyId: updated.companyId,
        baseVersion: updated.baseVersion,
        kind: updated.kind,
        status: updated.status,
        decisionNote: updated.decisionNote,
        decidedAt: updated.decidedAt?.toISOString() ?? null,
      },
    };
  }

  @Get('status')
  async status(@Req() req: Request) {
    const tenant = req.tenant!;
    return {
      data: {
        complete: tenant.onboardingCompleted,
        companyId: tenant.onboardingCompanyId,
      },
    };
  }

  /** 启动/恢复理解预览：建草稿档案（或复用既有草稿）并驱动一次理解。 */
  @Post('preview')
  async startPreview(@Req() req: Request, @Body() raw: unknown) {
    const tenant = req.tenant!;
    this.assertAdmin(tenant);
    this.assertNotCompleted(tenant);
    const input = parsePreviewBody(raw);
    const websiteForCreate = input.manual ? undefined : input.website;
    // 同一工作空间 + 同一创建请求中的官网/名称复用同一次建档（引擎幂等键），
    // 避免超时重试或双击建出第二份草稿与第二条理解事件。
    const previewIdempotencyKey = `onboarding-preview:${createHash('sha256')
      .update(`${tenant.workspaceId}|${websiteForCreate ?? ''}|${input.name ?? ''}`)
      .digest('hex')}`;

    let companyId = tenant.onboardingCompanyId;
    let existing: EngineCompany | null = null;
    if (companyId) {
      const fetched = await this.callEngine(tenant, 'GET', `/companies/${companyId}`);
      if (fetched.status === 404) {
        companyId = null;
        await this.clearCompanyId(tenant.workspaceId);
      } else if (fetched.status >= 400) {
        throw this.engine.clientException(fetched.status, fetched.body, fetched.headers);
      } else {
        existing = (fetched.body as { data?: EngineCompany } | null)?.data ?? null;
      }
    }

    if (companyId && existing) {
      if (
        (existing.status === 'REVIEW' || existing.status === 'DRAFT') &&
        existing.understandingDeepState && input.website && !input.manual
      ) {
        // 必须让引擎在同一事务内比较网址、取消旧轮和发起新轮，不能先 PATCH 官网。
        if (input.website === existing.website && existing.understandingDeepState === 'running') {
          throw new ConflictException({ error: { code: 'UNDERSTANDING_DEEP_IN_PROGRESS' } });
        }
        if (input.website !== existing.website) {
          await this.startUnderstanding(tenant, companyId, input.website);
        }
      } else if (existing.status === 'DRAFT') {
        const current = await this.fetchPreview(tenant, companyId);
        const pending = isUnderstandingPending(current);
        // 待处理的理解命令携带旧官网，等本轮结束再改。
        if (
          pending &&
          input.website !== undefined &&
          input.website !== existing.website
        ) {
          throw new ConflictException({
            error: {
              code: 'ONBOARDING_UNDERSTANDING_IN_PROGRESS',
              message: '官网理解正在进行中，暂不能修改官网；等本轮结束后再改',
            },
          });
        }
        const patch: Record<string, string> = {};
        if (input.name !== undefined && input.name !== existing.name) patch.name = input.name;
        if (input.website !== undefined && input.website !== existing.website) patch.website = input.website;
        if (input.productDescription !== undefined) patch.productDescription = input.productDescription;
        if (Object.keys(patch).length > 0) {
          await this.patchDraft(tenant, companyId, patch);
        }
        const shouldStart =
          !input.manual && !pending &&
          Boolean(patch.website ?? existing.website) &&
          (patch.website !== undefined ||
            current.state === 'failed' ||
            (input.website !== undefined && current.state === 'not_started'));
        if (shouldStart) await this.startUnderstanding(tenant, companyId);
      }
    } else {
      const createBody: Record<string, string> = {
        ...(websiteForCreate === undefined ? {} : { website: websiteForCreate }),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.productDescription === undefined
          ? {}
          : { productDescription: input.productDescription }),
      };
      const headers: Record<string, string> = { 'idempotency-key': previewIdempotencyKey };
      const result = await this.callEngine(tenant, 'POST', '/companies', {
        body: createBody,
        headers,
      });
      if (result.status >= 400) throw this.engine.clientException(result.status, result.body, result.headers);
      const createdId = (result.body as { data?: { id?: unknown } } | null)?.data?.id;
      if (typeof createdId !== 'string') {
        throw new HttpException(
          { error: { code: 'ONBOARDING_ENGINE_RESPONSE_INVALID', message: '引擎返回缺少企业档案 id' } },
          502,
        );
      }
      companyId = createdId;
      await this.prisma.workspace.update({
        where: { id: tenant.workspaceId },
        data: { onboardingCompanyId: companyId },
      });
      if (input.manual && input.website !== undefined) {
        // 先关联草稿，保存官网失败时下一次可复用同一份档案。
        await this.patchDraft(tenant, companyId, { website: input.website });
      }
    }

    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'onboarding.preview_started',
      target: tenant.workspaceId,
      detail: {
        companyId,
        kind: input.manual || input.website === undefined ? 'manual' : 'website',
      },
    });
    const preview = await this.fetchPreview(tenant, companyId);
    return { data: { started: true, preview } };
  }

  /** 恢复或只读回看建档理解预览；没有关联档案时 started=false，已完成建档后仍可只读查看。 */
  @Get('preview')
  async preview(@Req() req: Request) {
    const tenant = req.tenant!;
    const companyId = tenant.onboardingCompanyId;
    if (!companyId) return { data: { started: false } };
    const fetched = await this.callEngine(tenant, 'GET', `/companies/${companyId}`);
    if (fetched.status === 404) {
      await this.clearCompanyId(tenant.workspaceId);
      return { data: { started: false } };
    }
    if (fetched.status >= 400) throw this.engine.clientException(fetched.status, fetched.body, fetched.headers);
    const preview = await this.fetchPreview(tenant, companyId);
    return { data: { started: true, preview } };
  }

  @Post('companies/:companyId/products')
  async updateProducts(@Req() req: Request, @Param('companyId') rawId: string, @Body() raw: unknown) {
    const tenant = req.tenant!;
    this.assertAdmin(tenant);
    const companyId = followupUuid(rawId);
    const input = z.strictObject({
      expectedVersion: z.int().positive(),
      products: z.array(z.string().trim().min(1).max(120)).max(20),
    }).safeParse(raw);
    if (!companyId || !input.success) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '请核对档案版本及产品清单' } });
    }
    const result = await this.callEngine(tenant, 'POST', `/companies/${companyId}/onboarding-facts`, {
      body: input.data satisfies Required<Pick<components['schemas']['OnboardingFactsDto'], 'products' | 'expectedVersion'>>,
    });
    if (result.status >= 400) throw this.engine.clientException(result.status, result.body, result.headers);
    await this.audit.record({
      realm: 'tenant', actorId: tenant.userId, workspaceId: tenant.workspaceId,
      action: 'company.products.updated', target: companyId,
      detail: { previousVersion: input.data.expectedVersion, productCount: input.data.products.length },
    });
    return result.body;
  }

  /** 完成建档：有草稿档案时把勾选事实写回同一档案；否则走旧的一次性建档。 */
  @Post('company')
  async createCompany(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() raw: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const tenant = req.tenant!;
    this.assertAdmin(tenant);
    this.assertNotCompleted(tenant);
    const body = parseOnboardingBody(raw);

    let companyId = tenant.onboardingCompanyId;
    let before: EnginePreview | null = null;
    if (companyId) {
      const fetched = await this.callEngine(tenant, 'GET', `/companies/${companyId}`);
      if (fetched.status === 404) {
        companyId = null;
        await this.clearCompanyId(tenant.workspaceId);
      } else if (fetched.status >= 400) {
        throw this.engine.clientException(fetched.status, fetched.body, fetched.headers);
      } else {
        before = await this.fetchPreviewSafe(tenant, companyId);
        if (isUnderstandingPending(before)) {
          throw new ConflictException({
            error: {
              code: 'ONBOARDING_UNDERSTANDING_IN_PROGRESS',
              message: '官网理解还在进行中，请等预览就绪后再完成建档',
            },
          });
        }
      }
    }

    if (companyId) {
      const facts: OnboardingFacts = {
        ...(body.name === undefined ? {} : { name: body.name as string }),
        ...(body.industry === undefined ? {} : { industry: body.industry as string }),
        ...(body.industryCode === undefined ? {} : { industryCode: body.industryCode as string }),
        ...(body.targetMarkets === undefined ? {} : { targetMarkets: body.targetMarkets as string[] }),
        ...(body.products === undefined ? {} : { products: body.products as string[] }),
        ...(body.productDescription === undefined
          ? {}
          : { productDescription: body.productDescription as string }),
        ...(body.businessEmail === undefined ? {} : { businessEmail: body.businessEmail as string }),
      };
      const result = await this.callEngine(tenant, 'POST', `/companies/${companyId}/onboarding-facts`, {
        body: facts,
      });
      if (result.status >= 400) this.throwOnboardingEngineFailure(result, facts.products);
      await this.prisma.workspace.update({
        where: { id: tenant.workspaceId },
        data: { onboardingCompletedAt: new Date(), onboardingCompanyId: companyId },
      });
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'onboarding.complete',
        target: tenant.workspaceId,
        detail: { companyId, ...completionMetrics(before, facts) },
      });
      res.status(result.status);
      return result.body;
    }

    // 旧路径：没有预览草稿（旧客户端/直接提交）。保持原语义与幂等头。
    if (typeof body.name !== 'string' && typeof body.website !== 'string') {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: '企业名称与官网至少提供一个' },
      });
    }
    // 受控行业必须走预览草稿 + onboarding-facts。
    if (body.industryCode !== undefined) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'industryCode 只能通过理解预览完成建档提交，请先启动预览',
        },
      });
    }
    const headers: Record<string, string> = {};
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

    const result = await this.callEngine(tenant, 'POST', '/companies', { body, headers });
    if (result.status >= 400) {
      this.throwOnboardingEngineFailure(result, body.products);
    }
    const createdCompanyId = (result.body as { data?: { id?: unknown } } | null)?.data?.id;
    if (typeof createdCompanyId !== 'string') {
      throw new HttpException(
        { error: { code: 'ONBOARDING_ENGINE_RESPONSE_INVALID', message: '引擎返回缺少企业档案 id' } },
        502,
      );
    }
    await this.prisma.workspace.update({
      where: { id: tenant.workspaceId },
      data: { onboardingCompletedAt: new Date(), onboardingCompanyId: createdCompanyId },
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'onboarding.complete',
      target: tenant.workspaceId,
      detail: { companyId: createdCompanyId },
    });
    res.status(result.status);
    return result.body;
  }

  private assertAdmin(tenant: TenantRequestContext): void {
    if (tenant.role !== 'admin') {
      throw new HttpException(
        { error: { code: 'FORBIDDEN', message: '只有管理员可以完成企业建档' } },
        403,
      );
    }
  }

  private assertNotCompleted(tenant: TenantRequestContext): void {
    if (tenant.onboardingCompleted) {
      throw new ConflictException({
        error: { code: 'ONBOARDING_ALREADY_COMPLETED', message: '该工作空间已完成引导建档' },
      });
    }
  }

  private async clearCompanyId(workspaceId: string): Promise<void> {
    await this.prisma.workspace.update({
      where: { id: workspaceId },
      data: { onboardingCompanyId: null },
    });
  }

  private async patchDraft(
    tenant: TenantRequestContext,
    companyId: string,
    body: Record<string, string>,
  ): Promise<void> {
    const result = await this.callEngine(tenant, 'PATCH', `/companies/${companyId}`, { body });
    if (result.status >= 400) throw this.engine.clientException(result.status, result.body, result.headers);
  }

  /** 为失败/未启动的草稿启动一次理解。 */
  private async startUnderstanding(tenant: TenantRequestContext, companyId: string, website?: string): Promise<void> {
    const attemptId = randomUUID();
    const result = await this.callEngine(tenant, 'POST', `/companies/${companyId}/understanding/retry`, {
      body: { attemptId, ...(website ? { stage: 'full', website } : {}) },
    });
    if (result.status >= 400) {
      const code = (result.body as { error?: { code?: unknown } } | null)?.error?.code;
      if (!website && code === 'UNDERSTANDING_ALREADY_PENDING') return; // 上一轮还在排队/进行中，直接返回当前状态
      throw this.engine.clientException(result.status, result.body, result.headers);
    }
  }

  /** S-170：后端引擎尚未升级到 20 个产品上限时返回 400，转为可读中文错误码，绝不静默失败。 */
  private throwOnboardingEngineFailure(
    result: { status: number; body: unknown; headers: Record<string, string> },
    products: unknown,
  ): never {
    if (result.status === 400 && Array.isArray(products) && products.length > 5) {
      const serialized = (() => {
        try {
          return JSON.stringify(result.body ?? '').toLowerCase();
        } catch {
          return '';
        }
      })();
      const rawCode = String((result.body as { error?: { code?: unknown } } | null)?.error?.code ?? '').toUpperCase();
      if (
        serialized.includes('product') ||
        serialized.includes('arraymaxsize') ||
        serialized.includes('no more than 5') ||
        serialized.includes('最多 5') ||
        rawCode === 'VALIDATION_ERROR' ||
        rawCode === 'BAD_REQUEST'
      ) {
        throw new BadRequestException({
          error: {
            code: 'ONBOARDING_PRODUCTS_ENGINE_LIMIT',
            message: '当前后端引擎版本暂仅支持最多保存 5 项主营产品，请先保留 5 项以内再保存，或待引擎升级生效后重试。',
          },
        });
      }
    }
    throw this.engine.clientException(result.status, result.body, result.headers);
  }

  /** 网络/连接失败统一折算成 502 三层文案（与旧建档路径一致），不让 Nest 抛裸 500。 */
  private async callEngine(
    tenant: TenantRequestContext,
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    options: Parameters<EngineHttp['call']>[3] = {},
  ) {
    try {
      return await this.engine.call(tenant, method, path, options);
    } catch {
      throw new HttpException({ error: { code: 'MODEL_UPSTREAM_UNUSABLE' } }, 502);
    }
  }

  private async fetchPreview(tenant: TenantRequestContext, companyId: string): Promise<EnginePreview> {
    const result = await this.callEngine(tenant, 'GET', `/companies/${companyId}/understanding-preview`);
    if (result.status >= 400) throw this.engine.clientException(result.status, result.body, result.headers);
    const preview = (result.body as { data?: EnginePreview } | null)?.data;
    if (!preview || typeof preview !== 'object') {
      throw new HttpException(
        { error: { code: 'ONBOARDING_PREVIEW_INVALID', message: '引擎返回缺少理解预览' } },
        502,
      );
    }
    return preview;
  }

  private async fetchPreviewSafe(
    tenant: TenantRequestContext,
    companyId: string,
  ): Promise<EnginePreview | null> {
    try {
      return await this.fetchPreview(tenant, companyId);
    } catch {
      return null; // 引擎的 onboarding-facts 接口仍按真实理解状态决定是否可写。
    }
  }
}

/** 完成时记录「建议 vs 勾选」的差异（指标：修正率/接受率）；只留计数与代码，不留原文。 */
function completionMetrics(
  before: EnginePreview | null,
  facts: OnboardingFacts,
): Record<string, unknown> {
  if (!before) return { metrics: 'unavailable' };
  const suggestedProducts = before.products.map((item) => item.name);
  const suggestedMarkets = before.markets.map((item) => item.code);
  const suggestedIndustry = before.industry.suggested.code;
  const chosenProducts = facts.products ?? [];
  const chosenMarkets = facts.targetMarkets ?? [];
  return {
    understandingState: before.state,
    pagesAnalyzed: before.pagesAnalyzed,
    industrySuggested: suggestedIndustry,
    industryChosen: facts.industryCode ?? null,
    industryAccepted: suggestedIndustry !== null && facts.industryCode === suggestedIndustry,
    productsSuggested: suggestedProducts.length,
    productsChosen: chosenProducts.length,
    productsAccepted: chosenProducts.filter((name) => suggestedProducts.includes(name)).length,
    marketsSuggested: suggestedMarkets.length,
    marketsChosen: chosenMarkets.length,
    marketsAccepted: chosenMarkets.filter((code) => suggestedMarkets.includes(code)).length,
  };
}
