/**
 * Compact lifecycle-capped trend checkpoints stored inline on post_metrics_current (v26).
 * Forward-compatible additive migration: preserves post_metrics_history for v25 rollback,
 * backfills existing rows into at most 21 lifecycle slots per post (per-metric latest non-null
 * value with deterministic tie-breaker), and eliminates unbounded per-hour history table growth.
 */
export const postTrendPointsMigration = String.raw`
ALTER TABLE channels.post_metrics_current
  ADD COLUMN IF NOT EXISTS trend_points jsonb NOT NULL DEFAULT '[]'::jsonb;

WITH ranked AS (
  SELECT h.workspace_id,
         h.task_id,
         h.bucket_at,
         h.views_count,
         h.reach_count,
         h.likes_count,
         h.comments_count,
         h.shares_count,
         h.saves_count,
         h.captured_at,
         CASE
           WHEN age_h < 1 THEN 'h0'
           WHEN age_h < 3 THEN 'h1'
           WHEN age_h < 6 THEN 'h3'
           WHEN age_h < 12 THEN 'h6'
           WHEN age_h < 18 THEN 'h12'
           WHEN age_h < 24 THEN 'h18'
           WHEN age_h < 168 THEN 'd' || floor(age_h / 24)::int::text
           WHEN age_h < 720 THEN 'd' || (7 + floor((age_h - 168) / 72)::int * 3)::text
           ELSE 'd30'
         END AS slot
    FROM (
      SELECT h.*,
             GREATEST(
               0::double precision,
               EXTRACT(EPOCH FROM (h.captured_at - COALESCE(s.published_at, t.updated_at))) / 3600.0
             ) AS age_h
        FROM channels.post_metrics_history AS h
        JOIN channels.publish_tasks AS t
          ON t.workspace_id = h.workspace_id AND t.id = h.task_id
        LEFT JOIN channels.post_sync_state AS s
          ON s.workspace_id = h.workspace_id AND s.task_id = h.task_id
    ) AS h
),
deduped AS (
  SELECT workspace_id,
         task_id,
         slot,
         MAX(captured_at) AS captured_at,
         (array_agg(views_count ORDER BY captured_at DESC, bucket_at DESC) FILTER (WHERE views_count IS NOT NULL))[1] AS views_count,
         (array_agg(reach_count ORDER BY captured_at DESC, bucket_at DESC) FILTER (WHERE reach_count IS NOT NULL))[1] AS reach_count,
         (array_agg(likes_count ORDER BY captured_at DESC, bucket_at DESC) FILTER (WHERE likes_count IS NOT NULL))[1] AS likes_count,
         (array_agg(comments_count ORDER BY captured_at DESC, bucket_at DESC) FILTER (WHERE comments_count IS NOT NULL))[1] AS comments_count,
         (array_agg(shares_count ORDER BY captured_at DESC, bucket_at DESC) FILTER (WHERE shares_count IS NOT NULL))[1] AS shares_count,
         (array_agg(saves_count ORDER BY captured_at DESC, bucket_at DESC) FILTER (WHERE saves_count IS NOT NULL))[1] AS saves_count
    FROM ranked
   GROUP BY workspace_id, task_id, slot
),
aggregated AS (
  SELECT workspace_id,
         task_id,
         jsonb_agg(
           jsonb_build_object(
             'slot', slot,
             'at', to_char(captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'v', CASE WHEN views_count > 9007199254740991 THEN to_jsonb(views_count::text) ELSE to_jsonb(views_count) END,
             'r', CASE WHEN reach_count > 9007199254740991 THEN to_jsonb(reach_count::text) ELSE to_jsonb(reach_count) END,
             'l', CASE WHEN likes_count > 9007199254740991 THEN to_jsonb(likes_count::text) ELSE to_jsonb(likes_count) END,
             'c', CASE WHEN comments_count > 9007199254740991 THEN to_jsonb(comments_count::text) ELSE to_jsonb(comments_count) END,
             'sh', CASE WHEN shares_count > 9007199254740991 THEN to_jsonb(shares_count::text) ELSE to_jsonb(shares_count) END,
             'sv', CASE WHEN saves_count > 9007199254740991 THEN to_jsonb(saves_count::text) ELSE to_jsonb(saves_count) END
           )
           ORDER BY captured_at ASC, slot ASC
         ) AS points
    FROM deduped
   GROUP BY workspace_id, task_id
)
UPDATE channels.post_metrics_current AS cur
   SET trend_points = aggregated.points
  FROM aggregated
 WHERE cur.workspace_id = aggregated.workspace_id
   AND cur.task_id = aggregated.task_id
   AND cur.trend_points = '[]'::jsonb;
`;
