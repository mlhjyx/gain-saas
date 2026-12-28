import { createHmac } from 'node:crypto';
import type { PoolClient } from 'pg';
import { accountNotFound } from './channel-account-errors.js';

export function accountFingerprint(key: Buffer, provider: string, ref: string) {
  return createHmac('sha256', key).update(provider + '\0').update(ref).digest('hex');
}

export function destinationPurpose(provider: string): string {
  return 'channels:' + provider + ':destination';
}

export const publicAccountColumns = `id, provider, display_name, status, health_status, risk_status,
  capability_version, resource_version, unbind_requested_at,
  external_identifier, connection_generation::text`;

export type AccountRow = {
  id: string;
  provider: string;
  display_name: string;
  status: string;
  health_status: string;
  risk_status: string;
  capability_version: string;
  resource_version: string;
  unbind_requested_at: Date | null;
  external_identifier: string | null;
  connection_generation: string | null;
  profile_missing?: boolean;
};

export function publicAccount(row: AccountRow) {
  return {
    id: row.id,
    provider: row.provider,
    displayName: row.display_name,
    connectionStatus: row.status,
    ...(row.profile_missing ? { profileMissing: true } : {}),
    healthStatus: row.health_status,
    riskStatus: row.risk_status,
    capabilityVersion: row.capability_version,
    resourceVersion: Number(row.resource_version),
    unbindPending: row.unbind_requested_at !== null,
    externalIdentifier: row.external_identifier ?? null,
    generation: row.connection_generation === null ? null : Number(row.connection_generation),
  };
}

export async function selectedAccount(client: PoolClient, workspaceId: string, id: string) {
  const { rows: [row] } = await client.query<AccountRow>(`
    SELECT ${publicAccountColumns} FROM channels.channel_accounts WHERE workspace_id = $1 AND id = $2
  `, [workspaceId, id]);
  if (!row) throw accountNotFound();
  return publicAccount(row);
}

export async function auditAccount(
  client: PoolClient,
  workspaceId: string,
  actorId: string,
  action: string,
  targetId: string,
  resultCode = 'OK',
): Promise<void> {
  await client.query(`
    INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
    VALUES ($1, $2, $3, $4, $5)
  `, [workspaceId, actorId, action, targetId, resultCode]);
}
