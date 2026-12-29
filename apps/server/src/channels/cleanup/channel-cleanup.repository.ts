import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import type { ChannelCleanupIntent } from './channel-cleanup-intent.js';
import { ChatProvisioningService } from '../chat/chat-provisioning.service.js';
import { ChannelChatStagingStorage } from '../chat/channel-chat-staging.storage.js';
import {
  CHANNEL_WHATSAPP_BRIDGE_CLIENT, PersonalWhatsappBridgeClient,
} from '../whatsapp/personal-whatsapp-bridge.client.js';

interface Work {
  workspace_id: string;
  request_id: string;
  kind: ChannelCleanupIntent['kind'];
  approved_scope: Record<string, unknown>;
  frozen_at: Date | null;
  resources_scheduled_at: Date | null;
  counts: Record<string, unknown> | null;
}

// CH-R07：整空间清理按实际外键顺序从聊天子表清到账号。
const dependentWorkspaceTables = [
  'lead_whatsapp_origins', 'whatsapp_peer_stops', 'chat_context_revisions', 'chat_context_links', 'chat_buyer_leads', 'conversation_links',
  'chat_conversation_read_states', 'chat_manual_notes', 'chat_conversation_peer_aliases',
  'chat_command_attachments', 'chat_platform_delivery_items', 'chat_platform_deliveries', 'chat_commands',
  'chat_attachments', 'chat_messages', 'personal_conversations', 'channel_device_sessions',
  'chat_conversations', 'chat_participants', 'chat_staging_orphans', 'webhook_receipts',
  'idempotency_records', 'post_comments', 'post_metrics_history', 'post_metrics_current', 'post_sync_state',
  'publish_draft_assets', 'publish_drafts',
  'publish_attempts', 'publish_tasks',
  'publish_batches', 'publish_assets', 'account_runtime_leases', 'platform_account_destination_mappings',
  'platform_account_upstream_mappings', 'platform_authorization_destination_candidates',
  'platform_account_connection_attempts', 'channel_account_rebind_links', 'channel_accounts',
  'platform_authorization_upstream_mappings',
  'upload_post_profiles',
  'platform_authorizations', 'platform_flags',
] as const;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

@Injectable()
export class ChannelCleanupRepository {
  private readonly logger = new Logger(ChannelCleanupRepository.name);

  constructor(
    private readonly database: ChannelDatabase,
    @Optional() private readonly provisioning: ChatProvisioningService,
    @Optional() private readonly staging: ChannelChatStagingStorage,
    @Optional() @Inject(CHANNEL_WHATSAPP_BRIDGE_CLIENT) private readonly bridge: PersonalWhatsappBridgeClient | null,
  ) {}

  async accept(intent: ChannelCleanupIntent): Promise<void> {
    await this.database.query(`
      INSERT INTO channels.cleanup_requests
        (workspace_id, request_id, kind, approved_scope, requested_by, requested_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, $6)
      ON CONFLICT (workspace_id, request_id, kind) DO NOTHING
    `, [intent.workspaceId, intent.requestId, intent.kind, JSON.stringify(intent.approvedScope), intent.requestedBy, intent.requestedAt]);
  }

  async tick(): Promise<void> {
    await this.database.transaction(async (client) => {
      const { rows: [work] } = await client.query<Work>(`
        SELECT workspace_id, request_id, kind, approved_scope, frozen_at, resources_scheduled_at,
               counts
          FROM channels.cleanup_requests
         WHERE kind <> 'publish_asset' AND status <> 'completed' AND next_attempt_at <= clock_timestamp()
         ORDER BY next_attempt_at, workspace_id, request_id, kind
         LIMIT 1 FOR UPDATE SKIP LOCKED
      `);
      if (!work) return;
      await client.query('SAVEPOINT channel_cleanup_step');
      try {
        if (work.kind === 'workspace') {
          await this.workspace(client, work);
        } else {
          await this.subject(client, work);
        }
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT channel_cleanup_step');
        await this.defer(client, work, 'CHANNEL_CLEANUP_DATABASE_FAILED');
        this.logger.warn('渠道清理步骤失败 ' + channelDatabaseErrorCode(error));
      }
    });
  }

  private async subject(client: PoolClient, work: Work): Promise<void> {
    const scope = work.approved_scope ?? {};
    const leadRefs = uuidArray(scope.leadRefs);
    const customerRefs = uuidArray(scope.customerRefs);
    const objectKeys = stringArray(scope.stagingObjectKeys);
    const counts: Record<string, number> = {};

    if (leadRefs.length || customerRefs.length) {
      const { rows: affected } = await client.query<{ conversation_id: string }>(`
        SELECT DISTINCT conversation_id::text FROM channels.chat_context_links
         WHERE workspace_id = $1 AND (
           (kind = 'lead' AND reference_id = ANY($2::text[]))
           OR (kind = 'customer' AND reference_id = ANY($3::text[]))
         )
      `, [work.workspace_id, leadRefs, customerRefs]);
      const links = await client.query(`
        DELETE FROM channels.chat_context_links
         WHERE workspace_id = $1 AND (
           (kind = 'lead' AND reference_id = ANY($2::text[]))
           OR (kind = 'customer' AND reference_id = ANY($3::text[]))
         )
      `, [work.workspace_id, leadRefs, customerRefs]);
      counts.chat_context_links = links.rowCount ?? 0;
      await client.query(
        'DELETE FROM channels.lead_whatsapp_origins WHERE workspace_id = $1 AND lead_id::text = ANY($2::text[])',
        [work.workspace_id, leadRefs],
      );
      const legacy = await client.query(`
        DELETE FROM channels.conversation_links
         WHERE workspace_id = $1 AND (
           (lead_ref = ANY($2::text[])) OR (customer_ref = ANY($3::text[]))
         )
      `, [work.workspace_id, leadRefs, customerRefs]);
      counts.conversation_links = legacy.rowCount ?? 0;
      for (const conversation of affected) {
        await client.query(`
          INSERT INTO channels.chat_context_revisions (workspace_id, conversation_id, version)
          VALUES ($1, $2, 2)
          ON CONFLICT (workspace_id, conversation_id) DO UPDATE
            SET version = channels.chat_context_revisions.version + 1, updated_at = now()
        `, [work.workspace_id, conversation.conversation_id]);
      }
    }

    if (objectKeys.length) {
      if (!this.staging?.configured) throw new Error('CHANNEL_STAGING_NOT_CONFIGURED');
      for (const key of objectKeys) {
        // 只接受本空间聊天暂存前缀，避免误删发布素材或历史附件。
        if (!key.startsWith(`ws/${work.workspace_id}/chat-staging/`)) {
          throw new Error('CHANNEL_STAGING_KEY_INVALID');
        }
        await this.staging.deleteObject(work.workspace_id, key);
      }
      counts.staging_objects = objectKeys.length;
    }

    await this.complete(client, work, counts);
  }

  private async workspace(client: PoolClient, work: Work): Promise<void> {
    const { workspace_id: workspaceId } = work;
    const locked = await client.query(`
      SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
    `, [workspaceId]);
    if (!locked.rowCount) {
      await this.complete(client, work, {});
      return;
    }

    if (!work.frozen_at) {
      await client.query(`
        UPDATE channels.workspace_bindings
           SET status = 'disabled', publishing_enabled = false, personal_whatsapp_enabled = false, updated_at = now()
         WHERE workspace_id = $1
      `, [workspaceId]);
      await client.query('UPDATE channels.platform_flags SET enabled = false, updated_at = now() WHERE workspace_id = $1', [workspaceId]);
      await client.query(`
        UPDATE channels.cleanup_requests
           SET frozen_at = now(), status = 'running', error_code = NULL, next_attempt_at = now(), updated_at = now()
         WHERE workspace_id = $1 AND request_id = $2 AND kind = $3
      `, this.key(work));
      return;
    }

    const { rows: [{ busy }] } = await client.query<{ busy: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.account_runtime_leases
         WHERE workspace_id = $1 AND lease_expires_at > clock_timestamp()
      ) OR EXISTS (
        SELECT 1 FROM channels.publish_attempts
         WHERE workspace_id = $1 AND status IN ('preparing', 'uploading', 'submitting')
           AND lease_expires_at > clock_timestamp()
      ) AS busy
    `, [workspaceId]);
    if (busy) {
      await this.defer(client, work);
      return;
    }

    if (!work.resources_scheduled_at) {
      await this.scheduleResources(client, work);
      return;
    }

    if (work.counts?.externalCleanupDone !== true) {
      await this.cleanupExternal(workspaceId);
      await client.query(`
        UPDATE channels.cleanup_requests
           SET counts = COALESCE(counts, '{}'::jsonb) || '{"externalCleanupDone": true}'::jsonb,
               status = 'running', error_code = NULL, next_attempt_at = now(), updated_at = now()
         WHERE workspace_id = $1 AND request_id = $2 AND kind = $3
      `, this.key(work));
      return;
    }

    const { rows: [remaining] } = await client.query<{
      assets: number; authorizations: number; object_failed: boolean; authorization_failed: boolean;
    }>(`
      SELECT (SELECT count(*)::integer FROM channels.publish_assets
               WHERE workspace_id = $1 AND cleanup_required) AS assets,
             (SELECT count(*)::integer FROM channels.platform_authorization_upstream_mappings
               WHERE workspace_id = $1 AND deleted_at IS NULL) AS authorizations,
             EXISTS (SELECT 1 FROM channels.publish_assets WHERE workspace_id = $1 AND cleanup_required
                        AND cleanup_error_code IS NOT NULL) AS object_failed,
             EXISTS (SELECT 1 FROM channels.platform_authorizations
                      WHERE workspace_id = $1 AND status = 'cleanup_pending'
                        AND cleanup_error_code IS NOT NULL) AS authorization_failed
    `, [workspaceId]);
    if (remaining.assets || remaining.authorizations) {
      const error = remaining.object_failed ? 'ASSET_OBJECT_DELETE_FAILED'
        : remaining.authorization_failed ? 'CHANNEL_AUTHORIZATION_CLEANUP_FAILED' : null;
      await this.defer(client, work, error, {
        pendingAssets: remaining.assets, pendingAuthorizations: remaining.authorizations,
      });
      return;
    }

    await client.query(`
      UPDATE channels.cleanup_requests SET status = 'running'
       WHERE workspace_id = $1 AND request_id = $2 AND kind = $3
    `, this.key(work));
    const counts: Record<string, number> = {};
    const { rows: [{ bindings }] } = await client.query<{ bindings: number }>(`
      SELECT channels.purge_workspace_task_assets($1, $2) AS bindings
    `, [workspaceId, work.request_id]);
    if (bindings) counts.publish_task_assets = bindings;
    for (const table of dependentWorkspaceTables) {
      // Table identifiers come from the fixed deletion order above.
      const rows = await client.query('DELETE FROM channels.' + table + ' WHERE workspace_id = $1', [workspaceId]);
      if (rows.rowCount) counts[table] = rows.rowCount;
    }
    const { rows: [{ removed }] } = await client.query<{ removed: number }>(`
      SELECT channels.purge_workspace_audit($1, $2) AS removed
    `, [workspaceId, work.request_id]);
    counts.audit_log = removed;
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      SELECT workspace_id, requested_by, 'workspace.channel_cleanup.completed', request_id, 'OK'
        FROM channels.cleanup_requests WHERE workspace_id = $1 AND request_id = $2 AND kind = $3
    `, this.key(work));
    await this.complete(client, work, counts);
  }

  /** 冻结后、删库前按已确认映射撤销 Chatwoot inbox 与 Bridge 设备会话；失败由请求退避重试。 */
  private async cleanupExternal(workspaceId: string): Promise<void> {
    const { rows: accounts } = await this.database.query<{
      id: string; provider: string; chatwoot_inbox_id: string | null;
      unbound_at: Date | null; unbind_requested_at: Date | null;
    }>(`
      SELECT id, provider, chatwoot_inbox_id::text, unbound_at, unbind_requested_at
        FROM channels.channel_accounts
       WHERE workspace_id = $1
         AND (unbound_at IS NULL OR unbind_requested_at IS NOT NULL OR chatwoot_inbox_id IS NOT NULL)
    `, [workspaceId]);
    for (const account of accounts) {
      if (account.provider === 'whatsapp' && (!account.unbound_at || account.unbind_requested_at !== null) && this.bridge) {
        try {
          await this.bridge.disconnect(workspaceId, account.id);
        } catch (error) {
          if ((error as { status?: number })?.status !== 404) throw error;
        }
      }
      if (account.chatwoot_inbox_id && this.provisioning) {
        await this.provisioning.deleteInboxForCleanup(workspaceId, Number(account.chatwoot_inbox_id));
      }
    }
  }

  private async scheduleResources(client: PoolClient, work: Work): Promise<void> {
    const { workspace_id: workspaceId } = work;
    await client.query(`
      UPDATE channels.publish_assets
         SET cleanup_required = cleanup_required OR status = 'verified',
             status = 'deleted', resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND status <> 'deleted'
    `, [workspaceId]);
    await client.query(`
      UPDATE channels.channel_accounts
         SET status = 'disabled', unbind_requested_at = COALESCE(unbind_requested_at, now()),
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND unbound_at IS NULL
    `, [workspaceId]);
    await client.query(`
      UPDATE channels.platform_authorizations AS auth
         SET status = 'cleanup_pending', resource_version = resource_version + 1, updated_at = now()
       WHERE auth.workspace_id = $1 AND auth.status <> 'cleanup_pending' AND EXISTS (
         SELECT 1 FROM channels.platform_authorization_upstream_mappings AS mapping
          WHERE mapping.workspace_id = auth.workspace_id AND mapping.authorization_id = auth.id AND mapping.deleted_at IS NULL
       )
    `, [workspaceId]);
    await client.query(`
      UPDATE channels.cleanup_requests
         SET resources_scheduled_at = now(), status = 'running', error_code = NULL,
             next_attempt_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND request_id = $2 AND kind = $3
    `, this.key(work));
  }

  private async defer(client: PoolClient, work: Work, error: string | null = null, counts = {}): Promise<void> {
    await client.query(`
      UPDATE channels.cleanup_requests
         SET status = CASE WHEN $4::text IS NULL THEN 'running' ELSE 'failed' END,
             error_code = $4, counts = $5::jsonb,
             next_attempt_at = clock_timestamp() + interval '3 seconds', updated_at = now()
       WHERE workspace_id = $1 AND request_id = $2 AND kind = $3
    `, [...this.key(work), error, JSON.stringify(counts)]);
  }

  private async complete(client: PoolClient, work: Work, counts: Record<string, number>): Promise<void> {
    await client.query(`
      UPDATE channels.cleanup_requests
         SET status = 'completed', error_code = NULL, counts = $4::jsonb, completed_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND request_id = $2 AND kind = $3
    `, [...this.key(work), JSON.stringify(counts)]);
  }

  private key(work: Work) {
    return [work.workspace_id, work.request_id, work.kind];
  }
}

function uuidArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && uuid.test(entry)))];
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))];
}
