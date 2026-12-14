import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpException,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { TenantGuard, type TenantRequestContext } from '../tenant/tenant.guard.js';
import { EngineHttp } from './engine-http.js';

const TARGET_MARKET = /^[A-Z]{2}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const INDUSTRY_CODE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/;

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
  ) {}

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
