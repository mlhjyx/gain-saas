/**
 * Post engagement (analytics snapshots, comments/replies, sync scheduling, and upstream quota ledger).
 * Forward-compatible additive migration for channel schema v25.
 */
export const postEngagementMigration = String.raw`
ALTER TABLE channels.channel_accounts
  ADD COLUMN IF NOT EXISTS upstream_capabilities jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS capabilities_checked_at timestamptz;

CREATE TABLE channels.post_sync_state (
  workspace_id text NOT NULL,
  task_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('facebook', 'instagram', 'tiktok', 'x')),
  channel_account_id uuid NOT NULL,
  upstream_request_id text NOT NULL,
  upstream_post_id text,
  published_at timestamptz NOT NULL,
  metrics_next_sync_at timestamptz,
  metrics_cooldown_until timestamptz,
  comments_next_sync_at timestamptz,
  last_synced_comment_count integer NOT NULL DEFAULT 0 CHECK (last_synced_comment_count >= 0),
  comments_cursor text,
  x_since_reply_id text,
  x_pending_newest_id text,
  fb_insights_json jsonb,
  fb_insights_cached_at timestamptz,
  x_engagements_json jsonb,
  x_engagements_cached_at timestamptz,
  last_sync_status text NOT NULL DEFAULT 'pending'
    CHECK (last_sync_status IN ('pending', 'ok', 'snapshot', 'reauth_required', 'not_found', 'rate_limited', 'error')),
  last_error_code text CHECK (last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  lease_owner text,
  lease_token uuid,
  lease_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, task_id),
  FOREIGN KEY (workspace_id, task_id)
    REFERENCES channels.publish_tasks (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES channels.channel_accounts (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX post_sync_state_metrics_due_idx
  ON channels.post_sync_state (metrics_next_sync_at, workspace_id, task_id)
  WHERE metrics_next_sync_at IS NOT NULL;

CREATE INDEX post_sync_state_comments_due_idx
  ON channels.post_sync_state (comments_next_sync_at, workspace_id, task_id)
  WHERE comments_next_sync_at IS NOT NULL;

CREATE INDEX post_sync_state_lookup_post_idx
  ON channels.post_sync_state (provider, upstream_post_id)
  WHERE upstream_post_id IS NOT NULL;

CREATE TABLE channels.post_metrics_current (
  workspace_id text NOT NULL,
  task_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('facebook', 'instagram', 'tiktok', 'x')),
  views_count bigint CHECK (views_count >= 0),
  reach_count bigint CHECK (reach_count >= 0),
  likes_count bigint CHECK (likes_count >= 0),
  comments_count bigint CHECK (comments_count >= 0),
  shares_count bigint CHECK (shares_count >= 0),
  saves_count bigint CHECK (saves_count >= 0),
  missing_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  platform_metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  from_snapshot boolean NOT NULL DEFAULT false,
  snapshot_notice text,
  metrics_as_of timestamptz NOT NULL,
  source text NOT NULL CHECK (source IN ('platform_api', 'webhook_checkpoint', 'snapshot_cache')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, task_id),
  FOREIGN KEY (workspace_id, task_id)
    REFERENCES channels.publish_tasks (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE channels.post_metrics_history (
  workspace_id text NOT NULL,
  task_id uuid NOT NULL,
  bucket_at timestamptz NOT NULL,
  views_count bigint CHECK (views_count >= 0),
  reach_count bigint CHECK (reach_count >= 0),
  likes_count bigint CHECK (likes_count >= 0),
  comments_count bigint CHECK (comments_count >= 0),
  shares_count bigint CHECK (shares_count >= 0),
  saves_count bigint CHECK (saves_count >= 0),
  captured_at timestamptz NOT NULL,
  source text NOT NULL CHECK (source IN ('platform_api', 'webhook_checkpoint', 'snapshot_cache')),
  PRIMARY KEY (workspace_id, task_id, bucket_at),
  FOREIGN KEY (workspace_id, task_id)
    REFERENCES channels.publish_tasks (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX post_metrics_history_task_bucket_idx
  ON channels.post_metrics_history (workspace_id, task_id, bucket_at DESC);

CREATE TABLE channels.post_comments (
  workspace_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('facebook', 'instagram', 'tiktok', 'x')),
  external_comment_id text NOT NULL,
  parent_external_id text,
  author_external_id text,
  author_handle text,
  author_display_name text,
  author_avatar_url text,
  body_text text NOT NULL DEFAULT '',
  like_count integer NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  reply_count integer NOT NULL DEFAULT 0 CHECK (reply_count >= 0),
  is_hidden boolean NOT NULL DEFAULT false,
  is_pinned boolean NOT NULL DEFAULT false,
  is_liked_by_account boolean NOT NULL DEFAULT false,
  is_own_comment boolean NOT NULL DEFAULT false,
  private_replied_at timestamptz,
  platform_extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  commented_at timestamptz NOT NULL,
  source text NOT NULL CHECK (source IN ('poll', 'webhook', 'local_write')),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, task_id, external_comment_id),
  FOREIGN KEY (workspace_id, task_id)
    REFERENCES channels.publish_tasks (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX post_comments_task_parent_idx
  ON channels.post_comments (workspace_id, task_id, parent_external_id, is_pinned DESC, commented_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE channels.upstream_quota_usage (
  utc_date date NOT NULL,
  scope_key text NOT NULL CHECK (char_length(scope_key) BETWEEN 1 AND 128),
  used_units numeric(12, 4) NOT NULL DEFAULT 0 CHECK (used_units >= 0),
  soft_limit numeric(12, 4) NOT NULL CHECK (soft_limit >= 0),
  paused_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (utc_date, scope_key)
);
`;
