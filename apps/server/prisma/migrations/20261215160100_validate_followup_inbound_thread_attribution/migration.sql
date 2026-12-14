BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public."followup_thread_attribution" VALIDATE CONSTRAINT "followup_thread_attribution_workspace_id_fkey";
ALTER TABLE public."followup_thread_attribution" VALIDATE CONSTRAINT "followup_thread_attribution_thread_fkey";
ALTER TABLE public."followup_thread_attribution" VALIDATE CONSTRAINT "followup_thread_attribution_qualified_lead_fkey";
ALTER TABLE public."followup_thread_attribution" VALIDATE CONSTRAINT "followup_thread_attribution_purchase_buyer_fkey";
ALTER TABLE public."followup_thread_attribution" VALIDATE CONSTRAINT "followup_thread_attribution_shape";

COMMIT;
