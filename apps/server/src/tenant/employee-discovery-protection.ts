import { z } from 'zod';
import type { EngineHttp } from '../bff/engine-http.js';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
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

// Internal, one already committed decision and one original allocation only.
// Do not attach to the customer cancellation route or run inside the pause.
// A lost response is resolved by another status read with the original keys.
export async function protectEmployeeDiscovery(
  db: PrismaService, hashes: IdempotencyService, engine: Pick<EngineHttp, 'employeeDiscoveryProtection'>, input: unknown,
) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return unknown;
  try {
    const { workspaceId, action } = parsed.data;
    const original = await employeeProtectionBinding(db, hashes, parsed.data);
    if (!original) return unknown;
    const claim = discoveryProtectionClaim.parse({ v: 1, action, ...original });
    // This call takes place only after the read-only snapshot has closed.
    const result = await engine.employeeDiscoveryProtection(workspaceId, claim);
    if (result.status !== 200 ||
        !result.headers.get('cache-control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store')) return unknown;
    const decoded = receipt.safeParse(result.body);
    if (!decoded.success || (action === 'register' && decoded.data.data.state !== 'REGISTERED')) return unknown;
    return decoded.data.data;
  } catch {
    // Includes a pre-upgrade schema, a hold/timeout and an ambiguous POST.
    return unknown;
  }
}
