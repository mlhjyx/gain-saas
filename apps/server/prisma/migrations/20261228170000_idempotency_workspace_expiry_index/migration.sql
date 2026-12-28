-- Keep the concurrent index in a standalone migration.
CREATE INDEX CONCURRENTLY "idempotency_record_workspace_id_expires_at_id_idx"
  ON "public"."idempotency_record" ("workspace_id", "expires_at", "id");
