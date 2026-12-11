import type { PoolClient } from 'pg';

export async function registerAssetCleanup(
  client: PoolClient, workspaceId: string, assetId: string, userId: string, deletionNeeded: boolean,
): Promise<void> {
  const { rowCount } = await client.query(`
    INSERT INTO channels.cleanup_requests
      (workspace_id, request_id, kind, approved_scope, requested_by, status, counts, completed_at)
    VALUES ($1, $2::uuid, 'publish_asset', jsonb_build_object('assetId', $2::uuid), $3,
            CASE WHEN $4::boolean THEN 'pending' ELSE 'completed' END,
            CASE WHEN $4::boolean THEN '{}'::jsonb ELSE '{"objectsDeleted":0}'::jsonb END,
            CASE WHEN $4::boolean THEN NULL ELSE now() END)
    ON CONFLICT (workspace_id, request_id, kind) DO NOTHING
  `, [workspaceId, assetId, userId, deletionNeeded]);
  if (rowCount !== 1) return;
  await client.query(`
    INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
    VALUES ($1, $2, 'publish_asset.cleanup_requested', $3, 'OK')
  `, [workspaceId, userId, assetId]);
}

export async function recordAssetCleanupResult(
  client: PoolClient, workspaceId: string, assetId: string, errorCode: string | null,
): Promise<void> {
  await client.query(`
    UPDATE channels.cleanup_requests
       SET status = CASE WHEN $3::text IS NULL THEN 'completed' ELSE 'failed' END,
           error_code = $3, completed_at = CASE WHEN $3::text IS NULL THEN now() ELSE NULL END,
           counts = CASE WHEN $3::text IS NULL THEN '{"objectsDeleted":1}'::jsonb ELSE counts END,
           updated_at = now()
     WHERE workspace_id = $1 AND request_id = $2 AND kind = 'publish_asset' AND status <> 'completed'
  `, [workspaceId, assetId, errorCode]);
}
