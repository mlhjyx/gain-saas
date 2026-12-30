export const AUDIT_ACTION_KEY_MAP: Readonly<Record<string, string>> = Object.freeze({
  'publish_batch.created': 'common.auditPublishBatchCreated',
  'publish_draft.created': 'common.auditPublishDraftCreated',
  'publish_draft.updated': 'common.auditPublishDraftUpdated',
  'publish_draft.deleted': 'common.auditPublishDraftDeleted',
  'publish_task.deleted': 'common.auditPublishTaskDeleted',
  'publish_task.reconciled': 'common.auditPublishTaskReconciled',
  'publish_task.unmarked_deleted': 'common.auditPublishTaskUnmarkedDeleted',
  'publish_task.withdrawn': 'common.auditPublishTaskWithdrawn',
});
export const KNOWN_PUBLISH_AUDIT_ACTIONS = Object.freeze(Object.keys(AUDIT_ACTION_KEY_MAP));

export function formatAuditActorLabel(actorId: unknown, system = 'System'): string {
  if (typeof actorId !== 'string' || !actorId.trim() || actorId.toLowerCase() === 'system') return system;
  if (actorId.includes('@')) return '•••@•••';
  if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(actorId)) return '•••• ' + actorId.slice(-4);
  return '••••';
}
