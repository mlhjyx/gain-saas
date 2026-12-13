import { validDiscoverySource } from '../followup/discovery-source-ref.js';
import { validQualifiedDelivery } from '@gain-saas/shared';
import { isContactRefresh } from './qualified-contact-refresh.js';

export const PROJECTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const TERMINAL_STATUSES = new Set(['DONE', 'PARTIAL', 'FAILED', 'CANCELLED']);

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function discoveryRunId(payload: Record<string, unknown>, aggregateId: string | null): string {
  return text(payload.run_id) || text(payload.runId) || aggregateId || '';
}

/**
 * Type and version checks shared by intake and replay prechecks. Intake checks the event
 * type and occurrence time first. The order below matches the original intake parser.
 */
export function projectionInputError(
  type: string,
  schemaVersion: number | null,
  payload: unknown,
  aggregateId: string | null,
): string | null {
  if (schemaVersion !== 1 && !(type === 'LeadQualified' && schemaVersion === 2)) return 'UNSUPPORTED_SCHEMA_VERSION';
  if (!isJsonObject(payload)) return 'INVALID_PAYLOAD';
  if (type === 'DiscoveryRunCompleted' &&
      (!TERMINAL_STATUSES.has(text(payload.status)) || !PROJECTION_UUID.test(discoveryRunId(payload, aggregateId)))) {
    return 'INVALID_DISCOVERY_COMPLETION';
  }
  if (type === 'LeadQualifiedContactsRefreshed' && !isContactRefresh(payload, aggregateId)) {
    return 'INVALID_QUALIFIED_CONTACT_REFRESH';
  }
  if (type === 'LeadQualified' && payload.discovery_source_ref !== undefined &&
      (schemaVersion !== 2 || payload.snapshot_version !== 2 ||
       !validDiscoverySource(payload.discovery_source_ref, payload.candidate_batch_ref))) {
    return 'INVALID_QUALIFIED_SOURCE';
  }
  if (type === 'LeadQualified' &&
      (!validQualifiedDelivery(payload) || !(text(payload.lead_id) || text(payload.leadId) || aggregateId))) {
    return 'INVALID_QUALIFIED_LEAD';
  }
  return null;
}

/** Reasons a format 1 redaction placeholder may carry. Must match event_inbox_payload_format_check. */
export const PLACEHOLDER_REASONS = new Set([
  'GDPR_ART17', 'INVALID_EVENT_TYPE', 'INVALID_OCCURRED_AT', 'UNSUPPORTED_SCHEMA_VERSION',
  'INVALID_PAYLOAD', 'INVALID_DISCOVERY_COMPLETION', 'INVALID_QUALIFIED_CONTACT_REFRESH', 'INVALID_QUALIFIED_LEAD',
]);
const PLACEHOLDER_KEYS = new Set(['redacted', 'reason', 'deletionRequestId']);

/**
 * Mirrors event_inbox_payload_format_check. Intake writes format 1 only when the row passes it,
 * so an unexpected engine payload falls back to the legacy NULL format instead of failing the
 * insert and blocking the workspace queue.
 */
export function satisfiesPayloadFormatOne(row: {
  type: string; projectionStatus: string | null; payload: unknown; aggregateId: string | null;
}): boolean {
  const payload = row.payload;
  if (!isJsonObject(payload)) return false;
  if (payload.redacted === true) {
    return Object.keys(payload).every((key) => PLACEHOLDER_KEYS.has(key))
      && typeof payload.reason === 'string' && PLACEHOLDER_REASONS.has(payload.reason)
      && (!Object.hasOwn(payload, 'deletionRequestId') || typeof payload.deletionRequestId === 'string');
  }
  if (row.projectionStatus === 'PENDING' && row.type === 'DiscoveryRunCompleted') {
    return TERMINAL_STATUSES.has(text(payload.status)) && PROJECTION_UUID.test(discoveryRunId(payload, row.aggregateId));
  }
  return true;
}
