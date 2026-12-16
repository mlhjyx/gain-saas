/**
 * 渠道库 v30：社媒运营草稿箱（channels.publish_drafts + channels.publish_draft_assets）。
 *
 * 设计要点：
 * - 草稿主表含 resource_version 乐观锁，防止多人或双标签页覆盖丢稿；
 * - 草稿素材关联表以同库复合外键引用 publish_assets，禁止级联删素材，删除草稿只解除关联；
 * - 增设反向引用索引与 verified 素材扫描索引，支撑孤立素材延迟安全回收。
 */
export const publishDraftsMigration = String.raw`
CREATE TABLE IF NOT EXISTS channels.publish_drafts (
  workspace_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  created_by text NOT NULL,
  updated_by text NOT NULL,
  idempotency_key text,
  request_hash text,
  common_text text NOT NULL DEFAULT '',
  editor_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  providers text[] NOT NULL DEFAULT '{}'::text[],
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id) REFERENCES channels.workspace_bindings (workspace_id),
  CHECK (jsonb_typeof(editor_state) = 'object')
);

CREATE INDEX IF NOT EXISTS publish_drafts_workspace_updated_idx
  ON channels.publish_drafts (workspace_id, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS publish_drafts_workspace_creator_idx
  ON channels.publish_drafts (workspace_id, created_by, updated_at DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS publish_drafts_workspace_idempotency_uq
  ON channels.publish_drafts (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS channels.publish_draft_assets (
  workspace_id text NOT NULL,
  draft_id uuid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('shared', 'override', 'crop_source')),
  provider text NOT NULL DEFAULT '',
  position integer NOT NULL CHECK (position >= 0 AND position < 100),
  asset_id uuid NOT NULL,
  file_name text,
  ig_cropped boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, draft_id, scope, provider, position),
  CHECK ((scope = 'shared' AND provider = '') OR (scope <> 'shared' AND provider <> '')),
  FOREIGN KEY (workspace_id, draft_id)
    REFERENCES channels.publish_drafts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, asset_id)
    REFERENCES channels.publish_assets (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS publish_draft_assets_asset_idx
  ON channels.publish_draft_assets (workspace_id, asset_id);

CREATE INDEX IF NOT EXISTS publish_assets_verified_orphan_idx
  ON channels.publish_assets (updated_at, workspace_id, id)
  WHERE status = 'verified' AND NOT cleanup_required;
`;
