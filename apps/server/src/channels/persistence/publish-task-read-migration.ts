export const publishTaskReadMigration = String.raw`
CREATE INDEX publish_tasks_workspace_created_idx
  ON channels.publish_tasks (workspace_id, created_at DESC, id DESC);
`;
