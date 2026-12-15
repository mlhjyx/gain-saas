BEGIN;
SET LOCAL lock_timeout = '5s';

-- B3-3: 纯入站/待认领多轮会话归属记录（区分站外首次来询、疑似外发回信、未匹配退信与历史待认领，不虚构来源与引擎采纳，支持销售纠偏并留审计）。
CREATE TABLE public."followup_thread_attribution" (
  "thread_id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "origin_kind" VARCHAR(32) NOT NULL DEFAULT 'offsite_first_inquiry',
  "target_kind" VARCHAR(32) NOT NULL DEFAULT 'unassigned',
  "qualified_lead_id" UUID,
  "lead_id" UUID,
  "buyer_company_id" UUID,
  "purchase_buyer_id" UUID,
  "customer_label" VARCHAR(200),
  "sender_address_key" TEXT,
  "from_address_key" TEXT,
  "is_shared_sender" BOOLEAN NOT NULL DEFAULT false,
  "encrypted_meta" TEXT,
  "assigned_via" VARCHAR(32) NOT NULL DEFAULT 'auto_inbound',
  "inherited_from_thread_id" UUID,
  "version" INTEGER NOT NULL DEFAULT 1,
  "assigned_by_user_id" UUID,
  "assigned_at" TIMESTAMPTZ,
  "last_reason" VARCHAR(500),
  "last_message_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "followup_thread_attribution_pkey" PRIMARY KEY ("workspace_id", "thread_id")
);

CREATE INDEX "followup_thread_attr_ws_activity_idx"
  ON public."followup_thread_attribution"("workspace_id", "last_message_at" DESC, "thread_id" DESC);
CREATE INDEX "followup_thread_attr_ws_updated_idx"
  ON public."followup_thread_attribution"("workspace_id", "updated_at" DESC, "thread_id");
CREATE INDEX "followup_thread_attr_ws_sender_idx"
  ON public."followup_thread_attribution"("workspace_id", "sender_address_key");
CREATE INDEX "followup_thread_attr_ws_from_idx"
  ON public."followup_thread_attribution"("workspace_id", "from_address_key");
CREATE INDEX "followup_thread_attr_ws_lead_idx"
  ON public."followup_thread_attribution"("workspace_id", "lead_id");
CREATE INDEX "followup_thread_attr_ws_buyer_idx"
  ON public."followup_thread_attribution"("workspace_id", "purchase_buyer_id");

ALTER TABLE public."followup_thread_attribution"
  ADD CONSTRAINT "followup_thread_attribution_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES public."workspace"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE public."followup_thread_attribution"
  ADD CONSTRAINT "followup_thread_attribution_thread_fkey"
  FOREIGN KEY ("workspace_id", "thread_id") REFERENCES public."followup_thread"("workspace_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;

ALTER TABLE public."followup_thread_attribution"
  ADD CONSTRAINT "followup_thread_attribution_qualified_lead_fkey"
  FOREIGN KEY ("workspace_id", "qualified_lead_id") REFERENCES public."qualified_lead"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE public."followup_thread_attribution"
  ADD CONSTRAINT "followup_thread_attribution_purchase_buyer_fkey"
  FOREIGN KEY ("workspace_id", "purchase_buyer_id") REFERENCES public."purchase_buyer"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE public."followup_thread_attribution"
  ADD CONSTRAINT "followup_thread_attribution_shape"
  CHECK (
    "origin_kind" IN ('offsite_first_inquiry', 'possible_outbound_reply', 'unmatched_bounce', 'unmatched_complaint', 'legacy_pending')
    AND "target_kind" IN ('unassigned', 'qualified_lead', 'purchase_buyer', 'offsite_customer')
    AND "assigned_via" IN ('auto_inbound', 'inherited_sender', 'sales_manual')
    AND "version" > 0
    AND ("encrypted_meta" IS NULL OR "encrypted_meta" LIKE 'enc:v2:%')
    AND (
      ("target_kind" = 'unassigned' AND "qualified_lead_id" IS NULL AND "lead_id" IS NULL AND "buyer_company_id" IS NULL AND "purchase_buyer_id" IS NULL AND "customer_label" IS NULL)
      OR ("target_kind" = 'qualified_lead' AND "qualified_lead_id" IS NOT NULL AND "lead_id" IS NOT NULL AND "purchase_buyer_id" IS NULL AND "customer_label" IS NOT NULL)
      OR ("target_kind" = 'purchase_buyer' AND "purchase_buyer_id" IS NOT NULL AND "qualified_lead_id" IS NULL AND "lead_id" IS NULL AND "customer_label" IS NOT NULL)
      OR ("target_kind" = 'offsite_customer' AND "qualified_lead_id" IS NULL AND "lead_id" IS NULL AND "buyer_company_id" IS NULL AND "purchase_buyer_id" IS NULL AND "customer_label" IS NOT NULL)
    )
  ) NOT VALID;

ALTER TABLE public."followup_thread_attribution" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."followup_thread_attribution" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."followup_thread_attribution" FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public."followup_thread_attribution" TO gain_saas_app;
CREATE POLICY "followup_thread_attribution_tenant_isolation"
  ON public."followup_thread_attribution"
  FOR ALL TO gain_saas_app
  USING ("workspace_id" = nullif(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = nullif(current_setting('app.current_workspace_id', true), '')::uuid);

COMMIT;
