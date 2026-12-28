import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { accountPlatform } from './account-platforms.js';
import { auditAccount } from './channel-account.models.js';
import { completeAccountUnbind } from './channel-accounts.repository.js';
import { CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT, type UploadPostAccountClient } from './upload-post-account-client.js';

type CleanupTarget = {
  workspace_id: string;
  authorization_id: string;
  provider: string;
  profile_id: string;
  upstream_profile_username: string;
  delete_profile: boolean;
  disconnect_platform: boolean;
  missing_profile: boolean;
};
type PendingCleanup = CleanupTarget & { claimId: string };

const cleanupCandidates = `
  SELECT auth.workspace_id, auth.id AS authorization_id, auth.provider,
         mapping.profile_id, mapping.upstream_profile_username,
         mapping.profile_ready_at IS NULL AND EXISTS (
           SELECT 1 FROM channels.channel_accounts prior
            WHERE prior.workspace_id = mapping.workspace_id AND prior.authorization_id = mapping.authorization_id
              AND prior.unbind_requested_at IS NOT NULL AND prior.unbound_at IS NULL
         ) AS missing_profile,
         NOT EXISTS (
           SELECT 1
             FROM channels.platform_authorization_upstream_mappings AS other_mapping
            WHERE other_mapping.workspace_id = mapping.workspace_id
              AND other_mapping.profile_id = mapping.profile_id
              AND other_mapping.authorization_id <> mapping.authorization_id
              AND other_mapping.deleted_at IS NULL
         ) AS delete_profile,
         -- 取消/过期的授权没有已绑定账号，不得断开共享档案上可能已存在的连接。
         EXISTS (
           SELECT 1 FROM channels.channel_accounts AS linked
            WHERE linked.workspace_id = auth.workspace_id AND linked.authorization_id = auth.id
              AND linked.unbind_requested_at IS NOT NULL AND linked.unbound_at IS NULL
         ) AND NOT EXISTS (
           SELECT 1 FROM channels.platform_authorization_upstream_mappings AS sibling
             JOIN channels.platform_authorizations AS sibling_auth
               ON sibling_auth.workspace_id = sibling.workspace_id AND sibling_auth.id = sibling.authorization_id
            WHERE sibling.workspace_id = mapping.workspace_id AND sibling.profile_id = mapping.profile_id
              AND sibling.authorization_id <> auth.id AND sibling.deleted_at IS NULL AND sibling_auth.provider = auth.provider
         ) AS disconnect_platform
    FROM channels.platform_authorizations AS auth
    JOIN channels.platform_authorization_upstream_mappings AS mapping
      ON mapping.workspace_id = auth.workspace_id AND mapping.authorization_id = auth.id AND mapping.deleted_at IS NULL
   WHERE (auth.cleanup_started_at IS NULL OR auth.cleanup_started_at <= clock_timestamp() - interval '90 seconds')
     -- Only one cleanup may be in flight for a shared profile. A crashed owner
     -- reclaims its own lease first, then the next mapping sees the new reference count.
     AND NOT EXISTS (
       SELECT 1 FROM channels.platform_authorization_upstream_mappings AS peer
         JOIN channels.platform_authorizations AS owner
           ON owner.workspace_id = peer.workspace_id AND owner.id = peer.authorization_id
        WHERE peer.workspace_id = mapping.workspace_id AND peer.profile_id = mapping.profile_id
          AND peer.deleted_at IS NULL AND owner.id <> auth.id
          AND owner.status = 'cleanup_pending' AND owner.cleanup_claim_id IS NOT NULL
          AND (auth.cleanup_claim_id IS NULL OR owner.cleanup_started_at > clock_timestamp() - interval '90 seconds'
            OR (owner.cleanup_started_at, owner.id) < (auth.cleanup_started_at, auth.id))
     )
     AND (mapping.profile_ready_at IS NOT NULL OR mapping.profile_create_started_at IS NULL
       OR mapping.profile_create_started_at <= clock_timestamp() - interval '90 seconds')
     AND (
       auth.status = 'cleanup_pending'
       OR (auth.status = 'pending' AND EXISTS (
         SELECT 1 FROM channels.platform_account_connection_attempts AS attempt
          WHERE attempt.workspace_id = auth.workspace_id AND attempt.authorization_id = auth.id
            AND attempt.reauthorize_account_id IS NULL AND attempt.recovery_expires_at <= clock_timestamp()
       ))
     )
     AND NOT EXISTS (
       SELECT 1 FROM channels.channel_accounts AS account
        WHERE account.workspace_id = auth.workspace_id AND account.authorization_id = auth.id
          AND account.unbound_at IS NULL AND account.unbind_requested_at IS NULL
     )
`;

@Injectable()
export class ChannelAuthorizationCleanup {
  constructor(
    private readonly database: ChannelDatabase,
    @Inject(CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT) private readonly provider: UploadPostAccountClient | null,
  ) {}

  async tick(): Promise<void> {
    await this.database.query(`
      WITH expired AS (
        SELECT workspace_id, authorization_id, id
          FROM channels.platform_authorization_destination_candidates
         WHERE selected_at IS NULL AND expires_at <= clock_timestamp()
         ORDER BY expires_at LIMIT 200 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM channels.platform_authorization_destination_candidates AS candidate
       USING expired
       WHERE candidate.workspace_id = expired.workspace_id AND candidate.authorization_id = expired.authorization_id
         AND candidate.id = expired.id AND candidate.selected_at IS NULL
    `);
    await this.runOne();
  }

  async runOne(scope?: { workspaceId: string; authorizationId: string }): Promise<boolean> {
    if (!this.provider) return false;
    const claimed = await this.claim(scope);
    if (!claimed) return false;
    try {
      if (!claimed.missing_profile) {
        if (claimed.delete_profile) await this.provider.deleteProfile(claimed.upstream_profile_username);
        else if (claimed.disconnect_platform) {
          await this.provider.disconnectPlatform(claimed.upstream_profile_username, accountPlatform(claimed.provider).provider);
        }
      }
    } catch (error) {
      await this.database.query(`
        UPDATE channels.platform_authorizations SET cleanup_error_code = 'CHANNEL_AUTHORIZATION_CLEANUP_FAILED', cleanup_claim_id = NULL
         WHERE workspace_id = $1 AND id = $2 AND cleanup_claim_id = $3 AND status = 'cleanup_pending'
      `, [claimed.workspace_id, claimed.authorization_id, claimed.claimId]);
      throw error;
    }
    await this.finish(claimed);
    return true;
  }

  private async claim(scope?: { workspaceId: string; authorizationId: string }): Promise<PendingCleanup | null> {
    return this.database.transaction(async (client) => {
      const args = scope ? [scope.workspaceId, scope.authorizationId] : [];
      const scopedWhere = scope ? ' AND auth.workspace_id = $1 AND auth.id = $2' : '';
      const { rows: [candidate] } = await client.query<CleanupTarget>(
        cleanupCandidates + scopedWhere + ' ORDER BY auth.created_at, auth.id LIMIT 1', args,
      );
      if (!candidate) return null;
      const { rowCount } = await client.query(`
        SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE SKIP LOCKED
      `, [candidate.workspace_id]);
      if (rowCount !== 1) return null;

      // Recheck after acquiring the same binding lock used by account writers.
      const { rows: [current] } = await client.query<CleanupTarget>(
        cleanupCandidates + ' AND auth.workspace_id = $1 AND auth.id = $2',
        [candidate.workspace_id, candidate.authorization_id],
      );
      if (!current) return null;
      const claimId = randomUUID();
      await client.query(`
        UPDATE channels.platform_authorizations
           SET status = 'cleanup_pending', cleanup_started_at = now(), cleanup_claim_id = $3,
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2
      `, [current.workspace_id, current.authorization_id, claimId]);
      return { ...current, claimId };
    });
  }

  private async finish(claim: PendingCleanup): Promise<void> {
    const { workspace_id: workspaceId, authorization_id: authorizationId, provider, claimId } = claim;
    await this.database.transaction(async (client) => {
      await client.query(`
        SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
      `, [workspaceId]);
      const completed = await client.query(`
        UPDATE channels.platform_authorizations
           SET status = 'revoked', revoked_at = now(), cleanup_completed_at = now(), cleanup_error_code = NULL,
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND cleanup_claim_id = $3 AND status = 'cleanup_pending'
      `, [workspaceId, authorizationId, claimId]);
      if (completed.rowCount !== 1) return;
      await client.query(`
        UPDATE channels.platform_authorization_upstream_mappings SET deleted_at = now(), updated_at = now()
         WHERE workspace_id = $1 AND authorization_id = $2 AND deleted_at IS NULL
      `, [workspaceId, authorizationId]);
      if (claim.delete_profile) {
        await client.query(`
          UPDATE channels.upload_post_profiles SET deleted_at = now(), updated_at = now()
           WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL
        `, [workspaceId, claim.profile_id]);
      }
      await client.query(`
        UPDATE channels.platform_account_connection_attempts
           SET status = 'expired', resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND authorization_id = $2
           AND status IN ('authorization_required', 'destination_selection_required', 'cleanup_pending')
      `, [workspaceId, authorizationId]);
      const { rows } = await client.query<{ id: string }>(`
        SELECT id FROM channels.channel_accounts
         WHERE workspace_id = $1 AND authorization_id = $2 AND unbind_requested_at IS NOT NULL AND unbound_at IS NULL
      `, [workspaceId, authorizationId]);
      await completeAccountUnbind(client, workspaceId, rows.map(({ id }) => id));
      for (const { id } of rows) {
        await auditAccount(client, workspaceId, 'channel_authorization_cleanup', provider + '.account.unbound', id);
      }
      await auditAccount(client, workspaceId, 'channel_authorization_cleanup', provider + '.authorization.cleaned', authorizationId);
    });
  }
}
