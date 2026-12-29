import type { PoolClient } from 'pg';
import {
  ChannelDatabaseError, createChannelPool, inspectChannelDatabase, requireChannelRuntimeRole, runChannelTransaction,
} from './channel-database.js';
import { channelMigrations, readAppliedChannelMigrations } from './channel-schema.js';

// Explicit allowlist by introduction version. Never infer grants for arbitrary new tables.
const writableTables: Partial<Record<typeof channelMigrations[number]['version'], readonly string[]>> = {
  1: [
    'workspace_bindings', 'platform_flags', 'platform_authorizations', 'platform_authorization_upstream_mappings',
    'platform_account_connection_attempts', 'platform_authorization_destination_candidates', 'channel_accounts',
    'platform_account_upstream_mappings', 'platform_account_destination_mappings', 'publish_assets', 'publish_batches',
    'publish_tasks', 'publish_attempts', 'account_runtime_leases', 'idempotency_records', 'webhook_receipts',
  ],
  2: ['worker_heartbeats'],
  12: [
    'chat_conversations', 'chat_messages', 'chat_attachments', 'chat_participants', 'chat_commands',
    'chat_command_attachments', 'chat_platform_deliveries', 'conversation_links', 'personal_conversations',
  ],
  13: ['channel_device_sessions'],
  15: ['chat_staging_orphans'],
  17: ['chat_context_links'],
  20: ['chat_context_revisions'],
  21: ['chat_buyer_leads'],
  25: ['post_sync_state', 'post_metrics_current', 'post_metrics_history', 'post_comments', 'upstream_quota_usage'],
  29: [
    'chat_conversation_read_states', 'chat_platform_delivery_items', 'chat_conversation_peer_aliases',
    'chat_manual_notes', 'channel_account_rebind_links',
  ],
  30: ['publish_drafts', 'publish_draft_assets'],
  33: ['chat_message_translations', 'chat_translation_requests'],
  36: ['upload_post_profiles'],
  40: ['lead_whatsapp_origins', 'whatsapp_peer_stops'],
};

async function configureRuntimeGrants(
  client: PoolClient,
  runtimeRole: string,
  version?: typeof channelMigrations[number]['version'],
): Promise<void> {
  const tables = version === undefined ? Object.values(writableTables).flat() : writableTables[version] ?? [];
  if (!tables.length && version !== 8 && version !== 24) return;
  const { rows: [{ identifier }] } = await client.query<{ identifier: string }>(
    'SELECT quote_ident($1) AS identifier', [runtimeRole],
  );
  const writable = tables.map((table) => 'channels.' + table).join(', ');
  if (writable) {
    await client.query('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ' + writable + ' TO ' + identifier);
  }
  if (version === undefined || version === 1) {
    const readOnly = 'channels.schema_migrations, channels.channel_provider_catalog, channels.publish_execution_contracts';

    await client.query('REVOKE ALL PRIVILEGES ON SCHEMA channels FROM PUBLIC');
    await client.query('GRANT USAGE ON SCHEMA channels TO ' + identifier);
    await client.query('REVOKE ALL PRIVILEGES ON TABLE ' + readOnly + ' FROM ' + identifier);
    await client.query('GRANT SELECT ON TABLE ' + readOnly + ' TO ' + identifier);
    await client.query('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE channels.publish_task_assets FROM ' + identifier);
    await client.query('GRANT SELECT, INSERT ON TABLE channels.publish_task_assets TO ' + identifier);
    await client.query('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE channels.audit_log FROM ' + identifier);
    await client.query('GRANT SELECT, INSERT ON TABLE channels.audit_log TO ' + identifier);
  }
  if (version === undefined || version === 8) {
    await client.query('REVOKE ALL PRIVILEGES ON TABLE channels.cleanup_requests FROM ' + identifier);
    await client.query('GRANT SELECT, INSERT ON TABLE channels.cleanup_requests TO ' + identifier);
    await client.query(`
      GRANT UPDATE (status, frozen_at, resources_scheduled_at, counts, error_code, next_attempt_at, completed_at, updated_at)
        ON TABLE channels.cleanup_requests TO ${identifier}
    `);
    await client.query('GRANT EXECUTE ON FUNCTION channels.purge_workspace_audit(text, uuid) TO ' + identifier);
  }
  if (version === undefined || version === 24) {
    await client.query('GRANT EXECUTE ON FUNCTION channels.purge_workspace_task_assets(text, uuid) TO ' + identifier);
  }
}

export async function migrateChannelDatabase(migrationUrl: string, runtimeUrl: string): Promise<number[]> {
  const migrator = createChannelPool(migrationUrl, 'gainos-channel-migrate', 1);
  const runtime = createChannelPool(runtimeUrl, 'gainos-channel-runtime-check', 1);
  try {
    const runtimeIdentity = await requireChannelRuntimeRole(runtime);
    const completed: number[] = [];
    // Reacquire the transaction lock and re-read receipts after every commit.
    // A competing migrator may have advanced the schema between versions.
    for (;;) {
      const finished = await runChannelTransaction(migrator, async (client) => {
        await client.query("SET LOCAL lock_timeout = '5s'");
        const ownerIdentity = await inspectChannelDatabase(client);
        if (ownerIdentity.database_identity !== runtimeIdentity.database_identity
          || ownerIdentity.role_name === runtimeIdentity.role_name) {
          throw new ChannelDatabaseError('CHANNEL_DATABASE_CONNECTIONS_MISMATCH');
        }

        await client.query("SELECT pg_advisory_xact_lock(hashtext('gainos:channels:migrations'))");
        if (completed.length === 0) {
          await client.query('CREATE SCHEMA IF NOT EXISTS channels');
          await client.query(`
            CREATE TABLE IF NOT EXISTS channels.schema_migrations (
              version integer PRIMARY KEY CHECK (version > 0),
              checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
              applied_at timestamptz NOT NULL DEFAULT now()
            )
          `);
        }
        const applied = await readAppliedChannelMigrations(client);
        const lastApplied = Math.max(0, ...applied.keys());
        const pending = channelMigrations.find(({ version }) => !applied.has(version));
        for (const { version, checksum } of channelMigrations) {
          if (version <= lastApplied && applied.get(version) !== checksum) {
            throw new ChannelDatabaseError('CHANNEL_DATABASE_MIGRATION_CHECKSUM_MISMATCH');
          }
        }
        if (pending) {
          await client.query(pending.sql);
          await client.query('INSERT INTO channels.schema_migrations (version, checksum) VALUES ($1, $2)',
            [pending.version, pending.checksum]);
        }
        const done = !pending || pending === channelMigrations.at(-1);
        // Commit the receipt and its privileges together. Reconcile the full allowlist on completion.
        await configureRuntimeGrants(client, runtimeIdentity.role_name, done ? undefined : pending.version);
        return { done, version: pending?.version };
      });
      if (finished.version !== undefined) completed.push(finished.version);
      if (finished.done) return completed;
    }
  } finally {
    await Promise.all([runtime.end(), migrator.end()]);
  }
}
