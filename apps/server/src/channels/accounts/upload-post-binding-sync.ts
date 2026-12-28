import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { from, lastValueFrom, mergeMap, toArray } from 'rxjs';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import type { ChannelProvider } from './account-platforms.js';
import { accountFingerprint, auditAccount } from './channel-account.models.js';
import {
  CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT, type BindingEvidence, UploadPostAccountError, type UploadPostAccountClient,
} from './upload-post-account-client.js';

export type BindingTarget = {
  id: string;
  provider: ChannelProvider;
  status: 'connected' | 'disconnected' | 'action_required';
  resource_version: string;
  account_fingerprint: string;
  fingerprint_key_version: number;
  authorization_id: string;
  authorization_version: string;
  profile_id: string;
  username: string;
};
type Verdict = Exclude<BindingEvidence, object> | 'matched' | 'target_changed';
type Observation = { target: BindingTarget; verdict: Verdict };
type ChangedAccount = { id: string; resourceVersion: number; connectionStatus: string };

@Injectable()
export class UploadPostBindingSync {
  private readonly key: Buffer | null;

  constructor(
    @Inject(CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT) private readonly provider: UploadPostAccountClient | null,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
  ) {
    const raw = config.uploadPost.fingerprintKey ?? '';
    const key = Buffer.from(raw, 'base64');
    this.key = key.length === 32 && key.toString('base64') === raw ? key : null;
  }

  async targets(client: PoolClient, workspaceId: string, scope?: { username: string; provider?: ChannelProvider }) {
    const { rows } = await client.query<BindingTarget>(`
      SELECT a.id, a.provider, a.status, a.resource_version, a.account_fingerprint, a.fingerprint_key_version,
             a.authorization_id, auth.resource_version AS authorization_version,
             m.profile_id, m.upstream_profile_username AS username
        FROM channels.channel_accounts a
        JOIN channels.workspace_bindings b ON b.workspace_id = a.workspace_id AND b.status = 'active' AND b.publishing_enabled
        JOIN channels.platform_flags f ON f.workspace_id = a.workspace_id AND f.provider = a.provider AND f.enabled
        JOIN channels.platform_authorizations auth
          ON auth.workspace_id = a.workspace_id AND auth.id = a.authorization_id
         AND auth.provider = a.provider AND auth.execution_adapter = a.execution_adapter
        JOIN channels.platform_authorization_upstream_mappings m
          ON m.workspace_id = a.workspace_id AND m.authorization_id = auth.id AND m.adapter = a.execution_adapter
        JOIN channels.upload_post_profiles p
          ON p.workspace_id = m.workspace_id AND p.id = m.profile_id AND p.adapter = m.adapter
         AND p.upstream_profile_username = m.upstream_profile_username AND p.deleted_at IS NULL
       WHERE a.workspace_id = $1 AND a.execution_adapter = 'upload_post'
         AND a.provider IN ('facebook', 'instagram', 'tiktok', 'x', 'linkedin')
         AND a.unbound_at IS NULL AND a.unbind_requested_at IS NULL AND a.risk_status <> 'disabled'
         AND a.status IN ('connected','action_required','disconnected') AND auth.status IN ('connected','action_required')
         AND m.deleted_at IS NULL AND m.profile_ready_at IS NOT NULL
         AND ($2::text IS NULL OR m.upstream_profile_username = $2) AND ($3::text IS NULL OR a.provider = $3)
       ORDER BY a.id
    `, [workspaceId, scope?.username ?? null, scope?.provider ?? null]);
    return rows;
  }

  // Provider reads must not prolong workspace or session locks. Bound the whole sync, including Page reads.
  async inspect(targets: BindingTarget[]): Promise<Observation[]> {
    const grouped = new Map<string, BindingTarget[]>();
    for (const target of targets) {
      const group = grouped.get(target.username) ?? [];
      group.push(target);
      grouped.set(target.username, group);
    }
    const signal = AbortSignal.timeout(15_000);
    const groups = await lastValueFrom(from(grouped).pipe(mergeMap(async ([username, group]) => {
      let evidence: Map<ChannelProvider, BindingEvidence> | undefined;
      try {
        if (this.provider && !signal.aborted) {
          evidence = await this.provider.inspectBindings(username, group.map(t => t.provider), signal);
        }
      } catch (error) {
        if (!(error instanceof UploadPostAccountError)) throw error;
      }
      return group.map(target => ({ target, verdict: this.compare(target, evidence?.get(target.provider)) }));
    }, 4), toArray()));
    return groups.flat();
  }

  compare(target: BindingTarget, evidence?: BindingEvidence): Verdict {
    if (!evidence) return 'unknown';
    if (typeof evidence === 'string') return evidence;
    const key = this.key;
    if (!key || !target.account_fingerprint || target.fingerprint_key_version !== 1) return 'unknown';
    return evidence.accountRefs.some(ref => accountFingerprint(key, target.provider, ref) === target.account_fingerprint)
      ? 'matched' : 'target_changed';
  }

  // Callers hold the active workspace binding lock. Never infer reauthorization from a positive snapshot.
  async apply(client: PoolClient, workspaceId: string, actorId: string, observations: Observation[]) {
    const affected: ChangedAccount[] = [];
    const unverifiedAccountIds: string[] = [];
    const missing = new Set<string>();
    for (const { target, verdict } of observations) {
      if (verdict === 'unknown') {
        unverifiedAccountIds.push(target.id);
        continue;
      }
      if (verdict === 'matched') continue;
      const status = verdict === 'disconnected' || verdict === 'profile_missing' ? 'disconnected' : 'action_required';
      if (verdict !== 'profile_missing' && (target.status === status || target.status === 'disconnected')) continue;
      const { rows: [row] } = await client.query<{ resource_version: string }>(`
        UPDATE channels.channel_accounts a
           SET status = $9, health_status = 'unavailable', resource_version = a.resource_version + 1, updated_at = now()
          FROM channels.platform_authorizations auth, channels.platform_authorization_upstream_mappings m,
               channels.platform_flags f, channels.workspace_bindings b
         WHERE a.workspace_id = $1 AND a.id = $2 AND a.resource_version = $3 AND a.authorization_id = $4
           AND a.provider = $5 AND a.execution_adapter = 'upload_post' AND a.risk_status <> 'disabled'
           AND a.unbound_at IS NULL AND a.unbind_requested_at IS NULL AND a.status = $10
           AND auth.workspace_id = a.workspace_id AND auth.id = a.authorization_id AND auth.provider = a.provider
           AND auth.resource_version = $6 AND auth.status IN ('connected','action_required')
           AND m.workspace_id = a.workspace_id AND m.authorization_id = auth.id AND m.adapter = a.execution_adapter
           AND m.profile_id = $7 AND m.upstream_profile_username = $8 AND m.deleted_at IS NULL AND m.profile_ready_at IS NOT NULL
           AND f.workspace_id = a.workspace_id AND f.provider = a.provider AND f.enabled
           AND b.workspace_id = a.workspace_id AND b.status = 'active' AND b.publishing_enabled
        RETURNING a.resource_version
      `, [workspaceId, target.id, target.resource_version, target.authorization_id, target.provider,
        target.authorization_version, target.profile_id, target.username, status, target.status]);
      if (!row) continue; // Superseded during the upstream request.
      if (verdict === 'profile_missing') missing.add(target.authorization_id);
      await auditAccount(client, workspaceId, actorId, 'channel_account.binding_checked', target.id, verdict.toUpperCase());
      affected.push({ id: target.id, resourceVersion: Number(row.resource_version), connectionStatus: status });
    }
    // Clear only mappings whose account version was checked. A disabled platform may
    // belong to the same profile and still needs its own check after it is re-enabled.
    if (missing.size) {
      await client.query(`
        UPDATE channels.platform_authorization_upstream_mappings m
           SET profile_ready_at = NULL, updated_at = now()
         WHERE m.workspace_id = $1 AND m.authorization_id = ANY($2::uuid[]) AND m.adapter = 'upload_post'
           AND m.deleted_at IS NULL AND m.profile_ready_at IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM channels.platform_authorizations auth
              WHERE auth.workspace_id = m.workspace_id AND auth.id = m.authorization_id
                AND auth.status IN ('connected','action_required')
           ) AND NOT EXISTS (
             SELECT 1 FROM channels.channel_accounts a
              WHERE a.workspace_id = m.workspace_id AND a.authorization_id = m.authorization_id
                AND a.unbound_at IS NULL AND a.status = 'connected'
           )
      `, [workspaceId, [...missing]]);
    }
    return { checked: observations.length - unverifiedAccountIds.length, unverifiedAccountIds, affected };
  }
}
