'use strict';

// Recovery release queue inspection (P0-1).
// The caller enforces RLS role verification and runs both connections inside
// REPEATABLE READ READ ONLY transactions before invoking inspectQueues.
// Fail-closed: any active/retryable/unconfirmed/unknown state blocks release;
// normal historical terminal records do not block.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXPECTED_COUNT_KEYS = Object.freeze([
  'pending',
  'jobs',
  'unknown',
  'drafts',
  'batches',
  'quotes',
  'outbox',
  'bounces',
  'cleanupOutbox',
  'publishing',
  'commands',
  'deliveries',
  'webhooks',
  'cleanupRequests',
]);

async function inspectQueues({ saas, channels, workspaceId }) {
  if (!saas || typeof saas.query !== 'function' || !channels || typeof channels.query !== 'function') {
    throw new Error('INVALID_DATABASE_CLIENTS');
  }
  if (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId)) {
    throw new Error('INVALID_WORKSPACE_ID');
  }
  const id = workspaceId.toLowerCase();

  const scope = await saas.query(
    `SELECT id,
            (lower(nullif(current_setting('app.current_workspace_id', true), '')) = $1::text) AS has_workspace_guc,
            (
              has_table_privilege(current_user, 'public.outreach_global_suppression_pending', 'SELECT')
              AND (
                exists(SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls))
                OR (SELECT relowner = current_user::regrole
                      FROM pg_class
                     WHERE oid = 'public.outreach_global_suppression_pending'::regclass)
              )
            ) AS can_read_suppression
       FROM public.workspace
      WHERE id = $1::uuid
        AND (
          lower(nullif(current_setting('app.current_workspace_id', true), '')) = $1::text
          OR exists(SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls))
        )`,
    [id],
  );
  if (scope.rowCount !== 1) throw new Error('UNVERIFIED_WORKSPACE');

  // public.outreach_global_suppression_pending uses crypto_workspace_id and revokes
  // direct SELECT from gain_saas_app (owner-only FORCE RLS). Use direct crypto_workspace_id
  // lookup when the role can read the table directly, and fall back to SECURITY DEFINER
  // public.app_global_unsubscribe_status() only when app.current_workspace_id is verified
  // to match $1 (otherwise that helper returns a platform-wide count).
  let suppressionRes;
  if (scope.rows[0].can_read_suppression === true) {
    suppressionRes = await saas.query(
      `SELECT count(*)::int AS pending
         FROM public.outreach_global_suppression_pending
        WHERE crypto_workspace_id = $1::uuid
          AND (
            terminal_failed_at IS NULL
            OR lease_token IS NOT NULL
            OR lease_until IS NOT NULL
            OR coalesce(reason, '') NOT IN ('unsubscribe_link', 'unsubscribe', 'complaint')
          )`,
      [id],
    );
  } else {
    if (scope.rows[0].has_workspace_guc !== true) throw new Error('UNVERIFIED_WORKSPACE');
    suppressionRes = await saas.query(
      `SELECT pending_count::int AS pending
         FROM public.app_global_unsubscribe_status()`,
    );
  }
  if (suppressionRes.rowCount !== 1) throw new Error('UNVERIFIED_SUPPRESSION_QUEUE');

  const saasRes = await saas.query(
    `SELECT
       (SELECT count(*)::int
          FROM public.outreach_send_job
         WHERE workspace_id = $1::uuid
           AND coalesce(state::text, '') NOT IN ('DONE', 'FAILED', 'CANCELLED')) AS jobs,
       (SELECT count(*)::int
          FROM public.outreach_send
         WHERE workspace_id = $1::uuid
           AND (
             (coalesce(status::text, '') = 'SENT' AND (delivery_state IS NULL OR delivery_state::text = 'ACCEPTED'))
             OR (coalesce(status::text, '') = 'SKIPPED' AND delivery_state IS NULL)
             OR (coalesce(status::text, '') = 'FAILED' AND coalesce(delivery_state::text, '') = 'NOT_SENT')
           ) IS NOT TRUE) AS unknown,
       (SELECT count(*)::int
          FROM public.outreach_draft
         WHERE workspace_id = $1::uuid
           AND coalesce(status::text, '') NOT IN ('DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'SKIPPED', 'SENT', 'FAILED')) AS drafts,
       (SELECT count(*)::int
          FROM public.outreach_batch
         WHERE workspace_id = $1::uuid
           AND (
             legacy_handoff_unconfirmed IS NOT FALSE
             OR coalesce(status::text, '') NOT IN (
               'DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'DECLINED', 'EXPIRED', 'QUEUED', 'SENT', 'COMPLETED', 'CANCELLED'
             )
           )) AS batches,
       (SELECT count(*)::int
          FROM public.purchase_quote_dispatch
         WHERE workspace_id = $1::uuid
           AND coalesce(state, '') NOT IN ('device_submitted', 'external_recorded', 'failed', 'action_required')) AS quotes,
       (SELECT count(*)::int
          FROM public.followup_outbox
         WHERE workspace_id = $1::uuid
           AND coalesce(state, '') NOT IN ('acked', 'dead', 'erased', 'waiting_context')) AS outbox,
       (SELECT count(*)::int
          FROM public.outreach_bounce_writeback
         WHERE workspace_id = $1::uuid
           AND coalesce(status, '') NOT IN ('DONE', 'FAILED')) AS bounces,
       (SELECT count(*)::int
          FROM public.channel_cleanup_outbox
         WHERE workspace_id = $1::uuid
           AND (dispatched_at IS NULL OR coalesce(kind, '') NOT IN ('workspace', 'subject'))) AS "cleanupOutbox"`,
    [id],
  );

  const channelRes = await channels.query(
    `SELECT
       (
         (SELECT count(*)::int
            FROM channels.publish_tasks
           WHERE workspace_id = $1
             AND (
               coalesce(status, '') NOT IN ('succeeded', 'failed', 'action_required', 'cancelled')
               OR (delete_state IS NOT NULL AND delete_state NOT IN ('deleted', 'deleted_missing', 'manual_deleted', 'delete_failed'))
             ))
         +
         (SELECT count(*)::int
            FROM channels.publish_attempts
           WHERE workspace_id = $1
             AND coalesce(status, '') NOT IN ('succeeded', 'failed', 'action_required', 'cancelled'))
       ) AS publishing,
       (SELECT count(*)::int
          FROM channels.chat_commands AS c
         WHERE c.workspace_id = $1
           AND (
             coalesce(c.status, '') NOT IN ('accepted', 'failed')
             OR (c.status = 'failed' AND c.submission_started_at IS NOT NULL)
             OR (
               c.status = 'accepted'
               AND c.upstream_message_id IS NOT NULL
               AND c.updated_at >= now() - interval '24 hours'
               AND EXISTS (
                 SELECT 1
                   FROM channels.workspace_bindings AS b
                   JOIN channels.chat_conversations AS conv
                     ON conv.workspace_id = b.workspace_id AND conv.id = c.conversation_id
                   JOIN channels.channel_accounts AS acc
                     ON acc.workspace_id = conv.workspace_id AND acc.id = conv.channel_account_id
                   JOIN channels.chat_messages AS m
                     ON m.workspace_id = c.workspace_id
                    AND m.conversation_id = c.conversation_id
                    AND m.chatwoot_message_id = c.upstream_message_id
                    AND m.direction = 'outgoing'
                    AND m.origin <> 'other_device'
                  WHERE b.workspace_id = c.workspace_id
                    AND b.status = 'active'
                    AND b.personal_whatsapp_enabled
                    AND b.chat_provisioning_state = 'active'
                    AND acc.provider = 'whatsapp'
                    AND acc.status = 'connected'
                    AND acc.unbound_at IS NULL
                    AND (c.connection_generation IS NULL OR c.connection_generation = acc.connection_generation)
                    AND NOT EXISTS (
                      SELECT 1
                        FROM channels.chat_platform_deliveries AS d
                       WHERE d.workspace_id = c.workspace_id
                         AND (d.message_id = m.id OR d.source_event_id = ('chatwoot:message:' || m.chatwoot_message_id::text))
                    )
               )
             )
           )) AS commands,
       (
         (SELECT count(*)::int
            FROM channels.chat_platform_deliveries
           WHERE workspace_id = $1
             AND coalesce(status, '') NOT IN ('submitted', 'failed', 'action_required'))
         +
         (SELECT count(*)::int
            FROM channels.chat_platform_delivery_items AS i
            JOIN channels.chat_platform_deliveries AS d
              ON d.workspace_id = i.workspace_id AND d.id = i.delivery_id
           WHERE i.workspace_id = $1
             AND d.status IN ('submitted', 'failed', 'action_required')
             AND (
               (d.status = 'submitted' AND coalesce(i.status, '') <> 'submitted')
               OR (d.status IN ('failed', 'action_required')
                   AND coalesce(i.status, '') NOT IN ('failed', 'result_unknown', 'not_attempted'))
             ))
       ) AS deliveries,
       (SELECT count(*)::int
          FROM channels.webhook_receipts
         WHERE workspace_id = $1
           AND coalesce(status, '') NOT IN ('projected', 'ignored')) AS webhooks,
       (SELECT count(*)::int
          FROM channels.cleanup_requests
         WHERE workspace_id = $1
           AND (
             coalesce(kind, '') NOT IN ('workspace', 'subject', 'publish_asset')
             OR coalesce(status, '') NOT IN ('pending', 'running', 'failed', 'completed')
             OR (kind <> 'publish_asset' AND status <> 'completed')
           )) AS "cleanupRequests"`,
    [id],
  );

  if (saasRes.rowCount !== 1 || channelRes.rowCount !== 1) {
    throw new Error('UNVERIFIED_QUEUE_COUNTS');
  }

  const raw = {
    pending: suppressionRes.rows[0].pending,
    ...saasRes.rows[0],
    ...channelRes.rows[0],
  };
  const counts = {};
  for (const key of EXPECTED_COUNT_KEYS) {
    counts[key] = raw[key];
  }
  const values = Object.values(counts);
  const blocked =
    Object.keys(raw).length !== EXPECTED_COUNT_KEYS.length ||
    values.length !== EXPECTED_COUNT_KEYS.length ||
    values.some((c) => typeof c !== 'number' || !Number.isSafeInteger(c) || c !== 0);

  return { blocked, counts };
}

module.exports = { inspectQueues };
