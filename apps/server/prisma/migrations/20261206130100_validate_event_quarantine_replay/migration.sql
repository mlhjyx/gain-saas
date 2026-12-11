BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE "event_inbox" VALIDATE CONSTRAINT "event_inbox_projection_generation_check";
ALTER TABLE "event_inbox" VALIDATE CONSTRAINT "event_inbox_payload_format_check";
ALTER TABLE "event_replay_operation" VALIDATE CONSTRAINT "event_replay_operation_event_fkey";
ALTER TABLE "event_replay_operation" VALIDATE CONSTRAINT "event_replay_operation_shape";
COMMIT;
