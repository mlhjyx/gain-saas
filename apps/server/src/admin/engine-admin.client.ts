import { ServiceUnavailableException } from '@nestjs/common';
import type { components } from '@gain-saas/engine-client';
import { randomUUID } from 'node:crypto';
import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

type Command = components['schemas']['DocumentLimitCommandDto'];
type Snapshot = components['schemas']['DocumentLimitsDto'];
const count = z.int().nonnegative();
const decision = z.object({
  requestId: z.uuid(), companyId: z.uuid(), operationId: z.uuid().nullable(),
  version: count, maxPerWorkspace: count, maxPerCompany: count, workspaceCount: count,
  workspaceBytes: z.string().regex(/^\d+$/), requestedBytes: z.string().regex(/^\d+$/),
  maxBytesPerWorkspace: z.string().regex(/^\d+$/), companyCount: count, dimension: z.enum(['workspace', 'company', 'both', 'bytes']), decidedAt: z.iso.datetime(),
});
const snapshot = z.object({
  usageDigest: z.string().regex(/^[a-f0-9]{64}$/),
  workspaceId: z.uuid(), operationId: z.uuid().nullable(), version: count, maxPerWorkspace: count,
  maxPerCompany: count, maxBytesPerWorkspace: z.string().regex(/^[1-9]\d{0,12}$/),
  workspaceCount: count, pendingCount: count,
  workspaceBytes: z.string().regex(/^\d+$/), pendingBytes: z.string().regex(/^\d+$/),
  observedAt: z.iso.datetime(),
  companies: z.array(z.object({ companyId: z.uuid(), name: z.string(), count, pendingCount: count })),
  recent: z.array(decision), decision: decision.nullable(),
  matchedDocument: z.object({ documentId: z.uuid(), status: z.string(), version: count }).nullable(),
});

// Never load the tenant signer, relay arbitrary paths or return unvalidated upstream payloads.
export async function readLimits(actor: string, workspace: string, requestId?: string) {
  return dispatch(actor, workspace, requestId ? { requestId } : {});
}
export async function applyLimits(actor: string, workspace: string, command: Command, deadline: number) {
  return dispatch(actor, workspace, command, deadline);
}
async function dispatch(actor: string, workspace: string, input: Command | { requestId?: string }, deadline = Date.now() + 15000): Promise<Snapshot> {
  const { ADMIN_ENGINE_ORIGIN, ADMIN_DOCUMENT_PRIVATE_KEY, ADMIN_DOCUMENT_KEY_ID } = process.env;
  try {
    if (!ADMIN_ENGINE_ORIGIN || !ADMIN_DOCUMENT_PRIVATE_KEY || !ADMIN_DOCUMENT_KEY_ID) throw new Error();
    const target = new URL('/api/v1/admin/document-limits', ADMIN_ENGINE_ORIGIN);
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && target.hostname === '127.0.0.1')) throw new Error();
    const write = 'operationId' in input;
    if (!write && input.requestId) target.searchParams.set('requestId', input.requestId);
    const key = await importPKCS8(ADMIN_DOCUMENT_PRIVATE_KEY, 'RS256');
    if (deadline <= Date.now()) throw new Error();
    const token = await new SignJWT({ workspace, input, scope: write ? 'document-limits:apply' : 'document-limits:read' })
      .setProtectedHeader({ alg: 'RS256', typ: 'gain-admin-documents+jwt', kid: ADMIN_DOCUMENT_KEY_ID })
      .setSubject(actor).setJti(randomUUID()).setIssuedAt().setExpirationTime(Math.floor(deadline / 1000))
      .setAudience('gain-engine-documents').setIssuer('gain-admin').sign(key);
    const response = await fetch(target, {
      method: write ? 'POST' : 'GET', signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store',
      headers: { authorization: 'Bearer ' + token, ...(write ? { 'content-type': 'application/json' } : {}) },
      body: write ? JSON.stringify(input) : undefined,
    });
    if (!response.ok) throw new Error();
    const result = snapshot.parse((await response.json()).data);
    if (result.workspaceId !== workspace ||
        (!write && result.decision && result.decision.requestId !== input.requestId)) throw new Error();
    return result;
  } catch {
    throw new ServiceUnavailableException({ code: 'DOCUMENT_RECEIPT_UNKNOWN' });
  }
}
