CREATE INDEX CONCURRENTLY IF NOT EXISTS "event_inbox_created_cursor_idx"
  ON "event_inbox" ("workspace_id", "projection_status", "created_at", "id");
