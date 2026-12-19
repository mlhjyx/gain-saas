import { canonicalizeSuppressionChannel } from '@gain-saas/shared';
import { Prisma } from '@prisma/client';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { blindIndexEquals, computeAllPiiBlindIndexes, computePiiBlindIndex } from '../shared/pii-crypto.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { normalizeReviewAddress } from './outreach-recipient-review.js';

type Tx = Prisma.TransactionClient;
type Crypto = Pick<PiiCryptoService, 'requireKeyring' | 'enabled'>;
type Purpose = 'OUTREACH' | 'MANUAL_REPLY';
type SyncState = 'LOCAL_ONLY' | 'PENDING' | 'SYNCED' | 'TERMINAL_FAILED';
type Signal = 'recipient_request' | 'unsubscribe' | 'unsubscribe_link' | 'complaint' | 'hard_bounce';
type HoldKind = 'HISTORICAL_GAP' | 'KEY_UNAVAILABLE' | 'UNRESOLVED_TARGET';
type AddressKind = 'NONE' | 'CANONICAL_EMAIL' | 'REVIEW_ADDRESS';
type Address = { kind: Exclude<AddressKind, 'NONE'>; value: string };

interface ContactReference {
  readonly kind: 'LOCAL_CONSENT';
  readonly contactRef: string;
  readonly basisId: string;
}

interface EventInput {
  readonly purpose: Purpose;
  readonly signal: Signal;
  readonly sourceType: string;
  readonly sourceEventId: string;
  readonly targetOrdinal: number;
  readonly effectiveFrom: Date;
  readonly effectiveUntil?: Date | null;
  readonly contact?: ContactReference | null;
}

interface RecordInput extends EventInput {
  readonly address?: string | null;
  readonly syncState: SyncState;
}

interface LookupInput {
  readonly workspaceId: string;
  readonly purpose: Purpose;
  readonly address?: string | null;
  readonly contact?: ContactReference | null;
  readonly at: Date;
}

type RecordResult =
  | { status: 'RECORDED'; factId: string }
  | { status: 'HELD_PENDING_REVIEW'; holdId: string; reason: HoldKind }
  | { status: 'HOLD_ALREADY_RESOLVED'; holdId: string };

export type LocalSuppressionDecision = 'BLOCKED' | 'PENDING_REVIEW' | 'NO_LOCAL_MATCH';

type ErrorCode =
  | 'LOCAL_SUPPRESSION_INVALID_INPUT'
  | 'LOCAL_SUPPRESSION_WORKSPACE_CONTEXT'
  | 'LOCAL_SUPPRESSION_CONFLICT'
  | 'LOCAL_SUPPRESSION_ADDRESS_UNVERIFIED'
  | 'LOCAL_SUPPRESSION_RETRY'
  | 'LOCAL_SUPPRESSION_STORAGE_FAILURE';

class LocalSuppressionError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
    this.name = 'LocalSuppressionError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INDEX_PURPOSE = OUTREACH_PII_PURPOSE.LOCAL_SUPPRESSION_ADDRESS_INDEX;
const RESOLUTION_ACTION = 'outreach.local_suppression_hold.resolved';

const SIGNAL_LEVEL = {
  recipient_request: 'PREFERENCE',
  unsubscribe: 'LEGAL',
  unsubscribe_link: 'LEGAL',
  complaint: 'LEGAL',
  hard_bounce: 'ADDRESS_ONLY',
} as const satisfies Record<Signal, string>;

function valid(value: unknown): asserts value {
  if (!value) throw new LocalSuppressionError('LOCAL_SUPPRESSION_INVALID_INPUT');
}

function checkedId(value: string): string {
  valid(typeof value === 'string' && UUID.test(value));
  return value.toLowerCase();
}

function checkPurpose(purpose: Purpose): void {
  valid(purpose === 'OUTREACH' || purpose === 'MANUAL_REPLY');
}

function checkTime(time: Date): void {
  valid(time instanceof Date && Number.isFinite(time.getTime()));
}

function normalizedContact(contact: ContactReference | null | undefined): ContactReference | null {
  if (contact?.kind !== 'LOCAL_CONSENT' || typeof contact.contactRef !== 'string'
      || typeof contact.basisId !== 'string' || !UUID.test(contact.contactRef) || !UUID.test(contact.basisId)) return null;
  return { kind: contact.kind, contactRef: contact.contactRef.toLowerCase(), basisId: contact.basisId.toLowerCase() };
}

function addressFor(raw: string | null | undefined): Address | null {
  if (typeof raw !== 'string') return null;
  const email = canonicalizeSuppressionChannel('email', raw);
  if (email) return { kind: 'CANONICAL_EMAIL', value: `email:${email}` };
  const reviewAddress = normalizeReviewAddress(raw);
  return reviewAddress ? { kind: 'REVIEW_ADDRESS', value: `review:${reviewAddress}` } : null;
}

async function storage<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof LocalSuppressionError) throw error;
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2034' || ['55P03', '40001', '40P01'].includes(String(error.meta?.code))) {
        throw new LocalSuppressionError('LOCAL_SUPPRESSION_RETRY');
      }
      if (error.code === 'P2002' || error.meta?.code === '23505') {
        throw new LocalSuppressionError('LOCAL_SUPPRESSION_CONFLICT');
      }
    }
    // Database errors may carry query parameters or row details. Keep the public error fixed.
    throw new LocalSuppressionError('LOCAL_SUPPRESSION_STORAGE_FAILURE');
  }
}

function requireContext(ok: unknown): void {
  if (!ok) throw new LocalSuppressionError('LOCAL_SUPPRESSION_WORKSPACE_CONTEXT');
}

function requireReplayRow<T>(row: T | undefined | null): T {
  if (!row) throw new LocalSuppressionError('LOCAL_SUPPRESSION_RETRY');
  return row;
}

function requireSamePayload(same: boolean): void {
  if (!same) throw new LocalSuppressionError('LOCAL_SUPPRESSION_CONFLICT');
}

function contactProof(workspaceId: string, contact: ContactReference | null): Prisma.Sql {
  return Prisma.sql`SELECT c.contact_ref FROM public.outreach_consent c
    WHERE c.workspace_id = ${workspaceId}::uuid AND c.id = ${contact?.basisId ?? null}::uuid
      AND c.contact_ref = ${contact?.contactRef ?? null}::uuid AND c.channel = 'email'`;
}

/** Read the applicable local restriction set at one database snapshot. */
export async function checkLocalSuppression(
  tx: Tx, crypto: Crypto, input: LookupInput,
): Promise<LocalSuppressionDecision> {
  const ws = checkedId(input.workspaceId);
  checkPurpose(input.purpose);
  checkTime(input.at);
  const contact = normalizedContact(input.contact);
  const address = addressFor(input.address);
  const addressKind = address?.kind ?? 'NONE';
  const keyring = address && crypto.enabled ? crypto.requireKeyring() : null;
  const keyIds = keyring ? Array.from(keyring.keys.keys()) : [];
  const indexes = address && keyring ? computeAllPiiBlindIndexes(keyring, ws, address.value, INDEX_PURPOSE) : [];
  const appliesToPurpose = Prisma.sql`(
    s.purpose = ${input.purpose}
    OR s.signal_type = 'hard_bounce'
    OR (${input.purpose} = 'MANUAL_REPLY' AND s.purpose = 'OUTREACH'
      AND s.signal_type IN ('unsubscribe', 'unsubscribe_link', 'complaint'))
  )`;

  return storage(async () => {
    const [row] = await tx.$queryRaw<Array<{ context_ok: boolean; blocked: boolean; pending: boolean }>>`
      WITH context AS (
        SELECT w.id FROM public.workspace w
        WHERE w.id = ${ws}::uuid AND w.id = public.current_workspace_id()
          AND NOT (w.status = 'ARCHIVED' AND w.status_note IS NOT DISTINCT FROM 'PURGED')
      ),
      verified_contact AS (${contactProof(ws, contact)}),
      active_fact AS NOT MATERIALIZED (
        SELECT s.* FROM public.outreach_local_suppression_fact s
        WHERE s.workspace_id = (SELECT id FROM context) AND s.channel = 'email'
          AND ${appliesToPurpose} AND s.revoked_at IS NULL
          AND s.effective_from <= ${input.at}::timestamptz
          AND (s.effective_until IS NULL OR s.effective_until > ${input.at}::timestamptz)
      )
      SELECT EXISTS (SELECT 1 FROM context) AS context_ok,
        EXISTS (
          SELECT 1 FROM active_fact f
          WHERE (f.address_match_kind = ${addressKind} AND f.match_index = ANY(${indexes}::text[]))
            OR (f.signal_type <> 'hard_bounce' AND f.contact_ref = (SELECT contact_ref FROM verified_contact))
        ) AS blocked,
        (
          ${addressKind !== 'CANONICAL_EMAIL' || !keyring}
          OR EXISTS (
            SELECT 1 FROM active_fact f
            WHERE f.address_match_kind = ${addressKind} AND f.match_key_id IS NOT NULL
              AND NOT (f.match_key_id = ANY(${keyIds}::text[]))
          )
          OR EXISTS (
            SELECT 1 FROM public.outreach_local_suppression_hold s
            WHERE s.workspace_id = (SELECT id FROM context) AND s.channel = 'email'
              AND ${appliesToPurpose} AND s.resolved_at IS NULL
              AND (
                (s.hold_kind = 'KEY_UNAVAILABLE' AND (
                  s.address_match_kind = ${addressKind}
                  OR s.contact_ref = (SELECT contact_ref FROM verified_contact)
                ))
                OR (s.hold_kind <> 'KEY_UNAVAILABLE' AND (
                  s.contact_ref IS NULL OR s.contact_ref = (SELECT contact_ref FROM verified_contact)
                ))
              )
          )
        ) AS pending
    `;
    requireContext(row?.context_ok);
    if (row.blocked) return 'BLOCKED';
    return row.pending ? 'PENDING_REVIEW' : 'NO_LOCAL_MATCH';
  });
}

function normalizeEvent(workspaceId: string, event: EventInput) {
  checkPurpose(event.purpose);
  valid(Object.hasOwn(SIGNAL_LEVEL, event.signal));
  valid(typeof event.sourceType === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(event.sourceType));
  valid(Number.isInteger(event.targetOrdinal) && event.targetOrdinal >= 0 && event.targetOrdinal <= 2_147_483_647);
  checkTime(event.effectiveFrom);
  const effectiveUntil = event.effectiveUntil ?? null;
  if (effectiveUntil !== null) {
    checkTime(effectiveUntil);
    valid(effectiveUntil > event.effectiveFrom);
  }
  return {
    key: {
      workspaceId,
      channel: 'email',
      purpose: event.purpose,
      sourceType: event.sourceType,
      sourceEventId: checkedId(event.sourceEventId),
      targetOrdinal: event.targetOrdinal,
    },
    signalType: event.signal,
    effectiveFrom: event.effectiveFrom,
    effectiveUntil,
  };
}

type Event = ReturnType<typeof normalizeEvent>;

function eventValues(event: Event) {
  const { workspaceId, channel, purpose, sourceType, sourceEventId, targetOrdinal } = event.key;
  return Prisma.sql`${workspaceId}::uuid, ${channel}, ${purpose}, ${sourceType}, ${sourceEventId}::uuid,
    ${targetOrdinal}, ${event.signalType}, ${event.effectiveFrom}::timestamptz, ${event.effectiveUntil}::timestamptz`;
}

async function checkedContact(tx: Tx, ws: string, requested: ContactReference | null): Promise<ContactReference | null> {
  if (!requested) return null;
  const [row] = await tx.$queryRaw<Array<{ contact_ref: string }>>(contactProof(ws, requested));
  return row ? requested : null;
}

interface StoredEvent {
  signalType: string;
  addressMatchKind: string;
  contactRef: string | null;
  contactRefBasisKind: string | null;
  contactRefBasisId: string | null;
  effectiveFrom: Date;
  effectiveUntil: Date | null;
}

function sameSignalAndInterval(row: StoredEvent, event: Event): boolean {
  return row.signalType === event.signalType
    && row.effectiveFrom.getTime() === event.effectiveFrom.getTime()
    && row.effectiveUntil?.getTime() === event.effectiveUntil?.getTime();
}

function sameContact(row: StoredEvent, contact: ContactReference | null): boolean {
  return row.contactRef === (contact?.contactRef ?? null) && row.contactRefBasisKind === (contact?.kind ?? null)
    && row.contactRefBasisId === (contact?.basisId ?? null);
}

function sameEvent(row: StoredEvent, event: Event, addressKind: AddressKind, contact: ContactReference | null): boolean {
  return sameSignalAndInterval(row, event) && row.addressMatchKind === addressKind && sameContact(row, contact);
}

async function saveHold(
  tx: Tx, event: Event, reason: HoldKind, addressKind: AddressKind, contact: ContactReference | null,
): Promise<RecordResult> {
  // Validate the actual destination, including a replay that lost its key.
  // A non-key hold may predate a more precise fact. Returning that exact hold
  // does not widen the fact or reopen a resolved incident.
  await requireCompatibleHolds(tx, event, addressKind, contact, reason);
  const scope = { ...event.key, holdKind: reason, contactRef: contact?.contactRef ?? null };
  if (reason !== 'KEY_UNAVAILABLE') {
    const fact = await findFact(tx, event);
    if (fact) requireSamePayload(sameSignalAndInterval(fact, event));
    const history = await tx.outreachLocalSuppressionHold.findFirst({
      where: scope,
      orderBy: { resolvedAt: { sort: 'asc', nulls: 'first' } },
    });
    if (history) {
      requireSamePayload(sameEvent(history, event, addressKind, contact));
      return history.resolvedAt
        ? { status: 'HOLD_ALREADY_RESOLVED', holdId: history.id }
        : { status: 'HELD_PENDING_REVIEW', holdId: history.id, reason };
    }
    // A missing contact on an address fact never denotes a workspace-wide gap.
    if (fact) requireSamePayload(reason === 'HISTORICAL_GAP' && contact !== null && sameContact(fact, contact));
  }
  const [inserted] = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO public.outreach_local_suppression_hold
      (workspace_id, channel, purpose, source_type, source_event_id, target_ordinal, signal_type,
       effective_from, effective_until, hold_kind, address_match_kind, contact_ref, contact_ref_basis_kind, contact_ref_basis_id)
    VALUES (${eventValues(event)}, ${reason}, ${addressKind}, ${contact?.contactRef ?? null}::uuid,
      ${contact?.kind ?? null}, ${contact?.basisId ?? null}::uuid)
    ON CONFLICT (workspace_id, channel, purpose, source_type, source_event_id, target_ordinal, hold_kind, contact_ref)
      WHERE resolved_at IS NULL DO NOTHING
    RETURNING id
  `;
  if (inserted) return { status: 'HELD_PENDING_REVIEW', holdId: inserted.id, reason };
  const row = requireReplayRow(await tx.outreachLocalSuppressionHold.findFirst({
    where: { ...scope, resolvedAt: null },
  }));
  requireSamePayload(sameEvent(row, event, addressKind, contact));
  return { status: 'HELD_PENDING_REVIEW', holdId: row.id, reason };
}

async function findFact(tx: Tx, event: Event) {
  return tx.outreachLocalSuppressionFact.findUnique({
    where: { workspaceId_channel_purpose_sourceType_sourceEventId_targetOrdinal: event.key },
  });
}

async function requireCompatibleHolds(
  tx: Tx, event: Event, addressKind: AddressKind, contact: ContactReference | null, incomingHold?: HoldKind,
): Promise<void> {
  const { workspaceId, channel, purpose, sourceType, sourceEventId, targetOrdinal } = event.key;
  const contactMismatch = Prisma.sql`(
    s.contact_ref IS DISTINCT FROM ${contact?.contactRef ?? null}::uuid
    OR s.contact_ref_basis_kind IS DISTINCT FROM ${contact?.kind ?? null}::text
    OR s.contact_ref_basis_id IS DISTINCT FROM ${contact?.basisId ?? null}::uuid
  )`;
  // Two holds must describe the same scope. A contact-specific historical
  // gap can coexist with a missing-key hold for that same verified contact.
  // Without a contact, NONE is workspace-wide, not an alias for an address.
  const scopeConflict = incomingHold
    ? Prisma.sql`(${contactMismatch} OR (
        s.address_match_kind IS DISTINCT FROM ${addressKind}::text
        AND (s.contact_ref IS NULL OR (s.address_match_kind <> 'NONE' AND ${addressKind}::text <> 'NONE'))
      ))`
    : Prisma.sql`(
        (s.hold_kind = 'KEY_UNAVAILABLE' AND
          (${contactMismatch} OR s.address_match_kind IS DISTINCT FROM ${addressKind}::text))
        OR (s.contact_ref IS NOT NULL AND ${contactMismatch})
      )`;
  const [row] = await tx.$queryRaw<Array<{ conflict: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM public.outreach_local_suppression_hold s
      WHERE s.workspace_id = ${workspaceId}::uuid AND s.channel = ${channel} AND s.purpose = ${purpose}
        AND s.source_type = ${sourceType} AND s.source_event_id = ${sourceEventId}::uuid
        AND s.target_ordinal = ${targetOrdinal}
        AND (s.signal_type <> ${event.signalType}
          OR s.effective_from IS DISTINCT FROM ${event.effectiveFrom}::timestamptz
          OR s.effective_until IS DISTINCT FROM ${event.effectiveUntil}::timestamptz
          OR ${scopeConflict})
    ) AS conflict
  `;
  requireSamePayload(!requireReplayRow(row).conflict);
}

async function record(
  tx: Tx, crypto: Crypto, ws: string, input: RecordInput,
): Promise<RecordResult> {
  const event = normalizeEvent(ws, input);
  valid(['LOCAL_ONLY', 'PENDING', 'SYNCED', 'TERMINAL_FAILED'].includes(input.syncState));
  valid(input.signal !== 'hard_bounce' || !input.contact);
  const address = addressFor(input.address);
  const addressKind = address?.kind ?? 'NONE';
  const contact = await checkedContact(tx, ws, normalizedContact(input.contact));
  const keyring = address && crypto.enabled ? crypto.requireKeyring() : null;
  const protectionLevel = SIGNAL_LEVEL[input.signal];
  const isRevocable = input.signal === 'recipient_request';

  if (!address && !contact) return saveHold(tx, event, 'UNRESOLVED_TARGET', 'NONE', null);
  await requireCompatibleHolds(tx, event, addressKind, contact);
  const replay = async (row: NonNullable<Awaited<ReturnType<typeof findFact>>>): Promise<RecordResult> => {
    requireSamePayload(sameEvent(row, event, addressKind, contact)
      && row.protectionLevel === protectionLevel && row.isRevocable === isRevocable);
    if (address) {
      const keyId = requireReplayRow(row.matchKeyId);
      if (!keyring?.keys.has(keyId)) return saveHold(tx, event, 'KEY_UNAVAILABLE', addressKind, contact);
      requireSamePayload(blindIndexEquals(
        requireReplayRow(row.matchIndex), computePiiBlindIndex(keyring, ws, address.value, INDEX_PURPOSE, keyId),
      ));
    }
    return { status: 'RECORDED', factId: row.id };
  };

  const existing = await findFact(tx, event);
  if (existing) return replay(existing);
  if (address && !keyring) return saveHold(tx, event, 'KEY_UNAVAILABLE', addressKind, contact);
  if (address) {
    const priorHold = await tx.outreachLocalSuppressionHold.findFirst({
      where: { ...event.key, holdKind: 'KEY_UNAVAILABLE' },
      orderBy: { resolvedAt: { sort: 'asc', nulls: 'first' } },
      select: { id: true, resolvedAt: true },
    });
    // A recovered key can index this delivery's address. The hold contains no evidence
    // tying that address to the original delivery.
    if (priorHold) {
      if (priorHold.resolvedAt) throw new LocalSuppressionError('LOCAL_SUPPRESSION_ADDRESS_UNVERIFIED');
      return { status: 'HELD_PENDING_REVIEW', holdId: priorHold.id, reason: 'KEY_UNAVAILABLE' };
    }
  }

  const matchKeyId = keyring?.activeKeyId ?? null;
  const matchIndex = address && keyring ? computePiiBlindIndex(keyring, ws, address.value, INDEX_PURPOSE) : null;
  const syncState = addressKind === 'REVIEW_ADDRESS' ? 'LOCAL_ONLY' : input.syncState;
  const [inserted] = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO public.outreach_local_suppression_fact
      (workspace_id, channel, purpose, source_type, source_event_id, target_ordinal, signal_type,
       effective_from, effective_until, protection_level, is_revocable, sync_state, address_match_kind,
       match_key_id, match_index, contact_ref, contact_ref_basis_kind, contact_ref_basis_id)
    VALUES (${eventValues(event)}, ${protectionLevel}, ${isRevocable}, ${syncState}, ${addressKind},
      ${matchKeyId}, ${matchIndex}, ${contact?.contactRef ?? null}::uuid, ${contact?.kind ?? null}, ${contact?.basisId ?? null}::uuid)
    ON CONFLICT ON CONSTRAINT local_suppression_fact_event_key DO NOTHING
    RETURNING id
  `;
  if (inserted) return { status: 'RECORDED', factId: inserted.id };
  return replay(requireReplayRow(await findFact(tx, event)));
}

async function revokePreference(
  tx: Tx, ws: string, input: { factId: string; actorId: string; commandId: string; at: Date },
): Promise<void> {
  const id = checkedId(input.factId);
  const revokedBy = checkedId(input.actorId);
  const revokeCommandId = checkedId(input.commandId);
  checkTime(input.at);
  const byCommand = await tx.outreachLocalSuppressionFact.findUnique({
    where: { workspaceId_revokeCommandId: { workspaceId: ws, revokeCommandId } },
    select: { id: true, revokedBy: true, revokedAt: true },
  });
  if (byCommand) {
    requireSamePayload(byCommand.id === id && byCommand.revokedBy === revokedBy
      && byCommand.revokedAt?.getTime() === input.at.getTime());
    return;
  }
  const updated = await tx.outreachLocalSuppressionFact.updateMany({
    where: {
      id, workspaceId: ws, isRevocable: true, revokedAt: null,
      effectiveFrom: { lte: input.at }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: input.at } }],
    },
    data: { revokedAt: input.at, revokedBy, revokeCommandId },
  });
  requireSamePayload(updated.count === 1);
}

async function resolveHold(
  tx: Tx, ws: string, input: { holdId: string; actorId: string; resolutionCode: string },
): Promise<void> {
  const id = checkedId(input.holdId);
  const resolvedBy = checkedId(input.actorId);
  const { resolutionCode } = input;
  valid(typeof resolutionCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(resolutionCode));
  const [hold] = await tx.$queryRaw<Array<{
    resolved_at: Date | null; resolved_by: string | null; resolution_code: string | null;
  }>>`
    SELECT resolved_at, resolved_by, resolution_code FROM public.outreach_local_suppression_hold
    WHERE id = ${id}::uuid AND workspace_id = ${ws}::uuid FOR UPDATE
  `;
  requireSamePayload(Boolean(hold));
  if (hold.resolved_at) {
    requireSamePayload(hold.resolved_by === resolvedBy && hold.resolution_code === resolutionCode);
    return;
  }
  const audit = await tx.auditLog.create({
    data: { realm: 'ops', workspaceId: ws, actorId: resolvedBy, action: RESOLUTION_ACTION, target: id, detail: { resolutionCode } },
    select: { id: true },
  });
  const [updated] = await tx.$queryRaw<Array<{ id: string }>>`
    UPDATE public.outreach_local_suppression_hold
    SET resolved_at = clock_timestamp(), resolved_by = ${resolvedBy}::uuid, resolution_code = ${resolutionCode},
      resolution_audit_id = ${audit.id}::uuid
    WHERE id = ${id}::uuid AND workspace_id = ${ws}::uuid AND resolved_at IS NULL
    RETURNING id
  `;
  requireReplayRow(updated);
}

// Multiple callers can prepare writers on the same interactive transaction.
// Its database locks are reentrant, so share the operation order across those writers.
const transactionWrites = new WeakMap<Tx, Promise<void>>();

/**
 * Prepare once inside the caller's workspace transaction, before batch, reply, contact or business-row locks.
 * Writes require READ COMMITTED. On LOCAL_SUPPRESSION_RETRY, roll back and start a new transaction.
 * An authorized caller supplies verified resolution evidence through its own workflow before calling resolveHold.
 * Propagate failures out of the transaction. Alert after commit when a hold is returned, and alert on failed storage.
 */
export async function prepareLocalSuppressionWrite(
  tx: Tx & { readonly $transaction?: never },
  workspaceId: string,
  crypto: Crypto,
) {
  // A singleton PrismaService can forward calls to different transactions.
  // Only the callback client is a stable key for the transaction's write queue.
  valid(typeof Reflect.get(tx, '$transaction') === 'undefined');
  const ws = checkedId(workspaceId);
  const checkContext = async () => {
    const [row] = await tx.$queryRaw<Array<{ ok: boolean; read_committed: boolean }>>`
      SELECT (${ws}::uuid IS NOT DISTINCT FROM public.current_workspace_id()) AS ok,
        current_setting('transaction_isolation') = 'read committed' AS read_committed
    `;
    requireContext(row?.ok);
    if (!row.read_committed) throw new LocalSuppressionError('LOCAL_SUPPRESSION_RETRY');
  };
  await storage(async () => {
    await checkContext();
    await lockFollowupProjection(tx, ws);
    await lockFollowupClass(tx, ws, 'shared');
    const [row] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.workspace WHERE id = ${ws}::uuid AND id = public.current_workspace_id()
        AND NOT (status = 'ARCHIVED' AND status_note IS NOT DISTINCT FROM 'PURGED')
      FOR SHARE
    `;
    requireContext(row);
  });
  const scoped = <T>(fn: () => Promise<T>) => {
    const queued = transactionWrites.get(tx) ?? Promise.resolve();
    const operation = queued.then(() => storage(async () => {
      await checkContext();
      return fn();
    }));
    // Only the ordering barrier settles unconditionally. The caller still gets
    // the original rejection and must roll back a failed database transaction.
    transactionWrites.set(tx, operation.then(() => undefined, () => undefined));
    return operation;
  };
  return {
    record: (input: RecordInput) => scoped(() => record(tx, crypto, ws, input)),
    holdHistoricalGap: (input: EventInput) => scoped(async () => {
      valid(input.signal !== 'hard_bounce' || !input.contact);
      const event = normalizeEvent(ws, input);
      const contact = await checkedContact(tx, ws, normalizedContact(input.contact));
      return saveHold(tx, event, 'HISTORICAL_GAP', 'NONE', contact);
    }),
    revokePreference: (input: Parameters<typeof revokePreference>[2]) => scoped(() => revokePreference(tx, ws, input)),
    resolveHold: (input: Parameters<typeof resolveHold>[2]) => scoped(() => resolveHold(tx, ws, input)),
  };
}
