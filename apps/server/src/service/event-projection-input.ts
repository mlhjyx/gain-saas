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
  if (type === 'LeadQualified' &&
      (!validQualifiedDelivery(payload) || !(text(payload.lead_id) || text(payload.leadId) || aggregateId))) {
    return 'INVALID_QUALIFIED_LEAD';
  }
  return null;
}
