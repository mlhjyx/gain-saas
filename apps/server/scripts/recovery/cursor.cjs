'use strict';

/**
 * Controlled recovery-window cursor reconciliation module (one-off CLI helper).
 *
 * Scope:
 * - Compares SaaS `workspace_registry.cursor` and `event_inbox` against Engine
 *   `outbox_delivery (sink = 'saas')` joined with `outbox_event` for one workspace.
 * - Preserves all existing event payloads, projections (`qualified_lead`,
 *   `followup_delivery`, etc.), and event identities; never deletes rows, never
 *   rewrites event bodies, never makes external/network calls, and never
 *   unfreezes or triggers outbound sending or flips `workspace_registry.enabled`.
 *
 * Transaction & access contract:
 * - `engine` and `saas` are already-connected `node-postgres` Client instances.
 * - Caller owns both transactions (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * - `engine` is strictly read-only (`SELECT` only; works inside `BEGIN READ ONLY`).
 * - `saas` is strictly read-only unless `apply === true` AND a provable rewind
 *   is required, in which case ONLY `public.workspace_registry.cursor` (and
 *   `updated_at`) for the specified `workspaceId` is updated.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANONICAL_UINT_RE = /^(0|[1-9][0-9]*)$/;
const SAFE_OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_PG_BIGINT = 9223372036854775807n;
const PULL_SINK = 'saas';
const MAX_REPORTED_ORPHANS = 500;
const MAX_REPORTED_MISMATCHES = 100;

function isPgClient(client) {
  return Boolean(client && typeof client === 'object' && typeof client.query === 'function');
}

function normalizeAggregateId(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s.length === 0 ? null : s;
}

function sanitizeIdentifier(value) {
  const s = normalizeAggregateId(value);
  if (s === null) return null;
  if (UUID_RE.test(s)) return s.toLowerCase();
  if (!s.includes('@') && SAFE_OPAQUE_ID_RE.test(s)) return s;
  return '[REDACTED]';
}

function toIsoOrNull(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function parseCursorBigInt(rawCursor) {
  if (rawCursor === null || rawCursor === undefined) {
    return { valid: true, value: null };
  }
  if (typeof rawCursor !== 'string') {
    return { valid: false, value: null };
  }
  if (!CANONICAL_UINT_RE.test(rawCursor)) {
    return { valid: false, value: null };
  }
  const parsed = BigInt(rawCursor);
  if (parsed < 0n || parsed > MAX_PG_BIGINT) {
    return { valid: false, value: null };
  }
  return { valid: true, value: parsed };
}

function addReason(reasons, code) {
  if (!reasons.includes(code)) {
    reasons.push(code);
  }
}

/**
 * Ensures transaction-local `app.current_workspace_id` matches `workspaceId` so
 * queries work identically under FORCE RLS roles (`app_user`, `gain_saas_app`,
 * `gain_saas`) as well as superusers, without starting/ending transactions or
 * clobbering the caller's GUC for other workspaces in the same transaction.
 */
async function withWorkspaceContext(client, workspaceId, label, fn) {
  // SAVEPOINT proves an open transaction even if a session GUC already matches.
  await client.query('SAVEPOINT recovery_cursor_scope');
  try {
    const prev = (await client.query("SELECT current_setting('app.current_workspace_id',true) AS ws")).rows[0].ws;
    await client.query("SELECT set_config('app.current_workspace_id',$1,true)", [workspaceId]);
    const result = await fn();
    await client.query("SELECT set_config('app.current_workspace_id',$1,true)", [prev ?? '']);
    await client.query('RELEASE SAVEPOINT recovery_cursor_scope');
    return result;
  } catch(error) {
    await client.query('ROLLBACK TO SAVEPOINT recovery_cursor_scope');
    await client.query('RELEASE SAVEPOINT recovery_cursor_scope');
    throw error;
  }
}

// Aligned with relay/event-registry.ts in the engine release under test.
const integrationEvents = [
  'LeadQualified','LeadQualifiedContactsRefreshed','LeadsScored','CandidateBatchCompleted',
  'DiscoveryRunCompleted','ICPActivated','ClaimApproved','ClaimRevoked','ClaimExpired',
  'KnowledgeConflictDetected','SellerDocumentCleanupCompleted','CampaignPlanJobFailed','SanctionsListStale',
];

async function readEngineDeliveries(engine, workspaceId) {
  const res = await engine.query(
    `SELECT
       d.id::text AS delivery_id,
       lower(d.event_id::text) AS event_id,
       d.status AS delivery_status,
       d.acked_at,
       d.created_at AS delivery_created_at,
       e.event_id::text AS source_event_id,
       e.workspace_id::text AS source_workspace_id,
       e.event_type,
       e.aggregate_id,
       e.occurred_at
     FROM public.outbox_delivery d
     LEFT JOIN public.outbox_event e
       ON e.event_id = d.event_id
     WHERE d.workspace_id = $1::uuid
       AND d.sink = $2 AND (e.event_id IS NULL OR e.event_type = ANY($3::text[]))
     ORDER BY d.id ASC`,
    [workspaceId, PULL_SINK, integrationEvents],
  );
  return res.rows;
}

async function readSaasState(saas, workspaceId, lockRegistryForUpdate) {
  const tablesRes = await saas.query(
    `SELECT
       to_regclass('public.workspace') IS NOT NULL AS has_workspace,
       to_regclass('public.qualified_lead') IS NOT NULL AS has_qualified_lead,
       to_regclass('public.followup_delivery') IS NOT NULL AS has_followup_delivery`,
  );
  const tables = tablesRes.rows[0] || {
    has_workspace: false,
    has_qualified_lead: false,
    has_followup_delivery: false,
  };

  let workspaceRow = null;
  if (tables.has_workspace) {
    const wsRes = await saas.query(
      `SELECT id::text AS workspace_id, status::text AS status, status_note
       FROM public.workspace
       WHERE id = $1::uuid`,
      [workspaceId],
    );
    workspaceRow = wsRes.rows[0] || null;
  }

  const regSql = lockRegistryForUpdate
    ? `SELECT workspace_id::text AS workspace_id, enabled, cursor, last_pulled_at, updated_at
       FROM public.workspace_registry
       WHERE workspace_id = $1::uuid
       FOR UPDATE`
    : `SELECT workspace_id::text AS workspace_id, enabled, cursor, last_pulled_at, updated_at
       FROM public.workspace_registry
       WHERE workspace_id = $1::uuid`;
  const regRes = await saas.query(regSql, [workspaceId]);
  const registryRow = regRes.rows[0] || null;

  const inboxRes = await saas.query(
    `SELECT
       id::text AS inbox_id,
       event_id,
       type,
       aggregate_id,
       occurred_at,
       acked_at,
       created_at,
       projection_status::text AS projection_status
     FROM public.event_inbox
     WHERE workspace_id = $1::uuid
     ORDER BY occurred_at ASC, created_at ASC, id ASC`,
    [workspaceId],
  );

  return {
    tables,
    workspaceRow,
    registryRow,
    inboxRows: inboxRes.rows,
  };
}

async function readOrphanProjectionLinks(saas, workspaceId, orphanEventIds, tables) {
  const qualifiedLeadByEvent = new Map();
  const followupDeliveriesByEvent = new Map();

  if (orphanEventIds.length === 0) {
    return { qualifiedLeadByEvent, followupDeliveriesByEvent, qualifiedLeadCount: 0, followupDeliveryCount: 0 };
  }

  let qualifiedLeadCount = 0;
  if (tables.has_qualified_lead) {
    const qlRes = await saas.query(
      `SELECT id::text AS qualified_lead_id, lower(btrim(event_id)) AS event_id
       FROM public.qualified_lead
       WHERE workspace_id = $1::uuid
         AND lower(btrim(event_id)) = ANY($2::text[])
       ORDER BY created_at ASC, id ASC`,
      [workspaceId, orphanEventIds],
    );
    qualifiedLeadCount = qlRes.rows.length;
    for (const row of qlRes.rows) {
      if (!qualifiedLeadByEvent.has(row.event_id)) {
        qualifiedLeadByEvent.set(row.event_id, sanitizeIdentifier(row.qualified_lead_id));
      }
    }
  }

  let followupDeliveryCount = 0;
  if (tables.has_followup_delivery) {
    const fdRes = await saas.query(
      `SELECT id::text AS delivery_id, lower(btrim(qualification_event_id)) AS event_id
       FROM public.followup_delivery
       WHERE workspace_id = $1::uuid
         AND lower(btrim(qualification_event_id)) = ANY($2::text[])
       ORDER BY created_at ASC, id ASC`,
      [workspaceId, orphanEventIds],
    );
    followupDeliveryCount = fdRes.rows.length;
    for (const row of fdRes.rows) {
      let list = followupDeliveriesByEvent.get(row.event_id);
      if (!list) {
        list = [];
        followupDeliveriesByEvent.set(row.event_id, list);
      }
      const cleanId = sanitizeIdentifier(row.delivery_id);
      if (cleanId) list.push(cleanId);
    }
  }

  return {
    qualifiedLeadByEvent,
    followupDeliveriesByEvent,
    qualifiedLeadCount,
    followupDeliveryCount,
  };
}

/**
 * Reconciles `workspace_registry.cursor` and `event_inbox` against Engine `outbox_delivery`
 * for a single workspace inside caller-managed transactions.
 *
 * @param {{ engine: object, saas: object, workspaceId: string, apply?: boolean }} params
 * @returns {Promise<object>} Desensitized JSON reconciliation result.
 */
async function reconcileCursor(params) {
  if (!params || typeof params !== 'object') {
    throw new TypeError('reconcileCursor expects an options object { engine, saas, workspaceId, apply }');
  }
  const { engine, saas, workspaceId: rawWorkspaceId, apply: rawApply } = params;
  if (!isPgClient(engine)) {
    throw new TypeError('engine must be a connected node-postgres Client');
  }
  if (!isPgClient(saas)) {
    throw new TypeError('saas must be a connected node-postgres Client');
  }
  if (typeof rawWorkspaceId !== 'string' || !UUID_RE.test(rawWorkspaceId.trim())) {
    throw new TypeError('workspaceId must be a valid UUID string');
  }
  if (rawApply !== undefined && typeof rawApply !== 'boolean') {
    throw new TypeError('apply must be a boolean');
  }

  const workspaceId = rawWorkspaceId.trim().toLowerCase();
  const apply = rawApply === true;
  if (apply) {
    const flags = require('../../dist/shared/recovery-hold.js');
    if (!flags.recoveryConfigured() || !flags.isRecoveryHeld(workspaceId) ||
        !flags.mayReplayWorkspace(workspaceId)) throw Error('RECOVERY_REPLAY_NOT_AUTHORIZED');
  }

  const engineRows = await withWorkspaceContext(engine, workspaceId, 'engine', () =>
    readEngineDeliveries(engine, workspaceId),
  );

  return withWorkspaceContext(saas, workspaceId, 'saas', async () => {
    const { tables, workspaceRow, registryRow, inboxRows } = await readSaasState(
      saas,
      workspaceId,
      apply,
    );

    const blockReasons = [];
    let provable = true;

    const workspaceStatus = workspaceRow ? workspaceRow.status : null;
    const workspacePurged = Boolean(
      workspaceRow &&
        workspaceRow.status === 'ARCHIVED' &&
        workspaceRow.status_note === 'PURGED',
    );
    if (workspacePurged) {
      addReason(blockReasons, 'WORKSPACE_PURGED');
      provable = false;
    }

    const registryFound = Boolean(registryRow);
    if (!registryFound) {
      addReason(blockReasons, 'WORKSPACE_REGISTRY_MISSING');
      provable = false;
    }

    const originalCursor = registryFound ? (registryRow.cursor ?? null) : null;
    const parsedCursor = parseCursorBigInt(originalCursor);
    if (!parsedCursor.valid) {
      addReason(blockReasons, 'INVALID_CURSOR_FORMAT');
      provable = false;
    }
    const originalCursorBigInt = parsedCursor.valid ? parsedCursor.value : null;

    // Index SaaS event_inbox rows (never reading payload).
    const saasByEventId = new Map();
    const normalizedInboxRows = [];
    let duplicateInboxEventIdCount = 0;
    for (const row of inboxRows) {
      const normalizedEventId = String(row.event_id ?? '').trim().toLowerCase();
      const entry = {
        eventId: normalizedEventId,
        type: String(row.type ?? ''),
        aggregateId: normalizeAggregateId(row.aggregate_id),
        occurredAt: toIsoOrNull(row.occurred_at),
        ackedAt: toIsoOrNull(row.acked_at),
        projectionStatus: row.projection_status ?? null,
      };
      normalizedInboxRows.push(entry);
      if (!normalizedEventId || saasByEventId.has(normalizedEventId)) {
        duplicateInboxEventIdCount += 1;
      } else {
        saasByEventId.set(normalizedEventId, entry);
      }
    }
    if (duplicateInboxEventIdCount > 0) {
      addReason(blockReasons, 'DUPLICATE_INBOX_EVENT_ID');
      provable = false;
    }

    // Index Engine outbox_delivery (sink='saas') rows in ascending delivery id order.
    const engineDeliveries = [];
    const engineByEventId = new Map();
    const engineByDeliveryId = new Map();
    let engineIntegrityErrorCount = 0;

    for (const row of engineRows) {
      const parsedId = parseCursorBigInt(String(row.delivery_id ?? ''));
      const eventId = String(row.event_id ?? '').trim().toLowerCase();
      const sourceWorkspaceId = row.source_workspace_id
        ? String(row.source_workspace_id).trim().toLowerCase()
        : null;
      const missingOrMismatchedEvent =
        !parsedId.valid ||
        !eventId ||
        row.source_event_id === null ||
        sourceWorkspaceId !== workspaceId ||
        engineByEventId.has(eventId) ||
        engineByDeliveryId.has(parsedId.value);
      if (missingOrMismatchedEvent) {
        engineIntegrityErrorCount += 1;
        continue;
      }

      const item = {
        deliveryId: parsedId.value,
        deliveryIdStr: parsedId.value.toString(),
        eventId,
        deliveryStatus: String(row.delivery_status ?? ''),
        eventType: String(row.event_type ?? ''),
        aggregateId: normalizeAggregateId(row.aggregate_id),
        occurredAt: toIsoOrNull(row.occurred_at),
      };
      engineDeliveries.push(item);
      engineByEventId.set(eventId, item);
      engineByDeliveryId.set(item.deliveryId, item);
    }

    if (engineIntegrityErrorCount > 0) {
      addReason(blockReasons, 'ENGINE_DELIVERY_EVENT_MISMATCH');
      provable = false;
    }

    // Compare Engine deliveries against SaaS inbox.
    const matched = [];
    const matchedEventIds = new Set();
    const identityMismatchEventIds = new Set();
    const engineUnread = [];
    const identityMismatches = [];
    let matchedEnginePendingAckCount = 0;

    for (const d of engineDeliveries) {
      const inbox = saasByEventId.get(d.eventId);
      if (!inbox) {
        engineUnread.push(d);
        continue;
      }
      const typeMatches = inbox.type === d.eventType;
      const aggregateMatches =
        inbox.aggregateId === null ||
        d.aggregateId === null ||
        inbox.aggregateId === d.aggregateId;
      if (!typeMatches || !aggregateMatches) {
        identityMismatchEventIds.add(d.eventId);
        identityMismatches.push({
          deliveryId: d.deliveryIdStr,
          eventId: sanitizeIdentifier(d.eventId),
          engineEventType: d.eventType || null,
          saasEventType: inbox.type || null,
          engineAggregateId: sanitizeIdentifier(d.aggregateId),
          saasAggregateId: sanitizeIdentifier(inbox.aggregateId),
        });
        continue;
      }
      matched.push(d);
      matchedEventIds.add(d.eventId);
      if (d.deliveryStatus !== 'ACKED') {
        matchedEnginePendingAckCount += 1;
      }
    }

    if (identityMismatches.length > 0) {
      addReason(blockReasons, 'EVENT_IDENTITY_MISMATCH');
      provable = false;
    }

    const highestMatched = matched.length > 0 ? matched[matched.length - 1] : null;
    const outOfOrderGaps = highestMatched
      ? engineUnread.filter((d) => d.deliveryId < highestMatched.deliveryId)
      : [];
    if (outOfOrderGaps.length > 0) {
      addReason(blockReasons, 'OUT_OF_ORDER_UNREAD_GAP');
      provable = false;
    }

    // Identify SaaS orphan events (present in SaaS event_inbox, missing in Engine outbox_delivery).
    const orphanInboxRows = normalizedInboxRows.filter(
      (r) => !engineByEventId.has(r.eventId),
    );
    if (orphanInboxRows.length > 0) {
      addReason(blockReasons, 'ORPHAN_INBOX_EVENTS');
    }

    const orphanEventIds = orphanInboxRows.map((r) => r.eventId);
    const orphanLinks = await readOrphanProjectionLinks(
      saas,
      workspaceId,
      orphanEventIds,
      tables,
    );

    const commonPoint =
      highestMatched && outOfOrderGaps.length === 0 && identityMismatches.length === 0 && engineIntegrityErrorCount === 0
        ? {
            deliveryId: highestMatched.deliveryIdStr,
            eventId: sanitizeIdentifier(highestMatched.eventId),
            eventType: highestMatched.eventType,
            occurredAt: highestMatched.occurredAt,
          }
        : null;

    // Inspect originalCursor anchor against Engine deliveries and SaaS inbox.
    const deliveryAtOriginalCursor =
      originalCursorBigInt !== null
        ? engineByDeliveryId.get(originalCursorBigInt) || null
        : null;

    let cursorAnchorStatus;
    let sameIdDifferentEventCount = 0;
    if (!parsedCursor.valid) {
      cursorAnchorStatus = 'INVALID';
    } else if (originalCursorBigInt === null) {
      cursorAnchorStatus = 'UNSET';
    } else if (originalCursorBigInt === 0n && !deliveryAtOriginalCursor) {
      cursorAnchorStatus = 'ZERO_START';
    } else if (deliveryAtOriginalCursor) {
      if (matchedEventIds.has(deliveryAtOriginalCursor.eventId)) {
        cursorAnchorStatus = 'MATCHED';
      } else if (identityMismatchEventIds.has(deliveryAtOriginalCursor.eventId)) {
        cursorAnchorStatus = 'IDENTITY_MISMATCH';
      } else {
        cursorAnchorStatus = 'SAME_ID_DIFFERENT_EVENT';
        sameIdDifferentEventCount = 1;
        addReason(blockReasons, 'SAME_ID_DIFFERENT_EVENT');
      }
    } else {
      cursorAnchorStatus = 'MISSING_IN_ENGINE';
    }

    const hiddenUnreadBeforeApply =
      originalCursorBigInt === null
        ? []
        : engineUnread.filter((d) => d.deliveryId <= originalCursorBigInt);

    // Decide target cursor & whether a safe rewind can be applied.
    let newCursor = originalCursor;
    let cursorUpdateNeeded = false;
    let canRewind = false;
    let action = 'UNCHANGED';

    if (!provable) {
      action = 'FROZEN_UNPROVABLE';
      if (hiddenUnreadBeforeApply.length > 0) {
        addReason(blockReasons, 'HIDDEN_UNREAD_EVENTS');
      }
    } else if (normalizedInboxRows.length === 0) {
      if (originalCursorBigInt === null) {
        action = 'UNCHANGED';
      } else if (originalCursorBigInt === 0n && hiddenUnreadBeforeApply.length === 0) {
        action = 'UNCHANGED';
      } else {
        addReason(blockReasons, 'CURSOR_WITHOUT_INBOX_EVIDENCE');
        if (hiddenUnreadBeforeApply.length > 0) {
          addReason(blockReasons, 'HIDDEN_UNREAD_EVENTS');
        }
        action = 'FROZEN_UNPROVABLE';
      }
    } else if (!commonPoint) {
      // SaaS event_inbox is non-empty, but no common anchor exists in Engine.
      // Fail closed: NEVER reset cursor to 0/null or max.
      addReason(blockReasons, 'NO_COMMON_ANCHOR');
      if (hiddenUnreadBeforeApply.length > 0) {
        addReason(blockReasons, 'HIDDEN_UNREAD_EVENTS');
      }
      action = 'FROZEN_UNPROVABLE';
    } else {
      // Provable contiguous common point exists.
      const commonId = highestMatched.deliveryId;
      if (originalCursorBigInt === null) {
        action = 'UNCHANGED';
      } else if (originalCursorBigInt > commonId) {
        newCursor = commonPoint.deliveryId;
        cursorUpdateNeeded = newCursor !== originalCursor;
        canRewind = cursorUpdateNeeded;
        action = cursorUpdateNeeded ? 'PLANNED_REWIND' : 'UNCHANGED';
      } else if (originalCursorBigInt === 0n && hiddenUnreadBeforeApply.length === 0) {
        action = 'UNCHANGED';
      } else if (cursorAnchorStatus === 'MATCHED') {
        action = 'UNCHANGED';
      } else {
        // originalCursor <= commonId, yet it does not point to any matched delivery
        // of this workspace (e.g., points to another workspace's id or deleted row).
        addReason(blockReasons, 'CURSOR_ANCHOR_NOT_FOUND');
        action = 'FROZEN_UNPROVABLE';
      }
    }

    let applied = false;
    let persistedCursor = originalCursor;

    if (canRewind && apply && (!sameIdDifferentEventCount ||
        params.reviewedForkEventId === deliveryAtOriginalCursor.eventId)) {
      const updateRes = await saas.query(
        `UPDATE public.workspace_registry
         SET cursor = $2,
             updated_at = now()
         WHERE workspace_id = $1::uuid
           AND cursor IS DISTINCT FROM $2`,
        [workspaceId, newCursor],
      );
      if (updateRes.rowCount !== 1) {
        throw new Error(
          `CURSOR_UPDATE_CONFLICT: expected 1 updated workspace_registry row for ${workspaceId}, got ${updateRes.rowCount}`,
        );
      }
      applied = true;
      persistedCursor = newCursor;
      action = 'REWOUND_TO_COMMON_POINT';
    } else if (canRewind && !apply) {
      addReason(blockReasons, 'CURSOR_REWIND_REQUIRED_NOT_APPLIED');
      if (hiddenUnreadBeforeApply.length > 0) {
        addReason(blockReasons, 'HIDDEN_UNREAD_EVENTS');
      }
    }

    const persistedParsed = parseCursorBigInt(persistedCursor);
    const hiddenUnreadAfter =
      persistedParsed.valid && persistedParsed.value !== null
        ? engineUnread.filter((d) => d.deliveryId <= persistedParsed.value)
        : [];
    if (hiddenUnreadAfter.length > 0) {
      addReason(blockReasons, 'HIDDEN_UNREAD_EVENTS');
    }

    const blocked = blockReasons.length > 0;

    const reportedOrphans = orphanInboxRows.slice(0, MAX_REPORTED_ORPHANS).map((r) => ({
      eventId: sanitizeIdentifier(r.eventId),
      type: r.type,
      aggregateId: sanitizeIdentifier(r.aggregateId),
      occurredAt: r.occurredAt,
      projectionStatus: r.projectionStatus,
      ackedAt: r.ackedAt,
      qualifiedLeadId: orphanLinks.qualifiedLeadByEvent.get(r.eventId) ?? null,
      followupDeliveryIds: orphanLinks.followupDeliveriesByEvent.get(r.eventId) ?? [],
    }));

    const safeOriginalCursor = parsedCursor.valid ? originalCursor : '[INVALID_CURSOR]';
    const safeNewCursor = parseCursorBigInt(newCursor).valid ? newCursor : '[INVALID_CURSOR]';
    const safePersistedCursor = persistedParsed.valid ? persistedCursor : '[INVALID_CURSOR]';

    return {
      schemaVersion: 1,
      workspaceId,
      apply,
      applied,
      blocked,
      blockReasons,
      action,
      registry: {
        found: registryFound,
        enabled: registryFound ? Boolean(registryRow.enabled) : null,
        workspaceStatus,
      },
      originalCursor: safeOriginalCursor,
      newCursor: safeNewCursor,
      persistedCursor: safePersistedCursor,
      cursorChanged: persistedCursor !== originalCursor,
      cursorUpdateNeeded,
      commonPoint,
      cursorAnchor: {
        status: cursorAnchorStatus,
        engineEventIdAtCursor: deliveryAtOriginalCursor
          ? sanitizeIdentifier(deliveryAtOriginalCursor.eventId)
          : null,
        engineEventTypeAtCursor: deliveryAtOriginalCursor
          ? deliveryAtOriginalCursor.eventType
          : null,
      },
      diffs: {
        engineDeliveryCount: engineDeliveries.length,
        saasInboxCount: normalizedInboxRows.length,
        matchedCount: matched.length,
        orphanInboxCount: orphanInboxRows.length,
        orphanQualifiedLeadCount: orphanLinks.qualifiedLeadCount,
        orphanFollowupDeliveryCount: orphanLinks.followupDeliveryCount,
        engineUnreadCount: engineUnread.length,
        hiddenUnreadCount: hiddenUnreadAfter.length,
        hiddenUnreadBeforeApplyCount: hiddenUnreadBeforeApply.length,
        sameIdDifferentEventCount,
        outOfOrderGapCount: outOfOrderGaps.length,
        identityMismatchCount: identityMismatches.length,
        engineIntegrityErrorCount,
        matchedEnginePendingAckCount,
      },
      orphans: reportedOrphans,
      orphansTruncated: orphanInboxRows.length > MAX_REPORTED_ORPHANS,
      identityMismatches: identityMismatches.slice(0, MAX_REPORTED_MISMATCHES),
    };
  });
}

module.exports = {
  reconcileCursor,
};
