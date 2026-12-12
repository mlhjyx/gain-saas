import type { PoolClient } from 'pg';

export async function refreshPublishBatch(client: PoolClient, workspaceId: string, batchId: string): Promise<void> {
  const ids = [workspaceId, batchId];
  // Compute after the batch lock so a concurrent final target is visible under READ COMMITTED.
  await client.query('SELECT id FROM channels.publish_batches WHERE workspace_id = $1 AND id = $2 FOR UPDATE', ids);
  await client.query(`
    WITH summary AS (
      SELECT count(*) AS total,
             count(*) FILTER (WHERE status = 'queued') AS queued,
             count(*) FILTER (WHERE status IN ('preparing', 'uploading', 'submitting')) AS running,
             count(*) FILTER (WHERE status = 'result_unknown') AS unknown,
             count(*) FILTER (WHERE status = 'succeeded') AS succeeded,
             count(*) FILTER (WHERE status = 'cancelled') AS cancelled
        FROM channels.publish_tasks WHERE workspace_id = $1 AND batch_id = $2
    )
    UPDATE channels.publish_batches AS batch
       SET status = CASE WHEN summary.queued = summary.total THEN 'queued'
                         WHEN summary.running > 0 OR summary.queued > 0 THEN 'running'
                         WHEN summary.unknown > 0 THEN 'result_unknown'
                         WHEN summary.succeeded = summary.total THEN 'succeeded'
                         WHEN summary.succeeded > 0 THEN 'partially_succeeded'
                         WHEN summary.cancelled = summary.total THEN 'cancelled'
                         ELSE 'failed' END,
           resource_version = resource_version + 1, updated_at = clock_timestamp()
      FROM summary WHERE batch.workspace_id = $1 AND batch.id = $2
  `, ids);
}
