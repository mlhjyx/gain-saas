BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF current_user = 'gain_saas_app' THEN
    RAISE EXCEPTION 'CAMPAIGN_PLAN_RECOVERY_MIGRATION_REQUIRES_OWNER';
  END IF;
END $$;

ALTER TABLE "campaign_plan_job" ADD COLUMN "recovery_wait_until" TIMESTAMP(3);

CREATE UNIQUE INDEX "campaign_plan_job_workspace_campaign_job_key"
  ON "campaign_plan_job" ("workspace_id", "campaign_id", "id");

CREATE TABLE "campaign_plan_job_recovery" (
  "workspace_id" UUID NOT NULL,
  "campaign_id" UUID NOT NULL,
  "job_id" UUID NOT NULL,
  "previous_state" "CampaignPlanJobState" NOT NULL,
  "new_state" "CampaignPlanJobState" NOT NULL DEFAULT 'NEEDS_HUMAN',
  "reason" VARCHAR(64) NOT NULL,
  "actor_id" VARCHAR(64) NOT NULL,
  "last_progress_at" TIMESTAMP(3) NOT NULL,
  "detected_at" TIMESTAMP(3) NOT NULL,
  "disposed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "responsible_user_id" UUID,
  "inbox_event_id" VARCHAR(36),
  "inbox_status" "EventProjectionStatus",
  "late_success_at" TIMESTAMP(3),
  "late_success_ack_at" TIMESTAMP(3),
  "late_plan_hash" VARCHAR(64),
  "late_failure_at" TIMESTAMP(3),
  "late_failure_code" VARCHAR(64),
  "late_failure_event_at" TIMESTAMP(3),
  "late_failure_event_code" VARCHAR(64),
  "late_failure_event_id" VARCHAR(36),
  CONSTRAINT "campaign_plan_job_recovery_pkey" PRIMARY KEY ("workspace_id", "campaign_id", "job_id")
);

ALTER TABLE "campaign_plan_job_recovery"
  ADD CONSTRAINT "campaign_plan_job_recovery_job_fkey"
    FOREIGN KEY ("workspace_id", "campaign_id", "job_id")
    REFERENCES "campaign_plan_job" ("workspace_id", "campaign_id", "id")
    ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
ALTER TABLE "campaign_plan_job_recovery" VALIDATE CONSTRAINT "campaign_plan_job_recovery_job_fkey";
CREATE INDEX "campaign_plan_job_recovery_workspace_queue_idx"
  ON "campaign_plan_job_recovery" ("workspace_id", "disposed_at", "job_id");

ALTER TABLE "campaign_plan_job_recovery" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaign_plan_job_recovery" FORCE ROW LEVEL SECURITY;
CREATE POLICY app_workspace_isolation ON "campaign_plan_job_recovery"
  USING ("workspace_id" = public.current_workspace_id())
  WITH CHECK ("workspace_id" = public.current_workspace_id());
REVOKE ALL ON TABLE "campaign_plan_job_recovery" FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "campaign_plan_job_recovery" TO gain_saas_app;
COMMIT;
