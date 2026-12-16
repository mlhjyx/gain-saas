import type { PoolClient } from 'pg';
import {
  ChannelDatabaseError, createChannelPool, inspectChannelDatabase, requireChannelRuntimeRole, runChannelTransaction,
} from './channel-database.js';
import { channelMigrations, readAppliedChannelMigrations } from './channel-schema.js';

const runtimeDataTables = [
  'workspace_bindings', 'platform_flags', 'platform_authorizations', 'platform_authorization_upstream_mappings',
  'platform_account_connection_attempts', 'platform_authorization_destination_candidates', 'channel_accounts',
  'platform_account_upstream_mappings', 'platform_account_destination_mappings', 'publish_assets', 'publish_batches',
  'publish_tasks', 'publish_attempts', 'account_runtime_leases', 'idempotency_records',
  'webhook_receipts', 'worker_heartbeats',
  'chat_conversations', 'chat_messages', 'chat_attachments', 'chat_participants', 'chat_commands',
  'chat_command_attachments', 'chat_platform_deliveries', 'chat_platform_delivery_items',
  'chat_conversation_read_states', 'chat_conversation_peer_aliases', 'chat_manual_notes',
  'channel_account_rebind_links', 'conversation_links', 'personal_conversations',
  'channel_device_sessions', 'chat_staging_orphans', 'chat_context_links', 'chat_context_revisions', 'chat_buyer_leads',
  'post_sync_state', 'post_metrics_current', 'post_metrics_history', 'post_comments', 'upstream_quota_usage',
  'publish_drafts', 'publish_draft_assets',
];

async function configureRuntimeGrants(client: PoolClient, runtimeRole: string): Promise<void> {
  const { rows: [{ identifier }] } = await client.query<{ identifier: string }>(
    'SELECT quote_ident($1) AS identifier', [runtimeRole],
  );
  const writable = runtimeDataTables.map((table) => 'channels.' + table).join(', ');
  const readOnly = 'channels.schema_migrations, channels.channel_provider_catalog, channels.publish_execution_contracts';

  await client.query('REVOKE ALL PRIVILEGES ON SCHEMA channels FROM PUBLIC');
  await client.query('GRANT USAGE ON SCHEMA channels TO ' + identifier);
  await client.query('REVOKE ALL PRIVILEGES ON TABLE ' + readOnly + ' FROM ' + identifier);
  await client.query('GRANT SELECT ON TABLE ' + readOnly + ' TO ' + identifier);
  await client.query('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ' + writable + ' TO ' + identifier);
  await client.query('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE channels.publish_task_assets FROM ' + identifier);
  await client.query('GRANT SELECT, INSERT ON TABLE channels.publish_task_assets TO ' + identifier);
  await client.query('GRANT EXECUTE ON FUNCTION channels.purge_workspace_task_assets(text, uuid) TO ' + identifier);
  await client.query('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE channels.audit_log FROM ' + identifier);
  await client.query('GRANT SELECT, INSERT ON TABLE channels.audit_log TO ' + identifier);
  await client.query('REVOKE ALL PRIVILEGES ON TABLE channels.cleanup_requests FROM ' + identifier);
  await client.query('GRANT SELECT, INSERT ON TABLE channels.cleanup_requests TO ' + identifier);
  await client.query(`
    GRANT UPDATE (status, frozen_at, resources_scheduled_at, counts, error_code, next_attempt_at, completed_at, updated_at)
      ON TABLE channels.cleanup_requests TO ${identifier}
  `);
  await client.query('GRANT EXECUTE ON FUNCTION channels.purge_workspace_audit(text, uuid) TO ' + identifier);
}

export async function migrateChannelDatabase(migrationUrl: string, runtimeUrl: string): Promise<number[]> {
  const migrator = createChannelPool(migrationUrl, 'gainos-channel-migrate', 1);
  const runtime = createChannelPool(runtimeUrl, 'gainos-channel-runtime-check', 1);
  try {
    const runtimeIdentity = await requireChannelRuntimeRole(runtime);
    return await runChannelTransaction(migrator, async (client) => {
      await client.query("SET LOCAL lock_timeout = '5s'");
      const ownerIdentity = await inspectChannelDatabase(client);
      if (ownerIdentity.database_identity !== runtimeIdentity.database_identity
        || ownerIdentity.role_name === runtimeIdentity.role_name) {
        throw new ChannelDatabaseError('CHANNEL_DATABASE_CONNECTIONS_MISMATCH');
      }

      await client.query("SELECT pg_advisory_xact_lock(hashtext('gainos:channels:migrations'))");
      await client.query('CREATE SCHEMA IF NOT EXISTS channels');
      await client.query(`
        CREATE TABLE IF NOT EXISTS channels.schema_migrations (
          version integer PRIMARY KEY CHECK (version > 0),
          checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      const applied = await readAppliedChannelMigrations(client);
      const completed: number[] = [];

      for (const { version, sql, checksum } of channelMigrations) {
        const recorded = applied.get(version);
        if (recorded === checksum) continue;
        if (recorded !== undefined || [...applied.keys()].some((appliedVersion) => appliedVersion > version)) {
          throw new ChannelDatabaseError('CHANNEL_DATABASE_MIGRATION_CHECKSUM_MISMATCH');
        }
        await client.query(sql);
        await client.query('INSERT INTO channels.schema_migrations (version, checksum) VALUES ($1, $2)', [version, checksum]);
        completed.push(version);
      }
      await configureRuntimeGrants(client, runtimeIdentity.role_name);
      return completed;
    });
  } finally {
    await Promise.all([runtime.end(), migrator.end()]);
  }
}
