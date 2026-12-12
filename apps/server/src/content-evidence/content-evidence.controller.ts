import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, Req,
  ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { EngineHttp } from '../bff/engine-http.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { PrismaService } from '../shared/prisma.service.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { digest } from './content-evidence.service.js';

const inputSchema = z.strictObject({
  offeringIds: z.array(z.uuid()).max(20),
  purpose: z.enum(['email', 'whatsapp', 'social', 'site']),
  text: z.string().trim().min(1).max(20000).optional(),
  expectedCacheKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expectedEvidenceRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  evidenceIds: z.array(z.string().min(1).max(200)).min(1).max(100).optional(),
});

const resultSchema = z.object({
  companyId: z.uuid(), purpose: inputSchema.shape.purpose, offeringIds: z.array(z.uuid()),
  cacheKey: z.string(), evidenceRevision: z.string(),
  offerings: z.array(z.object({ id: z.uuid(), snapshotDigest: z.string() })),
  facts: z.array(z.object({
    id: z.uuid(), version: z.int(), versionedRef: z.string(), primaryEvidenceId: z.uuid().nullable(),
    statement: z.string(), offeringId: z.uuid().nullable(), allowedPurposes: z.array(inputSchema.shape.purpose),
    verifiedAt: z.string().nullable(), validUntil: z.string().nullable(),
    evidence: z.array(z.object({
      evidenceId: z.uuid(), sourceType: z.string(), documentId: z.uuid().nullable(),
      parseRevision: z.number().nullable(), documentContentHash: z.string().nullable(),
      chunkSeq: z.number().nullable(), quoteStart: z.number().nullable(), quoteEnd: z.number().nullable(),
    })),
  })),
  gaps: z.array(z.object({ code: z.string(), message: z.string(), suggestedQuestion: z.string().nullable() })),
  draft: z.string().optional(),
  review: z.object({
    allowed: z.boolean(), reviewedText: z.string().nullable(), matchedFactIds: z.array(z.uuid()),
    issues: z.array(z.object({ code: z.string(), message: z.string(), sentenceIndex: z.number().nullable(),
      startChar: z.number().nullable(), endChar: z.number().nullable() })),
    attributions: z.array(z.object({ sentenceIndex: z.number(), startChar: z.number(), endChar: z.number(),
      kind: z.string(), factIds: z.array(z.uuid()) })),
  }),
});

function unavailable(): never {
  throw new ServiceUnavailableException({ error: { code: 'CONTENT_EVIDENCE_UNAVAILABLE',
    message: '暂时无法核实产品资料。请保留原文，稍后重试。' } });
}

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
    return { data: rows.flatMap(({ snapshot, ...row }) => {
      const parsed = provenance.safeParse(snapshot);
      return parsed.success ? [{ ...row, ...parsed.data }] : [];
    }) };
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
    const { offeringIds, purpose, text } = input.data;
    const evaluate = async (request: z.infer<typeof inputSchema>) => {
      const result = await this.engine.call(tenant, 'POST', '/companies/' + companyId + '/content-evidence',
        { body: request, redirect: 'error', timeoutMs: 10000 }).catch(unavailable);
      if (result.status < 200 || result.status >= 300) unavailable();
      const raw = (result.body as { data?: unknown } | null)?.data;
      const parsed = resultSchema.safeParse(raw);
      if (!parsed.success) unavailable();
      const data = parsed.data;
      if (data.companyId !== companyId || data.purpose !== purpose ||
          data.offeringIds.some(id => !offeringIds.includes(id)) ||
          data.facts.some(fact => (fact.offeringId && !offeringIds.includes(fact.offeringId)) ||
            !fact.allowedPurposes.includes(purpose))) unavailable();
      return { data, rawFacts: (raw as { facts: { id: string }[] }).facts };
    };
    const initial = await evaluate(input.data);
    const draft = initial.data.draft;
    // Some engine responses only evaluate the retrieval scope. Require the
    // generated text itself to pass attribution against that same revision.
    const { data, rawFacts } = !text && draft && initial.data.review.allowed &&
      (!initial.data.review.matchedFactIds.length || initial.data.review.reviewedText !== draft)
      ? await evaluate({ ...input.data, text: draft, expectedCacheKey: initial.data.cacheKey,
          expectedEvidenceRevision: initial.data.evidenceRevision })
      : initial;
    const { facts, gaps, review, cacheKey, evidenceRevision } = data;
    const content = text ?? draft;
    const used = facts.filter(fact => review.matchedFactIds.includes(fact.id));
    const products = data.offerings.map(row => [row.id, row.snapshotDigest]).sort();
    // Fingerprint the exact wire representation; never persist raw excerpts or customer text.
    const fingerprints = Object.fromEntries(rawFacts.filter(fact => review.matchedFactIds.includes(fact.id))
      .map(fact => [fact.id, canonicalDigest([fact, products])]));
    const snapshot = {
      offeringIds: data.offeringIds, cacheKey, evidenceRevision, fingerprints,
      scopeHash: digest([companyId, [...data.offeringIds].sort()]),
      evidenceIds: used.map(fact => fact.id),
      versions: Object.fromEntries(used.map(fact => [fact.id, String(fact.version)])),
      allowed: review.allowed && !review.issues.length && !!used.length && !!content?.trim() &&
        review.reviewedText?.trim() === content?.trim() && review.matchedFactIds.length === used.length,
      facts: used.map(({ statement, ...fact }) => ({ ...fact, statementHash: digest(statement) })),
      attributions: review.attributions, issues: review.issues.map(({ message: _message, ...issue }) => issue),
    };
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
