/**
 * 渠道库迁移 v28：支持已发帖删除状态（远程删除/手动确认删除）、未提交撤回元数据及发布记录筛选索引。
 * 全部为前向兼容加列与建索引，不破坏现有 status 约束与历史数据。
 */
export const publishTaskDeletionMigration = String.raw`
ALTER TABLE channels.publish_tasks
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by text,
  ADD COLUMN IF NOT EXISTS delete_state text,
  ADD COLUMN IF NOT EXISTS delete_error_code text,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'publish_tasks_delete_state_chk'
       AND conrelid = 'channels.publish_tasks'::regclass
  ) THEN
    ALTER TABLE channels.publish_tasks
      ADD CONSTRAINT publish_tasks_delete_state_chk
      CHECK (delete_state IS NULL OR delete_state IN ('deleting', 'deleted', 'deleted_missing', 'manual_deleted', 'delete_failed'))
      NOT VALID;
    ALTER TABLE channels.publish_tasks VALIDATE CONSTRAINT publish_tasks_delete_state_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'publish_tasks_delete_error_code_chk'
       AND conrelid = 'channels.publish_tasks'::regclass
  ) THEN
    ALTER TABLE channels.publish_tasks
      ADD CONSTRAINT publish_tasks_delete_error_code_chk
      CHECK (delete_error_code IS NULL OR delete_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$')
      NOT VALID;
    ALTER TABLE channels.publish_tasks VALIDATE CONSTRAINT publish_tasks_delete_error_code_chk;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS publish_tasks_workspace_actor_created_idx
  ON channels.publish_tasks (workspace_id, actor_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS publish_tasks_workspace_provider_created_idx
  ON channels.publish_tasks (workspace_id, provider, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS publish_tasks_workspace_status_created_idx
  ON channels.publish_tasks (workspace_id, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS publish_tasks_workspace_deleted_idx
  ON channels.publish_tasks (workspace_id, deleted_at)
  WHERE deleted_at IS NOT NULL;
`;
