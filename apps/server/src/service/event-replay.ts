import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isJsonObject, projectionInputError } from './event-projection-input.js';
import { previouslyErasedRefs } from './qualified-contact-refresh.js';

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

function collectRefs(value: unknown, ids: Set<string>, depth = 0): void {
  if (depth > 8) return;
  if (typeof value === 'string' && UUID_REF.test(value)) ids.add(value.toLowerCase());
  else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectRefs(entry, ids, depth + 1);
  }
}

function containsRef(value: unknown, refs: ReadonlySet<string>, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') return refs.has(value.toLowerCase());
  if (typeof value === 'object') return Object.values(value).some((entry) => containsRef(entry, refs, depth + 1));
  return false;
}

function withoutErasedContacts(payload: Record<string, unknown>, erased: ReadonlySet<string>): Record<string, unknown> {
  const next = { ...payload };
  for (const key of ['contact_refs', 'contacts'] as const) {
    const list = next[key];
    if (Array.isArray(list)) next[key] = list.filter((item) => !containsRef(item, erased));
  }
  return next;
}

/**
 * Input checks for a replay. Returns a stable rejection code, or null when the stored payload
 * still carries original evidence that the current decoder accepts. The caller must hold the
 * workspace projection lock when the result gates a write.
 */
export async function replayInputBlock(
  tx: Prisma.TransactionClient,
  row: ReplayInput,
  repairVersion: string,
): Promise<string | null> {
  if (!REPLAYABLE.has(row.type)) return 'TYPE_NOT_ENABLED';
  if (!(REPLAY_REPAIR_VERSIONS as readonly string[]).includes(repairVersion)) return 'REPAIR_VERSION_UNKNOWN';
  if (isJsonObject(row.payload) && row.payload.redacted === true) {
    return row.payload.reason === 'GDPR_ART17' ? 'ERASED' : 'REDACTED';
  }
  // The intake stored the receipt time in place of an invalid occurrence time.
  if (row.projectionError === 'INVALID_OCCURRED_AT') return 'OCCURRED_AT_UNRECOVERABLE';
  if (projectionInputError(row.type, row.schemaVersion, row.payload, row.aggregateId)) return 'DECODER_REJECTED';
  const refs = new Set<string>();
  collectRefs(row.payload, refs);
  const erased = await previouslyErasedRefs(tx, row.workspaceId, [...refs]);
  if (erased.size) {
    // A contact-only deletion is scrubbed by the projector. Any other erased reference blocks replay.
    const remaining = row.type === 'LeadQualified' && isJsonObject(row.payload)
      ? withoutErasedContacts(row.payload, erased)
      : row.payload;
    if (containsRef(remaining, erased)) return 'ERASED_REFERENCE';
  }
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
