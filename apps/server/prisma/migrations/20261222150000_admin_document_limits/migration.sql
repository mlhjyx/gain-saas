BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE admin_document_entitlement (
  workspace_id uuid PRIMARY KEY REFERENCES workspace(id) ON DELETE CASCADE,
  max_per_workspace integer NOT NULL CHECK (max_per_workspace BETWEEN 1 AND 100000),
  max_per_company integer NOT NULL CHECK (max_per_company BETWEEN 1 AND LEAST(50000,max_per_workspace)),
  valid_until timestamptz NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE TABLE admin_document_change (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  requester uuid NOT NULL,
  session_id uuid NOT NULL,
  authorization_version text NOT NULL,
  reviewer uuid CHECK (reviewer <> requester),
  expected_version integer NOT NULL CHECK (expected_version >= 0),
  max_per_workspace integer NOT NULL CHECK (max_per_workspace BETWEEN 1 AND 100000),
  max_per_company integer NOT NULL CHECK (max_per_company BETWEEN 1 AND LEAST(50000,max_per_workspace)),
  reason text NOT NULL,
  snapshot text NOT NULL,
  state text NOT NULL CHECK (state IN ('proposed','pending','applied','superseded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX admin_document_change_workspace_id_created_at_idx ON admin_document_change(workspace_id, created_at);
CREATE UNIQUE INDEX admin_document_one_pending ON admin_document_change(workspace_id) WHERE state='pending';
CREATE TABLE admin_document_audit (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  actor uuid NOT NULL,
  operation_id uuid,
  action text NOT NULL,
  detail jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_document_audit_workspace_id_created_at_idx ON admin_document_audit(workspace_id, created_at);
ALTER TABLE admin_document_entitlement ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_document_entitlement FORCE ROW LEVEL SECURITY;
ALTER TABLE admin_document_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_document_change FORCE ROW LEVEL SECURITY;
ALTER TABLE admin_document_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_document_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY document_entitlement_scope ON admin_document_entitlement USING (workspace_id = public.current_workspace_id());
CREATE POLICY document_change_scope ON admin_document_change USING (workspace_id = public.current_workspace_id());
CREATE POLICY document_audit_scope ON admin_document_audit USING (workspace_id = public.current_workspace_id());
REVOKE ALL ON admin_document_change, admin_document_entitlement, admin_document_audit FROM PUBLIC, gain_saas_app;
GRANT SELECT (workspace_id) ON admin_document_entitlement TO gain_saas_app;

-- Serialize enrollment, suspension and approval, including changes made by provisioning.
CREATE FUNCTION serialize_document_entitlement() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.workspace_id <> OLD.workspace_id THEN
    RAISE EXCEPTION 'Workspace is immutable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(COALESCE(NEW.workspace_id, OLD.workspace_id)::text, 12221500));
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  NEW.revision := gen_random_uuid();
  RETURN NEW;
END $$;
CREATE TRIGGER serialize_document_entitlement BEFORE INSERT OR UPDATE OR DELETE ON admin_document_entitlement
  FOR EACH ROW EXECUTE FUNCTION serialize_document_entitlement();

-- An older running ops form must not overwrite a pilot's document limits.
CREATE FUNCTION protect_managed_document_limits() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'gain_saas_app' AND EXISTS
    (SELECT 1 FROM public.admin_document_entitlement WHERE workspace_id = NEW.workspace_id) AND
    (TG_OP = 'INSERT' OR NEW.max_documents_per_workspace <> OLD.max_documents_per_workspace OR
      NEW.max_documents_per_company <> OLD.max_documents_per_company) THEN
    RAISE EXCEPTION 'Document limits managed separately' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER managed_document_limits BEFORE INSERT OR UPDATE ON workspace_storage_quota
  FOR EACH ROW EXECUTE FUNCTION protect_managed_document_limits();
COMMIT;
