BEGIN;
SET LOCAL lock_timeout = '5s';

-- Mode remains the workspace-wide switch. Its seller is the default for intake.
CREATE UNIQUE INDEX purchase_buyer_workspace_id_seller_company_id_canonical_id_key
  ON purchase_buyer(workspace_id, seller_company_id, canonical_id);
CREATE UNIQUE INDEX purchase_buyer_workspace_id_seller_company_id_id_key
  ON purchase_buyer(workspace_id, seller_company_id, id);
ALTER TABLE purchase_buyer ADD CONSTRAINT purchase_buyer_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES purchase_mode(workspace_id) ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE purchase_project ADD CONSTRAINT purchase_project_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES purchase_mode(workspace_id) ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE purchase_source ADD CONSTRAINT purchase_source_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES purchase_mode(workspace_id) ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE purchase_project ADD CONSTRAINT purchase_project_workspace_id_seller_company_id_buyer_id_fkey
  FOREIGN KEY (workspace_id,seller_company_id,buyer_id) REFERENCES purchase_buyer(workspace_id,seller_company_id,id)
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- Enforce seller equality for all link writers, including automatic mail ingestion.
CREATE FUNCTION public.purchase_check_link_seller() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.purchase_project p JOIN public.purchase_source s
      ON s.workspace_id=p.workspace_id AND s.seller_company_id=p.seller_company_id
    WHERE p.workspace_id=NEW.workspace_id AND p.id=NEW.project_id AND s.id=NEW.source_id
  ) THEN
    RAISE EXCEPTION 'purchase seller mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_link_seller BEFORE INSERT OR UPDATE ON purchase_link
  FOR EACH ROW EXECUTE FUNCTION public.purchase_check_link_seller();
COMMIT;
