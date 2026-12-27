import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isJsonObject, projectionInputError } from './event-projection-input.js';

/** First batch approved for operator replay (Q5 ruling, 2026-12-06). */
export const REPLAYABLE_EVENT_TYPES = ['DiscoveryRunCompleted', 'CandidateBatchCompleted', 'LeadQualified'] as const;
export const REPLAY_REASONS = ['DEPENDENCY_FIXED', 'PARSER_RELEASED', 'TRANSIENT_FAILURE'] as const;
/** passthrough-v1 rereads the stored payload unchanged and verifies it with the current decoder. */
export const REPLAY_REPAIR_VERSIONS = ['passthrough-v1'] as const;
export const REPLAY_TICKET_REF = /^[A-Za-z0-9][A-Za-z0-9._#-]{1,63}$/;
export const REPLAY_SERVICE_ACTOR = 'saas-event-consumer';

const REPLAYABLE = new Set<string>(REPLAYABLE_EVENT_TYPES);
const UUID_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function isReplayableType(type: string): boolean {
  return REPLAYABLE.has(type);
}

export interface ReplayInput {
  workspaceId: string;
  type: string;
  schemaVersion: number | null;
  payload: unknown;
  aggregateId: string | null;
  projectionError: string | null;
}

export function replayRequestSha256(input: {
  eventId: string; expectedGeneration: number; reason: string; ticketRef: string; repairVersion: string;
}): string {
  return createHash('sha256').update(JSON.stringify([
    input.eventId.toLowerCase(), input.expectedGeneration, input.reason, input.ticketRef, input.repairVersion,
  ])).digest('hex');
}

/**
 * Workspace states that refuse a replay: a purge receipt in any state, an unconsumed and unexpired
 * purge approval, a non-ACTIVE workspace, or a registry row that is missing or disabled. The event
 * consumer only visits ACTIVE workspaces with an enabled registry row.
 */
export async function replayWorkspaceBlock(tx: Prisma.TransactionClient, workspaceId: string): Promise<string | null> {
  const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { status: true } });
  if (await tx.workspacePurgeReceipt.count({ where: { workspaceId } })
    || await tx.workspacePurgeApproval.count({ where: { workspaceId, consumedAt: null, expiresAt: { gt: new Date() } } })) {
    return 'WORKSPACE_PURGE_PENDING';
  }
  if (workspace?.status !== 'ACTIVE') return 'WORKSPACE_INACTIVE';
  const registry = await tx.workspaceRegistry.findUnique({ where: { workspaceId }, select: { enabled: true } });
  return registry?.enabled === true ? null : 'WORKSPACE_INACTIVE';
}

/**
 * Input checks for a replay. Returns a stable rejection code, or null when the stored payload
 * still carries original evidence that the current decoder accepts.
 * The caller must hold the workspace projection lock when the result gates a write.
 */
export async function replayInputBlock(
  _tx: Prisma.TransactionClient,
  row: ReplayInput,
  repairVersion: string,
): Promise<string | null> {
  if (!REPLAYABLE.has(row.type)) return 'TYPE_NOT_ENABLED';
  // Operator repair of a decoder must not approve a disputed business outcome.
  if (row.type === 'DiscoveryRunCompleted' && row.projectionError?.startsWith('DISCOVERY_REVIEW_')) {
    return 'DISCOVERY_REVIEW_REQUIRED';
  }
  if (!(REPLAY_REPAIR_VERSIONS as readonly string[]).includes(repairVersion)) return 'REPAIR_VERSION_UNKNOWN';
  if (isJsonObject(row.payload) && row.payload.redacted === true) {
    return row.payload.reason === 'GDPR_ART17' ? 'ERASED' : 'REDACTED';
  }
  // The intake stored the receipt time in place of an invalid occurrence time.
  if (row.projectionError === 'INVALID_OCCURRED_AT') return 'OCCURRED_AT_UNRECOVERABLE';
  if (projectionInputError(row.type, row.schemaVersion, row.payload, row.aggregateId)) return 'DECODER_REJECTED';
  return null;
}

/** Redacted diagnostics. Never returns payload values, contacts or free-text errors. */
export function replayDiagnostics(payload: unknown, aggregateId: string | null) {
  const kind = payload === null ? 'null' : Array.isArray(payload) ? 'array' : typeof payload;
  const object = isJsonObject(payload) ? payload : null;
  const keys = object ? Object.keys(object) : [];
  const redacted = object?.redacted === true;
  return {
    payloadKind: kind,
    redacted,
    redactionReason: redacted && typeof object?.reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(object.reason)
      ? object.reason : null,
    keyCount: keys.length,
    topLevelKeys: keys.filter((key) => SAFE_KEY.test(key)).sort().slice(0, 30),
    aggregateIdKind: aggregateId === null ? 'none' : UUID_REF.test(aggregateId) ? 'uuid' : 'other',
  };
}
