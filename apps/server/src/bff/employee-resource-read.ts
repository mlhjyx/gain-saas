import { createHash, randomUUID } from 'node:crypto';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { operations } from '@gain-saas/engine-client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import type { EngineTokenSigner } from '../service/engine-token.signer.js';
import { customerHex, customerId, digestCustomer } from '../tenant/employee-customer-access.js';
import { rejectResource, ResourceError } from '../tenant/employee-resource-access.js';
import { checkResourceTime, resourceCheck, type ResourceDecision } from '../tenant/employee-resource-decision.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';

const endpoints = {
  'run-summary': ['GET', '/api/v1/employee-resources/{grantId}/run-summary'],
  document: ['GET', '/api/v1/employee-resources/{grantId}/document'],
  content: ['GET', '/api/v1/employee-resources/{grantId}/content'],
  page: ['GET', '/api/v1/employee-resources/{grantId}/page/{pageNumber}'],
  evidence: ['POST', '/api/v1/employee-resources/{grantId}/evidence'],
} as const;

export type ResourceRoute = keyof typeof endpoints;
export const resourceActions = {
  'run-summary': 'run.result', document: 'document.read', content: 'document.download',
  page: 'document.download', evidence: 'document.ai',
} as const;

type Run = operations['EmployeeResourceController_runSummary_v1'];
type Document = operations['EmployeeResourceController_document_v1'];
type Evidence = operations['EmployeeResourceController_evidence_v1'];
type Content = operations['EmployeeResourceController_content_v1'];
type Page = operations['EmployeeResourceController_page_v1'];
type JsonData = (Run | Document | Evidence)['responses'][200]['content']['application/json']['data'];
type BinaryParams = (Page | Content)['parameters']['path'];

const version = z.int().positive().max(2147483647);
const date = z.iso.datetime({ precision: 3 });
const citation = z.strictObject({ claimId: customerId, claimVersion: version, evidenceId: customerId });
export const evidenceBody = z.union([
  z.strictObject({ search: z.string().trim().min(2).max(500).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u),
    limit: z.int().min(1).max(50) }),
  citation,
]) satisfies z.ZodType<Evidence['requestBody']['content']['application/json']>;
export type EvidenceQuery = z.infer<typeof evidenceBody>;

const fields = {
  'run-summary': z.strictObject({
    state: z.enum(['hidden','not_checked','in_progress','source_failed','partial','unverified',
      'empty_result','has_result','not_displayable']),
    visibleCount: z.int().nonnegative().nullable(),
  }).refine(({ state, visibleCount: n }) => {
    if (state === 'empty_result') return n === 0;
    if (state === 'has_result') return n !== null && n > 0;
    if (state === 'partial') return n === null || n > 0;
    return n === null;
  }),
  document: z.strictObject({
    documentId: customerId, parseRevision: version, sizeBytes: z.int().positive().max(209715200),
    kind: z.enum(['pdf','docx','pptx','other','txt','md']), mimeType: z.string().min(1).max(120),
  }),
  evidence: z.strictObject({ items: z.array(citation.extend({
    statement: z.string().min(1).max(4000), quote: z.string().min(1).max(2000),
  })).max(50) }),
} satisfies Record<'run-summary' | 'document' | 'evidence', z.ZodType<JsonData>>;
const meta = z.strictObject({
  grantId: customerId, workspaceId: customerId, requestId: customerId, requestDigest: customerHex,
  scopeVersion: customerHex, authorityRef: customerHex, validUntil: date,
});
const fileTypes = new Set(['application/pdf','text/plain','text/markdown',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);

export type VerifiedDownload = { handle: FileHandle; size: number; mime: string };
export type ResourceOutput = { until: number } & ({ data: JsonData } | { file: VerifiedDownload });

const unavailable = () => rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
const changed = () => rejectResource('RESOURCE_CHANGED');

async function readJson(response: Response, max: number) {
  if (!response.body || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(response.headers.get('content-type') ?? '') ||
      Number(response.headers.get('content-length')) > max) return unavailable();
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) return unavailable();
      chunks.push(Buffer.from(part.value));
    }
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// Keep the file private through the final SaaS transaction. Verify bytes
// before exposure and release the handle on every rejection or disconnect.
async function receiveFile(response: Response, size: number, expected: string, until: number) {
  if (!response.body) return unavailable();
  const path = join(tmpdir(), 'employee-download-' + randomUUID());
  const file = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
    const digest = createHash('sha256');
    let count = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        count += part.value.byteLength;
        if (count > size || Date.now() >= until) return unavailable();
        digest.update(part.value);
        await file.writeFile(part.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    if (size !== count || digest.digest('hex') !== expected || Date.now() >= until) return unavailable();
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

function deny(status: number, raw: unknown): never {
  const code = z.object({ error: z.object({ code: z.string() }) }).safeParse(raw);
  if (!code.success) return unavailable();
  const reason = code.data.error.code;
  if (status === 404 && reason === 'EMPLOYEE_RESOURCE_NOT_FOUND') rejectResource('NOT_FOUND');
  if (status === 409 && reason === 'RESOURCE_CHANGED') return changed();
  if (status === 403 && reason === 'EMPLOYEE_RESOURCE_DENIED') rejectResource('EMPLOYEE_RESOURCE_DENIED');
  // An old engine may also return a generic 404. Never fall back to the
  // broad report, run, download URL or knowledge search routes.
  return unavailable();
}

export async function readEmployeeResource(
  config: AppConfig, signer: EngineTokenSigner, who: TenantRequestContext, decision: ResourceDecision,
  route: ResourceRoute, requestId: string, query?: EvidenceQuery, pageNumber?: number,
): Promise<ResourceOutput> {
  const { grant, enterpriseId, membershipId, sessionRef, authorityRef, scopeVersion } = decision;
  const { workspaceId, userId } = who;
  if (!Object.hasOwn(endpoints, route) || resourceActions[route] !== grant.action || !decision.target ||
      (route === 'evidence') !== !!query || (route === 'page') !== (pageNumber !== undefined) ||
      (pageNumber !== undefined && (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 10000)))
    rejectResource('VALIDATION_ERROR');
  const params: BinaryParams = { grantId: grant.grantId };
  const [method, template] = endpoints[route];
  const path = template.replace('{grantId}', grant.grantId).replace('{pageNumber}', String(pageNumber));
  const input = !query ? [] : 'search' in query ? [query.search, query.limit]
    : [query.claimId, query.claimVersion, query.evidenceId];
  const requestDigest = digestCustomer([1, grant.action, method, path, ...input]);
  const issuedAt = Math.floor(Date.now() / 1000);
  const exp = Math.min(issuedAt + 15, Math.floor(decision.deadline / 1000));
  if (exp <= issuedAt) rejectResource('EMPLOYEE_RESOURCE_DENIED');
  const check = resourceCheck.parse({ workspaceId, userId, exp, claim: {
    v: 1, actorKind: 'employee', enterpriseId, membershipId, sessionRef, grantId: params.grantId,
    authorityRef, scopeVersion, action: grant.action, purpose: grant.purpose, requestId, requestDigest, issuedAt,
  } });
  const url = new URL(path, config.ENGINE_ORIGIN);
  const token = await signer.mintEmployeeResource(check);
  checkResourceTime(decision.deadline, decision.sessionDeadline);
  const remaining = exp * 1000 - Date.now();
  if (remaining <= 0) return unavailable();
  const binary = route === 'content' || route === 'page';
  const response = await fetch(url, {
    method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(remaining),
    headers: { authorization: 'Bearer ' + token, accept: binary ? 'application/octet-stream' : 'application/json',
      'accept-encoding': 'identity', ...(query && { 'content-type': 'application/json' }) },
    ...(query && { body: JSON.stringify(query) }),
  });
  try {
    if (response.headers.has('content-encoding')) return unavailable();
    if (response.status !== 200) return deny(response.status, await readJson(response, 8192));
    if (response.headers.get('cache-control') !== 'private, no-store') return unavailable();
    if (binary) {
      const headers = response.headers;
      const size = Number(headers.get('content-length'));
      const digest = customerHex.parse(headers.get('x-employee-sha256'));
      const mime = headers.get('x-employee-mime') ?? '';
      const validUntil = date.parse(headers.get('x-employee-until'));
      const until = Date.parse(validUntil);
      const proof = digestCustomer([requestId, authorityRef, scopeVersion, requestDigest,
        grant.grantId, workspaceId, validUntil, digest, mime, size]);
      if (headers.get('content-type') !== 'application/octet-stream' || until > exp * 1000 || until <= Date.now() ||
          !Number.isSafeInteger(size) || size < 1 || size > (route === 'page' ? 1048576 : 209715200) ||
          (route === 'page' ? mime !== 'image/jpeg' : !fileTypes.has(mime) || digest !== grant.contentHash) ||
          headers.get('x-employee-proof') !== proof) return unavailable();
      return { until, file: { handle: await receiveFile(response, size, digest, until), size, mime } };
    }
    const raw = await readJson(response, 2 * 1024 * 1024);
    const parsed = z.strictObject({ data: fields[route], meta }).parse(raw);
    const reply = parsed.meta;
    const until = Date.parse(reply.validUntil);
    if (reply.requestId !== requestId || reply.requestDigest !== requestDigest ||
        reply.grantId !== grant.grantId || reply.workspaceId !== workspaceId ||
        reply.scopeVersion !== scopeVersion || reply.authorityRef !== authorityRef ||
        until > exp * 1000 || until <= Date.now()) return unavailable();
    const { data } = parsed;
    if ('documentId' in data && (data.documentId !== grant.documentId ||
        data.parseRevision !== grant.parseRevision || !fileTypes.has(data.mimeType))) return changed();
    if ('visibleCount' in data) {
      const maximum = new Set(decision.rows.map(row => row.buyerCompanyId)).size;
      if ((maximum === 0 && data.state !== 'hidden') || (data.visibleCount ?? 0) > maximum) return unavailable();
    }
    if ('items' in data && query) {
      if ('search' in query) {
        if (data.items.length > query.limit) return unavailable();
      } else {
        const hit = data.items[0];
        if (!hit || data.items.length !== 1 || hit.claimId !== query.claimId ||
            hit.claimVersion !== query.claimVersion || hit.evidenceId !== query.evidenceId) return unavailable();
      }
    }
    return { data, until };
  } catch (error) {
    if (error instanceof ResourceError) throw error;
    return unavailable();
  } finally {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}
