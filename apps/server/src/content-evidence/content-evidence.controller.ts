import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, Req,
  UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { EngineHttp } from '../bff/engine-http.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { PrismaService } from '../shared/prisma.service.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { inputSchema, resultSchema, reviewContent } from './review.js';
import { digest, reviewAvailability } from './content-evidence.service.js';

@Controller('api/companies/:companyId/content-evidence')
@UseGuards(TenantGuard)
export class ContentEvidenceController {
  constructor(private readonly engine: EngineHttp, private readonly prisma: PrismaService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async history(@Req() req: Request, @Param('companyId') companyId: string) {
    if (!z.uuid().safeParse(companyId).success) throw new BadRequestException();
    const { workspaceId, userId } = req.tenant!;
    const rows = await this.prisma.withWorkspace(workspaceId, tx => tx.contentEvidenceDraft.findMany({
      where: { workspaceId, actorId: userId, companyId, actionKey: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 10,
      select: { id: true, createdAt: true, purpose: true, snapshot: true },
    }));
    const provenance = z.object({
      allowed: z.boolean(), facts: z.array(resultSchema.shape.facts.element.omit({ statement: true })),
      attributions: resultSchema.shape.review.shape.attributions,
    });
    const history = await Promise.all(rows.map(async ({ snapshot, ...row }) => {
      const parsed = provenance.safeParse(snapshot);
      if (!parsed.success) return null;
      const availabilityStatus = parsed.data.allowed
        ? await reviewAvailability(workspaceId, { companyId, purpose: row.purpose, snapshot })
        : 'not_approved';
      return { ...row, ...parsed.data, currentlyAvailable: availabilityStatus === 'available', availabilityStatus };
    }));
    return { data: history.filter(row => row !== null) };
  }

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @OwnsRequestIdempotency()
  async review(@Req() req: Request, @Param('companyId') companyId: string, @Body() body: unknown) {
    const input = inputSchema.safeParse(body);
    if (!z.uuid().safeParse(companyId).success || !input.success) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '请核对公司、产品和文稿。' } });
    }
    const tenant = req.tenant!;
    const { purpose, text } = input.data;
    const { snapshot, content, draft, facts, gaps, cacheKey, evidenceRevision, review } =
      await reviewContent(this.engine, tenant, companyId, input.data);
    const row = await this.prisma.withWorkspace(tenant.workspaceId, tx => tx.contentEvidenceDraft.create({
      data: { workspaceId: tenant.workspaceId, actorId: tenant.userId, companyId, purpose,
        textHash: digest(content?.trim() ?? ''), snapshot },
      select: { id: true },
    }));
    return { data: { evidenceDraftId: row.id, facts, gaps, cacheKey, evidenceRevision,
      draft: text ? undefined : draft, review: { allowed: snapshot.allowed,
        issues: review.issues, attributions: review.attributions, matchedFactIds: review.matchedFactIds } } };
  }
}
