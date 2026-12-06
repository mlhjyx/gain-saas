BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF current_user = 'gain_saas_app' THEN
    RAISE EXCEPTION 'EVENT_QUARANTINE_REPLAY_MIGRATION_REQUIRES_OWNER';
  END IF;
END $$;

-- Replay generation, quarantine time and payload format. Legacy rows keep generation 0,
-- an unknown quarantine time and no payload format.
ALTER TABLE "event_inbox"
  ADD COLUMN "projection_generation" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "projection_quarantined_at" TIMESTAMP(3),
  ADD COLUMN "payload_format" SMALLINT;

ALTER TABLE "event_inbox" ADD CONSTRAINT "event_inbox_projection_generation_check"
  CHECK ("projection_generation" >= 0) NOT VALID;

-- Format 1 rows hold an object payload. A redaction placeholder may carry only a controlled
-- reason and an optional deletion request ID. A pending DiscoveryRunCompleted row must carry a
-- terminal status and a run reference, matching the consumer parser.
ALTER TABLE "event_inbox" ADD CONSTRAINT "event_inbox_payload_format_check" CHECK ((
  "payload_format" IS NULL OR (
    "payload_format" = 1
    AND jsonb_typeof("payload") = 'object'
    AND (NOT ("payload" @> '{"redacted": true}'::jsonb) OR (
      "payload" - ARRAY['redacted', 'reason', 'deletionRequestId'] = '{}'::jsonb
      AND jsonb_typeof("payload"->'reason') = 'string'
      AND "payload"->>'reason' IN (
        'GDPR_ART17', 'INVALID_EVENT_TYPE', 'INVALID_OCCURRED_AT', 'UNSUPPORTED_SCHEMA_VERSION',
        'INVALID_PAYLOAD', 'INVALID_DISCOVERY_COMPLETION', 'INVALID_QUALIFIED_CONTACT_REFRESH',
        'INVALID_QUALIFIED_LEAD')
      AND (NOT ("payload" ? 'deletionRequestId') OR jsonb_typeof("payload"->'deletionRequestId') = 'string')
    ))
    AND (
      "projection_status" IS DISTINCT FROM 'PENDING'
      OR "type" <> 'DiscoveryRunCompleted'
      OR "payload" @> '{"redacted": true}'::jsonb
      OR (
        jsonb_typeof("payload"->'status') = 'string'
        AND "payload"->>'status' IN ('DONE', 'PARTIAL', 'FAILED', 'CANCELLED')
        AND (CASE
          WHEN jsonb_typeof("payload"->'run_id') = 'string' AND "payload"->>'run_id' <> '' THEN "payload"->>'run_id'
          WHEN jsonb_typeof("payload"->'runId') = 'string' AND "payload"->>'runId' <> '' THEN "payload"->>'runId'
          ELSE "aggregate_id"
        END) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      )
    )
  )
) IS TRUE) NOT VALID;

CREATE UNIQUE INDEX "event_inbox_workspace_id_event_id_key" ON "event_inbox" ("workspace_id", "event_id");
CREATE INDEX "event_inbox_quarantine_idx" ON "event_inbox" ("workspace_id", "projection_quarantined_at", "id")
  WHERE "projection_status" = 'QUARANTINED';

-- One row per operator replay request, including bounded receipts for rejected requests.
CREATE TABLE "event_replay_operation" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "event_id" TEXT NOT NULL,
  "operation_key" UUID NOT NULL,
  "request_sha256" VARCHAR(64) NOT NULL,
  "requested_by" UUID NOT NULL,
  "reason" VARCHAR(32) NOT NULL,
  "ticket_ref" VARCHAR(64) NOT NULL,
  "repair_version" VARCHAR(32) NOT NULL,
  "expected_generation" INTEGER NOT NULL,
  "from_generation" INTEGER NOT NULL,
  "to_generation" INTEGER,
  "previous_status" "EventProjectionStatus",
  "previous_attempts" INTEGER NOT NULL,
  "previous_error" VARCHAR(64),
  "status" VARCHAR(16) NOT NULL,
  "result_code" VARCHAR(64),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "audit_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMP(3),
  CONSTRAINT "event_replay_operation_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "event_replay_operation" ADD CONSTRAINT "event_replay_operation_event_fkey"
  FOREIGN KEY ("workspace_id", "event_id") REFERENCES "event_inbox" ("workspace_id", "event_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;

ALTER TABLE "event_replay_operation" ADD CONSTRAINT "event_replay_operation_shape" CHECK ((
  "status" IN ('QUEUED', 'SUCCEEDED', 'FAILED', 'REJECTED', 'ALREADY_APPLIED')
  AND "reason" IN ('DEPENDENCY_FIXED', 'PARSER_RELEASED', 'TRANSIENT_FAILURE')
  AND "repair_version" IN ('passthrough-v1')
  AND "ticket_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._#-]{1,63}$'
  AND "request_sha256" ~ '^[0-9a-f]{64}$'
  AND "expected_generation" >= 0 AND "from_generation" >= 0 AND "previous_attempts" >= 0 AND "attempts" >= 0
  AND ("previous_error" IS NULL OR "previous_error" ~ '^[A-Z][A-Z0-9_]{0,63}$')
  AND ("result_code" IS NULL OR "result_code" ~ '^[A-Z][A-Z0-9_]{0,63}$')
  AND (("status" IN ('QUEUED', 'SUCCEEDED', 'FAILED')) = ("to_generation" IS NOT NULL))
  AND ("to_generation" IS NULL OR "to_generation" = "from_generation" + 1)
  AND (("status" = 'QUEUED') = ("completed_at" IS NULL))
  AND ("status" NOT IN ('FAILED', 'REJECTED') OR "result_code" IS NOT NULL)
  AND ("status" <> 'QUEUED' OR "audit_id" IS NOT NULL)
) IS TRUE) NOT VALID;

CREATE UNIQUE INDEX "event_replay_operation_workspace_key" ON "event_replay_operation" ("workspace_id", "operation_key");
-- At most one accepted operation per event generation.
CREATE UNIQUE INDEX "event_replay_operation_generation_key" ON "event_replay_operation" ("workspace_id", "event_id", "to_generation")
  WHERE "to_generation" IS NOT NULL;
CREATE INDEX "event_replay_operation_event_idx" ON "event_replay_operation" ("workspace_id", "event_id", "created_at");

ALTER TABLE "event_replay_operation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "event_replay_operation" FORCE ROW LEVEL SECURITY;
CREATE POLICY app_workspace_isolation ON "event_replay_operation"
  USING ("workspace_id" = public.current_workspace_id())
  WITH CHECK ("workspace_id" = public.current_workspace_id());
REVOKE ALL ON TABLE "event_replay_operation" FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, DELETE ON TABLE "event_replay_operation" TO gain_saas_app;
GRANT UPDATE ("status", "result_code", "attempts", "completed_at") ON TABLE "event_replay_operation" TO gain_saas_app;
COMMIT;
