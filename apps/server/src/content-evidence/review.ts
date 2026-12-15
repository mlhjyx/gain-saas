import { ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import type { EngineHttp } from '../bff/engine-http.js';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { digest } from './content-evidence.service.js';

export const inputSchema = z.strictObject({
  offeringIds: z.array(z.uuid()).max(20),
  purpose: z.enum(['email', 'whatsapp', 'social', 'site']),
  text: z.string().trim().min(1).max(20000).optional(),
  expectedCacheKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expectedEvidenceRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  evidenceIds: z.array(z.string().min(1).max(200)).min(1).max(100).optional(),
});

export const resultSchema = z.object({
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

export function unavailable(): never {
  throw new ServiceUnavailableException({ error: { code: 'CONTENT_EVIDENCE_UNAVAILABLE',
    message: '暂时无法核实产品资料。请保留原文，稍后重试。' } });
}

export async function reviewContent(
  engine: EngineHttp, tenant: Parameters<EngineHttp['call']>[0], companyId: string,
  input: z.infer<typeof inputSchema>, generatedClaims: string[] = [],
) {
  const { offeringIds, purpose, text } = input;
  const evaluate = async (request: z.infer<typeof inputSchema>) => {
    const result = await engine.call(tenant, 'POST', '/companies/' + companyId + '/content-evidence',
      { body: request, redirect: 'error', timeoutMs: 10000 }).catch(unavailable);
    if (result.status < 200 || result.status >= 300) unavailable();
    const raw = (result.body as { data?: unknown } | null)?.data;
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success) unavailable();
    const data = parsed.data;
    if (data.companyId !== companyId || data.purpose !== purpose ||
        data.offeringIds.some(id => !offeringIds.includes(id)) ||
        !offeringIds.every(id => data.offeringIds.includes(id)) ||
        data.facts.some(fact => (fact.offeringId && !offeringIds.includes(fact.offeringId)) ||
          !fact.allowedPurposes.includes(purpose))) unavailable();
    return { data, rawFacts: (raw as { facts: { id: string }[] }).facts };
  };
  const initial = await evaluate(input);
  const draft = initial.data.draft;
  // Some engine responses only evaluate the retrieval scope. Require the
  // generated text itself to pass attribution against that same revision.
  const { data, rawFacts } = !text && draft && initial.data.review.allowed &&
    (!initial.data.review.matchedFactIds.length || initial.data.review.reviewedText !== draft)
    ? await evaluate({ ...input, text: draft, expectedCacheKey: initial.data.cacheKey,
        expectedEvidenceRevision: initial.data.evidenceRevision })
    : initial;
  const { facts, gaps, review, cacheKey, evidenceRevision } = data;
  const content = text ?? draft;
  const ids = new Set([...review.matchedFactIds, ...generatedClaims]);
  const used = facts.filter(fact => ids.has(fact.id));
  const products = data.offerings.map(row => [row.id, row.snapshotDigest]).sort();
  // Fingerprint the exact wire representation; never persist raw excerpts or customer text.
  const fingerprints = Object.fromEntries(rawFacts.filter(fact => ids.has(fact.id))
    .map(fact => [fact.id, canonicalDigest([fact, products])]));
  const snapshot = {
    offeringIds: data.offeringIds, cacheKey, evidenceRevision, fingerprints,
    scopeHash: digest([companyId, [...data.offeringIds].sort()]),
    evidenceIds: used.map(fact => fact.id),
    versions: Object.fromEntries(used.map(fact => [fact.id, String(fact.version)])),
    allowed: review.allowed && !review.issues.length && !!used.length && !!content?.trim() &&
      review.reviewedText?.trim() === content?.trim() && ids.size === used.length && ids.size === Object.keys(fingerprints).length,
    facts: used.map(({ statement, ...fact }) => ({ ...fact, statementHash: digest(statement) })),
    attributions: review.attributions, issues: review.issues.map(({ message: _message, ...issue }) => issue),
  };
  return { snapshot, content, draft, facts, gaps, cacheKey, evidenceRevision, review };
}
