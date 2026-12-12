BEGIN;
SET LOCAL lock_timeout = '5s';
-- CreateTable
CREATE TABLE "purchase_mode" (
    "workspace_id" UUID NOT NULL,
    "seller_company_id" UUID NOT NULL,
    "mode" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "purchase_mode_pkey" PRIMARY KEY ("workspace_id")
);

-- CreateTable
CREATE TABLE "purchase_buyer" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "seller_company_id" UUID NOT NULL,
    "canonical_id" UUID,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_buyer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_project" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "seller_company_id" UUID NOT NULL,
    "buyer_id" UUID,
    "owner_membership_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "title" TEXT NOT NULL,
    "products" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "participants" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "next_step" TEXT NOT NULL DEFAULT '',
    "transaction_ref" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "purchase_project_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_source" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "seller_company_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "digest" CHAR(64) NOT NULL,
    "summary" TEXT NOT NULL,
    "delivery_id" UUID,
    "thread_id" UUID,
    "occurred_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_source_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_link" (
    "workspace_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "source_id" UUID NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "purchase_link_pkey" PRIMARY KEY ("workspace_id","project_id","source_id")
);

-- CreateTable
CREATE TABLE "purchase_event" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID,
    "source_id" UUID,
    "command_id" UUID NOT NULL,
    "digest" CHAR(64) NOT NULL,
    "actor_id" UUID,
    "kind" TEXT NOT NULL,
    "version" INTEGER,
    "occurred_at" TIMESTAMPTZ NOT NULL,
    "recorded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "detail" JSONB NOT NULL,

    CONSTRAINT "purchase_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "content_evidence_draft" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "text_hash" CHAR(64) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "action_key" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "content_evidence_draft_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "purchase_mode_workspace_id_seller_company_id_key" ON "purchase_mode"("workspace_id", "seller_company_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_buyer_workspace_id_id_key" ON "purchase_buyer"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_buyer_workspace_id_canonical_id_key" ON "purchase_buyer"("workspace_id", "canonical_id");

-- CreateIndex
CREATE INDEX "purchase_project_workspace_id_owner_membership_id_state_idx" ON "purchase_project"("workspace_id", "owner_membership_id", "state");

-- CreateIndex
CREATE INDEX "purchase_project_workspace_id_buyer_id_idx" ON "purchase_project"("workspace_id", "buyer_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_project_workspace_id_id_key" ON "purchase_project"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_project_workspace_id_transaction_ref_key" ON "purchase_project"("workspace_id", "transaction_ref");

-- CreateIndex
CREATE INDEX "purchase_source_workspace_id_thread_id_idx" ON "purchase_source"("workspace_id", "thread_id");

-- CreateIndex
CREATE INDEX "purchase_source_workspace_id_delivery_id_idx" ON "purchase_source"("workspace_id", "delivery_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_source_workspace_id_id_key" ON "purchase_source"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_origin_revision_key" ON "purchase_source"("workspace_id", "origin", "kind", "account", "external_id", "revision");

-- CreateIndex
CREATE INDEX "purchase_link_workspace_id_source_id_active_idx" ON "purchase_link"("workspace_id", "source_id", "active");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_event_workspace_id_command_id_key" ON "purchase_event"("workspace_id", "command_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_event_workspace_id_project_id_version_key" ON "purchase_event"("workspace_id", "project_id", "version");

-- CreateIndex
CREATE INDEX "content_evidence_draft_workspace_id_purpose_text_hash_idx" ON "content_evidence_draft"("workspace_id", "purpose", "text_hash");

-- CreateIndex
CREATE INDEX "content_evidence_draft_workspace_id_action_key_idx" ON "content_evidence_draft"("workspace_id", "action_key");

-- AddForeignKey
ALTER TABLE "purchase_mode" ADD CONSTRAINT "purchase_mode_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_buyer" ADD CONSTRAINT "purchase_buyer_workspace_id_seller_company_id_fkey" FOREIGN KEY ("workspace_id", "seller_company_id") REFERENCES "purchase_mode"("workspace_id", "seller_company_id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_project" ADD CONSTRAINT "purchase_project_workspace_id_seller_company_id_fkey" FOREIGN KEY ("workspace_id", "seller_company_id") REFERENCES "purchase_mode"("workspace_id", "seller_company_id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_project" ADD CONSTRAINT "purchase_project_workspace_id_owner_membership_id_fkey" FOREIGN KEY ("workspace_id", "owner_membership_id") REFERENCES "membership"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_project" ADD CONSTRAINT "purchase_project_workspace_id_buyer_id_fkey" FOREIGN KEY ("workspace_id", "buyer_id") REFERENCES "purchase_buyer"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_source" ADD CONSTRAINT "purchase_source_workspace_id_seller_company_id_fkey" FOREIGN KEY ("workspace_id", "seller_company_id") REFERENCES "purchase_mode"("workspace_id", "seller_company_id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_source" ADD CONSTRAINT "purchase_source_workspace_id_delivery_id_fkey" FOREIGN KEY ("workspace_id", "delivery_id") REFERENCES "followup_delivery"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_link" ADD CONSTRAINT "purchase_link_workspace_id_project_id_fkey" FOREIGN KEY ("workspace_id", "project_id") REFERENCES "purchase_project"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_link" ADD CONSTRAINT "purchase_link_workspace_id_source_id_fkey" FOREIGN KEY ("workspace_id", "source_id") REFERENCES "purchase_source"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_event" ADD CONSTRAINT "purchase_event_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "purchase_mode"("workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_event" ADD CONSTRAINT "purchase_event_workspace_id_project_id_fkey" FOREIGN KEY ("workspace_id", "project_id") REFERENCES "purchase_project"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "purchase_event" ADD CONSTRAINT "purchase_event_workspace_id_source_id_fkey" FOREIGN KEY ("workspace_id", "source_id") REFERENCES "purchase_source"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "content_evidence_draft" ADD CONSTRAINT "content_evidence_draft_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE "purchase_mode" ADD CONSTRAINT "purchase_mode_shape" CHECK (mode IN ('active','paused')) NOT VALID;
ALTER TABLE "purchase_project" ADD CONSTRAINT "purchase_project_shape" CHECK (state IN ('pending','review','accepted','quoted','won','lost') AND version > 0 AND (state NOT IN ('accepted','quoted','won','lost') OR buyer_id IS NOT NULL)) NOT VALID;
ALTER TABLE "purchase_source" ADD CONSTRAINT "purchase_source_shape" CHECK (revision > 0 AND origin IN ('manual','delivery','mail','form','chat') AND kind IN ('delivery','site','email','whatsapp','fair','manual') AND (kind='delivery') = (delivery_id IS NOT NULL) AND (origin='delivery') = (kind='delivery')) NOT VALID;
ALTER TABLE "purchase_event" ADD CONSTRAINT "purchase_event_shape" CHECK ((project_id IS NULL) = (version IS NULL) AND (version IS NULL OR version > 0)) NOT VALID;
ALTER TABLE "content_evidence_draft" ADD CONSTRAINT "content_evidence_draft_shape" CHECK (purpose IN ('email','whatsapp','social','site') AND text_hash ~ '^[0-9a-f]{64}$') NOT VALID;

-- Only a confirmed workspace purge may remove original receipts.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['purchase_mode','purchase_buyer','purchase_project','purchase_source',
                              'purchase_link','purchase_event','content_evidence_draft']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, gain_saas_app',tbl);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.%I TO gain_saas_app',tbl);
    EXECUTE format('CREATE POLICY tenant_read ON public.%I FOR SELECT TO gain_saas_app
      USING (workspace_id = nullif(current_setting(''app.current_workspace_id'',true),'''')::uuid)',tbl);
    EXECUTE format('CREATE POLICY tenant_insert ON public.%I FOR INSERT TO gain_saas_app
      WITH CHECK (workspace_id = nullif(current_setting(''app.current_workspace_id'',true),'''')::uuid)',tbl);
    EXECUTE format('CREATE POLICY tenant_update ON public.%I FOR UPDATE TO gain_saas_app
      USING (workspace_id = nullif(current_setting(''app.current_workspace_id'',true),'''')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting(''app.current_workspace_id'',true),'''')::uuid)',tbl);
    EXECUTE format('CREATE POLICY tenant_purge ON public.%I FOR DELETE TO gain_saas_app
      USING (workspace_id = nullif(current_setting(''app.current_workspace_id'',true),'''')::uuid
        AND EXISTS (SELECT 1 FROM public.workspace w WHERE w.id = workspace_id
          AND w.status = ''ARCHIVED'' AND w.status_note = ''PURGED''))',tbl);
  END LOOP;
END $$;
GRANT UPDATE (mode,updated_at) ON public.purchase_mode TO gain_saas_app;
GRANT UPDATE (buyer_id,owner_membership_id,version,state,title,products,participants,next_step,transaction_ref,updated_at)
  ON public.purchase_project TO gain_saas_app;
GRANT UPDATE (active) ON public.purchase_link TO gain_saas_app;
GRANT UPDATE (action_key) ON public.content_evidence_draft TO gain_saas_app;

-- Keep even older binaries from creating a parallel opportunity after cutover.
CREATE FUNCTION public.guard_legacy_purchase_write() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('qualified-contact-projection'), hashtext(NEW.workspace_id::text));
  IF EXISTS (SELECT 1 FROM public.purchase_mode WHERE workspace_id=NEW.workspace_id) THEN
    RAISE EXCEPTION 'PURCHASE_LEGACY_READ_ONLY' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER qgo_legacy_guard BEFORE INSERT OR UPDATE ON public.qgo
  FOR EACH ROW EXECUTE FUNCTION public.guard_legacy_purchase_write();
CREATE TRIGGER sao_legacy_guard BEFORE INSERT OR UPDATE ON public.sao
  FOR EACH ROW EXECUTE FUNCTION public.guard_legacy_purchase_write();
CREATE TRIGGER outcome_legacy_guard BEFORE INSERT ON public.opportunity_outcome
  FOR EACH ROW EXECUTE FUNCTION public.guard_legacy_purchase_write();
COMMIT;
