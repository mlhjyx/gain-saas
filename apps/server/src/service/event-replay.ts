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
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const UUID_SQL = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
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

/** Every UUID found anywhere in the payload (keys and string values, any depth) plus the aggregate ID. */
export function replayRefs(payload: unknown, aggregateId: string | null): string[] {
  const refs = new Set<string>();
  const add = (value: string) => { for (const match of value.matchAll(UUID_ANYWHERE)) refs.add(match[0].toLowerCase()); };
  if (aggregateId) add(aggregateId);
  const stack: unknown[] = [payload];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === 'string') add(value);
    else if (Array.isArray(value)) for (const item of value) stack.push(item);
    else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) { add(key); stack.push(item); }
    }
  }
  return [...refs];
}

/**
 * Fail-closed Art.17 check for replay only. Unlike previouslyErasedRefs, which counts applied
 * deletions for the follow-up projections, any DeletionCompleted in this workspace blocks the
 * replay, whatever its projection state (APPLIED, PENDING, QUARANTINED or legacy NULL), when its
 * subject or erased contacts match a reference of the event. A deletion that is not yet applied
 * and whose subject cannot be read blocks every replay in the workspace until it is resolved.
 */
export async function replayErasureBlock(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  refs: readonly string[],
): Promise<string | null> {
  if (refs.length) {
    const [hit] = await tx.$queryRaw<Array<{ hit: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM event_inbox d, unnest(${refs as string[]}::text[]) AS ref(id)
         WHERE d.workspace_id = ${workspaceId}::uuid AND d.type = 'DeletionCompleted'
           AND (lower(d.payload->>'subject_ref') = ref.id OR lower(d.payload->>'subjectRef') = ref.id
             OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(d.payload->'erased_contact_refs') = 'array'
                  THEN d.payload->'erased_contact_refs' ELSE '[]'::jsonb END) AS erased(id) WHERE lower(erased.id) = ref.id)
             OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(d.payload->'erasedContactRefs') = 'array'
                  THEN d.payload->'erasedContactRefs' ELSE '[]'::jsonb END) AS erased(id) WHERE lower(erased.id) = ref.id))
      ) AS hit`;
    if (hit?.hit) return 'ERASED_REFERENCE';
  }
  const [unresolved] = await tx.$queryRaw<Array<{ hit: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM event_inbox d
       WHERE d.workspace_id = ${workspaceId}::uuid AND d.type = 'DeletionCompleted'
         AND d.projection_status IS DISTINCT FROM 'APPLIED'
         AND NOT (COALESCE(d.payload->>'subject_ref', '') ~* ${UUID_SQL}
           OR COALESCE(d.payload->>'subjectRef', '') ~* ${UUID_SQL}
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(d.payload->'erased_contact_refs') = 'array'
                THEN d.payload->'erased_contact_refs' ELSE '[]'::jsonb END) AS erased(id) WHERE erased.id ~* ${UUID_SQL})
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(d.payload->'erasedContactRefs') = 'array'
                THEN d.payload->'erasedContactRefs' ELSE '[]'::jsonb END) AS erased(id) WHERE erased.id ~* ${UUID_SQL}))
    ) AS hit`;
  return unresolved?.hit ? 'ERASURE_UNRESOLVED' : null;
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
 * still carries original evidence that the current decoder accepts and no deletion touches it.
 * The caller must hold the workspace projection lock when the result gates a write.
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
  return replayErasureBlock(tx, row.workspaceId, replayRefs(row.payload, row.aggregateId));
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
