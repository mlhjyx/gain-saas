/**
 * Compact lifecycle-capped trend checkpoints stored inline on post_metrics_current (v26).
 * Forward-compatible additive migration: preserves post_metrics_history for v25 rollback,
 * backfills existing rows into at most 21 lifecycle slots per post, and eliminates
 * unbounded per-hour history table growth.
 */
export const postTrendPointsMigration = String.raw`
ALTER TABLE channels.post_metrics_current
  ADD COLUMN IF NOT EXISTS trend_points jsonb NOT NULL DEFAULT '[]'::jsonb;

WITH ranked AS (
  SELECT h.workspace_id,
         h.task_id,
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
  SELECT DISTINCT ON (workspace_id, task_id, slot)
         workspace_id, task_id, slot, captured_at,
         views_count, reach_count, likes_count, comments_count, shares_count, saves_count
    FROM ranked
   ORDER BY workspace_id, task_id, slot, captured_at DESC
),
aggregated AS (
  SELECT workspace_id,
         task_id,
         jsonb_agg(
           jsonb_build_object(
             'slot', slot,
             'at', to_char(captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'v', views_count,
             'r', reach_count,
             'l', likes_count,
             'c', comments_count,
             'sh', shares_count,
             'sv', saves_count
           )
           ORDER BY captured_at ASC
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
