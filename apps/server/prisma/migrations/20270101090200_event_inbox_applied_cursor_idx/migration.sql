CREATE INDEX CONCURRENTLY IF NOT EXISTS "event_inbox_applied_cursor_idx"
  ON "event_inbox" ("workspace_id", "projection_status", "projection_applied_at", "id");
