BEGIN;
SET LOCAL lock_timeout = '5s';

-- S-150: 成员提交的建档与企业资料修改建议，最终确认归管理员。
CREATE TABLE public."company_onboarding_suggestion" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "company_id" UUID,
  "base_version" INTEGER,
  "kind" VARCHAR(32) NOT NULL,
  "payload" JSONB NOT NULL,
  "note" VARCHAR(500),
  "status" VARCHAR(32) NOT NULL DEFAULT 'PENDING',
  "submitter_user_id" UUID NOT NULL,
  "decided_by_user_id" UUID,
  "decision_note" VARCHAR(500),
  "decided_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "company_onboarding_suggestion_pkey" PRIMARY KEY ("id")
);

-- S-156: 获分配成员发起的联系人查找请求（自动复用已有结果，新增费用需管理员授权）。
CREATE TABLE public."contact_lookup_request" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "lead_id" UUID NOT NULL,
  "canonical_company_id" UUID NOT NULL,
  "company_name" VARCHAR(200),
  "requester_user_id" UUID NOT NULL,
  "requester_membership_id" UUID NOT NULL,
  "action_kind" VARCHAR(32) NOT NULL,
  "note" VARCHAR(500),
  "status" VARCHAR(32) NOT NULL DEFAULT 'PENDING_APPROVAL',
  "reused_count" INTEGER NOT NULL DEFAULT 0,
  "reused_summary" JSONB,
  "requires_paid_execution" BOOLEAN NOT NULL DEFAULT false,
  "decided_by_user_id" UUID,
  "decision_note" VARCHAR(500),
  "decided_at" TIMESTAMPTZ,
  "executed_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "contact_lookup_request_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "co_onboard_sug_ws_status_at_idx"
  ON public."company_onboarding_suggestion"("workspace_id", "status", "created_at");
CREATE INDEX "co_onboard_sug_ws_company_idx"
  ON public."company_onboarding_suggestion"("workspace_id", "company_id", "status");
CREATE INDEX "co_onboard_sug_ws_submitter_idx"
  ON public."company_onboarding_suggestion"("workspace_id", "submitter_user_id", "created_at");

CREATE INDEX "contact_lookup_ws_lead_at_idx"
  ON public."contact_lookup_request"("workspace_id", "lead_id", "created_at");
CREATE INDEX "contact_lookup_ws_status_at_idx"
  ON public."contact_lookup_request"("workspace_id", "status", "created_at");
CREATE INDEX "contact_lookup_ws_req_at_idx"
  ON public."contact_lookup_request"("workspace_id", "requester_user_id", "created_at");

ALTER TABLE public."company_onboarding_suggestion"
  ADD CONSTRAINT "company_onboarding_suggestion_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES public."workspace"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE public."contact_lookup_request"
  ADD CONSTRAINT "contact_lookup_request_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES public."workspace"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE public."company_onboarding_suggestion"
  ADD CONSTRAINT "company_onboarding_suggestion_shape"
  CHECK (
    "kind" IN ('onboarding', 'profile_update')
    AND "status" IN ('PENDING', 'APPLYING', 'APPROVED', 'REJECTED')
    AND ("base_version" IS NULL OR "base_version" > 0)
  ) NOT VALID;

ALTER TABLE public."contact_lookup_request"
  ADD CONSTRAINT "contact_lookup_request_shape"
  CHECK (
    "action_kind" IN ('discover', 'enrich', 'verify')
    AND "status" IN ('REUSED_EXISTING', 'PENDING_APPROVAL', 'EXECUTING', 'APPROVED', 'EXECUTED', 'EXECUTION_UNCERTAIN', 'VERIFIED_CLOSED', 'REJECTED')
    AND "reused_count" >= 0
  ) NOT VALID;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['company_onboarding_suggestion', 'contact_lookup_request']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, gain_saas_app', tbl);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO gain_saas_app', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO gain_saas_app
        USING (workspace_id = nullif(current_setting(''app.current_workspace_id'', true), '''')::uuid)
        WITH CHECK (workspace_id = nullif(current_setting(''app.current_workspace_id'', true), '''')::uuid)',
      tbl || '_tenant_isolation', tbl
    );
  END LOOP;
END $$;

-- 管理员为跟进档案指派负责人时需要更新 owner_membership_id / updated_at。
GRANT UPDATE (owner_membership_id, updated_at) ON public.followup_engagement TO gain_saas_app;

COMMIT;
