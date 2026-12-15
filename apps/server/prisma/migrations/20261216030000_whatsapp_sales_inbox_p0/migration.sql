BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "purchase_quote_version" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "quote_id" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "project_id" UUID NOT NULL,
  "seller_company_id" UUID NOT NULL,
  "buyer_id" UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "channel_account_id" UUID,
  "recipient_binding_hash" CHAR(64) NOT NULL,
  "model_or_offering_refs" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "quantity_terms" JSONB NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "price_terms" JSONB NOT NULL,
  "incoterm" TEXT NOT NULL,
  "named_place" TEXT NOT NULL,
  "lead_time_terms" JSONB NOT NULL,
  "payment_terms" TEXT NOT NULL,
  "valid_until" TIMESTAMPTZ NOT NULL,
  "special_discount" BOOLEAN NOT NULL DEFAULT false,
  "special_discount_reason" TEXT,
  "pending_fields" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "rendered_summary" TEXT NOT NULL DEFAULT '',
  "terms_digest" CHAR(64) NOT NULL,
  "attachment_manifest_digest" CHAR(64) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "superseded_by_id" UUID,
  "created_by_membership_id" UUID NOT NULL,
  "confirmed_by_membership_id" UUID,
  "confirmed_at" TIMESTAMPTZ,
  "approved_by_membership_id" UUID,
  "approved_at" TIMESTAMPTZ,
  "revoked_by_membership_id" UUID,
  "revoked_at" TIMESTAMPTZ,
  "revoke_reason" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "purchase_quote_version_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_quote_attachment" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "quote_version_id" UUID NOT NULL,
  "ordinal" INTEGER NOT NULL,
  "original_filename" TEXT NOT NULL,
  "verified_mime_type" TEXT NOT NULL,
  "byte_length" INTEGER NOT NULL,
  "sha256" CHAR(64) NOT NULL,
  "content_ciphertext" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "purchase_quote_attachment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_quote_dispatch" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "quote_version_id" UUID NOT NULL,
  "actor_membership_id" UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "channel_account_id" UUID,
  "connection_generation" BIGINT,
  "recipient_binding_hash" CHAR(64) NOT NULL,
  "actual_body_hash" CHAR(64) NOT NULL,
  "attachment_manifest_hash" CHAR(64) NOT NULL,
  "evidence_draft_id" UUID,
  "idempotency_key" TEXT NOT NULL,
  "request_digest" CHAR(64) NOT NULL,
  "channel_command_id" UUID,
  "state" TEXT NOT NULL DEFAULT 'prepared',
  "delivery_items_json" JSONB,
  "last_failure_code" TEXT,
  "last_observed_at" TIMESTAMPTZ,
  "device_submitted_at" TIMESTAMPTZ,
  "customer_confirmed_at" TIMESTAMPTZ,
  "purchase_event_id" UUID,
  "external_channel_note" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "purchase_quote_dispatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "chat_personal_reminder" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "membership_id" UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "message_id" UUID,
  "message_excerpt" TEXT,
  "project_id" UUID,
  "quote_version_id" UUID,
  "due_at" TIMESTAMPTZ NOT NULL,
  "time_zone" TEXT NOT NULL,
  "note" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'open',
  "completed_at" TIMESTAMPTZ,
  "version" INTEGER NOT NULL DEFAULT 1,
  "command_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "chat_personal_reminder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "purchase_quote_version_workspace_id_id_key" ON "purchase_quote_version"("workspace_id", "id");
CREATE UNIQUE INDEX "purchase_quote_version_workspace_id_quote_id_revision_key" ON "purchase_quote_version"("workspace_id", "quote_id", "revision");
CREATE INDEX "purchase_quote_version_workspace_id_project_id_created_at_idx" ON "purchase_quote_version"("workspace_id", "project_id", "created_at");
CREATE INDEX "purchase_quote_version_workspace_id_conversation_id_created_idx" ON "purchase_quote_version"("workspace_id", "conversation_id", "created_at");
CREATE INDEX "purchase_quote_version_workspace_id_status_valid_until_idx" ON "purchase_quote_version"("workspace_id", "status", "valid_until");

CREATE UNIQUE INDEX "purchase_quote_attachment_workspace_id_quote_version_id_ord_key" ON "purchase_quote_attachment"("workspace_id", "quote_version_id", "ordinal");
CREATE INDEX "purchase_quote_attachment_workspace_id_quote_version_id_idx" ON "purchase_quote_attachment"("workspace_id", "quote_version_id");

CREATE UNIQUE INDEX "purchase_quote_dispatch_workspace_id_idempotency_key_key" ON "purchase_quote_dispatch"("workspace_id", "idempotency_key");
CREATE UNIQUE INDEX "purchase_quote_dispatch_workspace_id_channel_command_id_key" ON "purchase_quote_dispatch"("workspace_id", "channel_command_id") WHERE "channel_command_id" IS NOT NULL;
CREATE INDEX "purchase_quote_dispatch_workspace_id_quote_version_id_creat_idx" ON "purchase_quote_dispatch"("workspace_id", "quote_version_id", "created_at");
CREATE INDEX "purchase_quote_dispatch_workspace_id_conversation_id_create_idx" ON "purchase_quote_dispatch"("workspace_id", "conversation_id", "created_at");

CREATE UNIQUE INDEX "chat_personal_reminder_workspace_id_membership_id_command_i_key" ON "chat_personal_reminder"("workspace_id", "membership_id", "command_id");
CREATE INDEX "chat_personal_reminder_workspace_id_membership_id_status_du_idx" ON "chat_personal_reminder"("workspace_id", "membership_id", "status", "due_at");
CREATE INDEX "chat_personal_reminder_workspace_id_membership_id_conversat_idx" ON "chat_personal_reminder"("workspace_id", "membership_id", "conversation_id");

-- Foreign Keys (NOT VALID, validated in follow-up migration)
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "purchase_mode"("workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_workspace_id_project_id_fkey"
  FOREIGN KEY ("workspace_id", "project_id") REFERENCES "purchase_project"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_workspace_id_seller_buyer_fkey"
  FOREIGN KEY ("workspace_id", "seller_company_id", "buyer_id") REFERENCES "purchase_buyer"("workspace_id", "seller_company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_workspace_id_created_by_fkey"
  FOREIGN KEY ("workspace_id", "created_by_membership_id") REFERENCES "membership"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_workspace_id_confirmed_by_fkey"
  FOREIGN KEY ("workspace_id", "confirmed_by_membership_id") REFERENCES "membership"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_workspace_id_approved_by_fkey"
  FOREIGN KEY ("workspace_id", "approved_by_membership_id") REFERENCES "membership"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_workspace_id_revoked_by_fkey"
  FOREIGN KEY ("workspace_id", "revoked_by_membership_id") REFERENCES "membership"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE "purchase_quote_attachment" ADD CONSTRAINT "purchase_quote_attachment_workspace_id_quote_version_id_fkey"
  FOREIGN KEY ("workspace_id", "quote_version_id") REFERENCES "purchase_quote_version"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE "purchase_quote_dispatch" ADD CONSTRAINT "purchase_quote_dispatch_workspace_id_quote_version_id_fkey"
  FOREIGN KEY ("workspace_id", "quote_version_id") REFERENCES "purchase_quote_version"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_quote_dispatch" ADD CONSTRAINT "purchase_quote_dispatch_workspace_id_actor_membership_id_fkey"
  FOREIGN KEY ("workspace_id", "actor_membership_id") REFERENCES "membership"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE "chat_personal_reminder" ADD CONSTRAINT "chat_personal_reminder_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "chat_personal_reminder" ADD CONSTRAINT "chat_personal_reminder_workspace_id_membership_id_fkey"
  FOREIGN KEY ("workspace_id", "membership_id") REFERENCES "membership"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "chat_personal_reminder" ADD CONSTRAINT "chat_personal_reminder_workspace_id_project_id_fkey"
  FOREIGN KEY ("workspace_id", "project_id") REFERENCES "purchase_project"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "chat_personal_reminder" ADD CONSTRAINT "chat_personal_reminder_workspace_id_quote_version_id_fkey"
  FOREIGN KEY ("workspace_id", "quote_version_id") REFERENCES "purchase_quote_version"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- Shape CHECK constraints (NOT VALID, validated in follow-up migration)
ALTER TABLE "purchase_quote_version" ADD CONSTRAINT "purchase_quote_version_shape"
  CHECK (
    revision > 0
    AND currency ~ '^[A-Z]{3}$'
    AND recipient_binding_hash ~ '^[0-9a-f]{64}$'
    AND terms_digest ~ '^[0-9a-f]{64}$'
    AND attachment_manifest_digest ~ '^[0-9a-f]{64}$'
    AND status IN ('draft', 'confirmed', 'pending_approval', 'approved', 'superseded', 'revoked')
    AND (NOT special_discount OR status <> 'confirmed')
    AND (status <> 'approved' OR (approved_by_membership_id IS NOT NULL AND approved_at IS NOT NULL))
    AND (status <> 'revoked' OR revoked_at IS NOT NULL)
  ) NOT VALID;

ALTER TABLE "purchase_quote_attachment" ADD CONSTRAINT "purchase_quote_attachment_shape"
  CHECK (
    ordinal >= 0 AND ordinal < 3
    AND byte_length > 0 AND byte_length <= 10485760
    AND sha256 ~ '^[0-9a-f]{64}$'
  ) NOT VALID;

ALTER TABLE "purchase_quote_dispatch" ADD CONSTRAINT "purchase_quote_dispatch_shape"
  CHECK (
    ((state = 'external_recorded' AND connection_generation IS NULL)
      OR (state <> 'external_recorded' AND connection_generation IS NOT NULL AND connection_generation > 0 AND channel_account_id IS NOT NULL))
    AND recipient_binding_hash ~ '^[0-9a-f]{64}$'
    AND actual_body_hash ~ '^[0-9a-f]{64}$'
    AND attachment_manifest_hash ~ '^[0-9a-f]{64}$'
    AND request_digest ~ '^[0-9a-f]{64}$'
    AND state IN ('prepared', 'accepted', 'device_submitted', 'partial', 'unknown', 'action_required', 'failed', 'external_recorded')
  ) NOT VALID;

ALTER TABLE "chat_personal_reminder" ADD CONSTRAINT "chat_personal_reminder_shape"
  CHECK (
    version > 0
    AND status IN ('open', 'done', 'cancelled')
    AND char_length(trim(note)) > 0
    AND char_length(trim(time_zone)) > 0
  ) NOT VALID;

-- Enforce quote version project/seller/buyer consistency at DB layer.
CREATE FUNCTION public.purchase_check_quote_version_project() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.purchase_project p
    WHERE p.workspace_id = NEW.workspace_id
      AND p.id = NEW.project_id
      AND p.seller_company_id = NEW.seller_company_id
      AND p.buyer_id = NEW.buyer_id
  ) THEN
    RAISE EXCEPTION 'purchase quote project buyer seller mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- Enforce quote version project/seller/buyer consistency on INSERT (columns are immutable for gain_saas_app,
-- allowing later revoke/supersede lifecycle updates even if project buyer is subsequently corrected).
CREATE TRIGGER purchase_quote_version_project_check
  BEFORE INSERT ON public.purchase_quote_version
  FOR EACH ROW EXECUTE FUNCTION public.purchase_check_quote_version_project();

-- RLS and low-privilege role grants (matching existing purchase tables)
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'purchase_quote_version',
    'purchase_quote_attachment',
    'purchase_quote_dispatch',
    'chat_personal_reminder'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, gain_saas_app', tbl);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE public.%I TO gain_saas_app', tbl);
    EXECUTE format('CREATE POLICY tenant_read ON public.%I FOR SELECT TO gain_saas_app
      USING (workspace_id = nullif(current_setting(''app.current_workspace_id'', true), '''')::uuid)', tbl);
    EXECUTE format('CREATE POLICY tenant_insert ON public.%I FOR INSERT TO gain_saas_app
      WITH CHECK (workspace_id = nullif(current_setting(''app.current_workspace_id'', true), '''')::uuid)', tbl);
    EXECUTE format('CREATE POLICY tenant_update ON public.%I FOR UPDATE TO gain_saas_app
      USING (workspace_id = nullif(current_setting(''app.current_workspace_id'', true), '''')::uuid)
      WITH CHECK (workspace_id = nullif(current_setting(''app.current_workspace_id'', true), '''')::uuid)', tbl);
    EXECUTE format('CREATE POLICY tenant_purge ON public.%I FOR DELETE TO gain_saas_app
      USING (workspace_id = nullif(current_setting(''app.current_workspace_id'', true), '''')::uuid
        AND EXISTS (SELECT 1 FROM public.workspace w WHERE w.id = workspace_id
          AND w.status = ''ARCHIVED'' AND w.status_note = ''PURGED''))', tbl);
  END LOOP;
END $$;

-- Immutable commercial terms: only lifecycle/approval state columns may be updated.
GRANT UPDATE (
  status, superseded_by_id,
  confirmed_by_membership_id, confirmed_at,
  approved_by_membership_id, approved_at,
  revoked_by_membership_id, revoked_at, revoke_reason,
  updated_at
) ON public.purchase_quote_version TO gain_saas_app;

-- Quote attachments are strictly immutable once created (no UPDATE grant).

GRANT UPDATE (
  channel_command_id, state, delivery_items_json,
  last_failure_code, last_observed_at,
  device_submitted_at, customer_confirmed_at,
  purchase_event_id, updated_at
) ON public.purchase_quote_dispatch TO gain_saas_app;

GRANT UPDATE (
  due_at, time_zone, note, status, completed_at, version, updated_at
) ON public.chat_personal_reminder TO gain_saas_app;

COMMIT;
