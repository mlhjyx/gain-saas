import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { EngineHttp } from '../bff/engine-http.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { recoveryConfigured } from '../shared/recovery-hold.js';
import { employeeProtectionBinding } from './employee-run-identification.js';

const id = z.uuid().toLowerCase();
const request = z.strictObject({
  workspaceId: id, requestId: id, taskRunId: id, action: z.enum(['register', 'status']),
});

export const discoveryProtectionClaim = z.strictObject({
  v: z.literal(1), action: request.shape.action, pauseRequestId: id, pauseOrdinal: z.number().int().min(1).max(1000),
  membershipId: id, requestedBy: id, confirmationAttemptId: id, employeeEvidenceRef: z.uuidv4().toLowerCase(),
  confirmationId: id, planId: id, icpId: id, taskId: id, taskRunId: id, attemptId: id,
  requestSha256: z.string().regex(/^[0-9a-f]{64}$/), runId: id,
});
export type DiscoveryProtectionClaim = z.infer<typeof discoveryProtectionClaim>;

const receipt = z.strictObject({ data: z.strictObject({
  state: z.enum(['NOT_REGISTERED', 'REGISTERED']), inFlight: z.literal('UNVERIFIED'),
}) });
const unknown = Object.freeze({ state: 'UNVERIFIED', inFlight: 'UNVERIFIED' } as const);
type ProtectionClient = Pick<EngineHttp, 'employeeDiscoveryProtection'>;
type Original = Omit<z.infer<typeof request>, 'action'>;

async function resolveClaim(db: PrismaService, hashes: IdempotencyService, input: z.infer<typeof request>) {
  const original = await employeeProtectionBinding(db, hashes, input);
  return original && discoveryProtectionClaim.parse({ v: 1, action: input.action, ...original });
}

async function exchange(engine: ProtectionClient, workspaceId: string, claim: DiscoveryProtectionClaim) {
  // The snapshot and any short local write transaction are closed before HTTP.
  const result = await engine.employeeDiscoveryProtection(workspaceId, claim);
  if (result.status !== 200 ||
      !result.headers.get('cache-control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store')) return unknown;
  const decoded = receipt.safeParse(result.body);
  if (!decoded.success || (claim.action === 'register' && decoded.data.data.state !== 'REGISTERED')) return unknown;
  return decoded.data.data;
}

// Internal, one already committed decision and one original allocation only.
// Do not attach to the customer cancellation route or run inside the pause.
// A lost response is resolved by another status read with the original keys.
export async function protectEmployeeDiscovery(
  db: PrismaService, hashes: IdempotencyService, engine: ProtectionClient, input: unknown,
) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return unknown;
  try {
    const claim = await resolveClaim(db, hashes, parsed.data);
    return claim ? await exchange(engine, parsed.data.workspaceId, claim) : unknown;
  } catch {
    // Includes a pre-upgrade schema, a hold/timeout and an ambiguous POST.
    return unknown;
  }
}

const requested = 'discovery.protection.requested';
export const protectionRegistered = 'discovery.protection.registered';
export const protectionActor = 'saas-discovery-protector';

// Serialize with purge and other instances. Read AFTER acquiring the fence in a
// new READ COMMITTED statement. An intent is a reason to query, never a receipt.
async function record(db: PrismaService, workspaceId: string, claim: DiscoveryProtectionClaim,
  binding: string, action: typeof requested | typeof protectionRegistered) {
  return db.withWorkspace(workspaceId, async tx => {
    await lockFollowupProjection(tx, workspaceId);
    const row = await tx.taskRun.findFirst({ where: {
      workspaceId, id: claim.taskRunId, taskId: claim.taskId, requestedBy: claim.requestedBy,
      planId: claim.planId, attemptKey: claim.attemptId, engineRunId: claim.runId,
      engineRequestSha256: claim.requestSha256, dispatchState: { in: ['CONFIRMED', 'LATE_ACCEPTED'] },
      employeeDiscoveryRun: { reference: claim.employeeEvidenceRef, membershipId: claim.membershipId },
    }, select: { id: true } });
    if (!row || recoveryConfigured()) return false;
    const key = { workspaceId, realm: 'service', actorId: protectionActor, target: row.id };
    const previous = await tx.auditLog.findMany({ where: { ...key, action: { in: [requested, protectionRegistered] } },
      select: { action: true, detail: true }, take: 3 });
    if (previous.some(entry => !isDeepStrictEqual(entry.detail, { binding })) ||
        new Set(previous.map(entry => entry.action)).size !== previous.length) return false;
    if (action === requested && previous.length) return false;
    if (previous.some(entry => entry.action === action)) return true;
    await tx.auditLog.create({ data: { ...key, action, detail: { binding } } });
    return true;
  }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

// Worker only. No supplied identity, broad cancellation or execution client.
export async function reconcileDiscoveryProtection(
  db: PrismaService, hashes: IdempotencyService, engine: ProtectionClient, input: Original,
) {
  const lookup = request.parse({ ...input, action: 'status' });
  const { workspaceId } = lookup;
  const claim = await resolveClaim(db, hashes, lookup);
  if (!claim || recoveryConfigured()) return unknown;
  const binding = hashes.requestHash({ workspaceId, ...claim });
  const status = await exchange(engine, workspaceId, claim);
  if (status.state === 'UNVERIFIED') return unknown;
  if (status.state === 'NOT_REGISTERED') {
    // Only the instance that committed the first intent may register. If it
    // vanishes before a reply, even a concurrent negative GET can be stale.
    if (!await record(db, workspaceId, claim, binding, requested)) return unknown;
    const write = await resolveClaim(db, hashes, { ...lookup, action: 'register' });
    if (!write || !isDeepStrictEqual(write, { ...claim, action: 'register' }) || recoveryConfigured()) return unknown;
    if ((await exchange(engine, workspaceId, write)).state !== 'REGISTERED') return unknown;
  }
  if (!await record(db, workspaceId, claim, binding, protectionRegistered)) return unknown;
  return { state: 'REGISTERED', inFlight: 'UNVERIFIED' } as const;
}
