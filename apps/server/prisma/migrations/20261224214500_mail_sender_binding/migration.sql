BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Existing principals retain their unique id as their initial version.
-- Even a reinsert with the same id receives a fresh version.
ALTER TABLE public.followup_service_principal ADD COLUMN authority_version uuid;
CREATE FUNCTION public.rotate_service_authority_version() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.authority_version := gen_random_uuid();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.rotate_service_authority_version() FROM PUBLIC,gain_saas_admin,gain_saas_app;
CREATE TRIGGER rotate_service_authority_version BEFORE INSERT OR UPDATE ON public.followup_service_principal
  FOR EACH ROW EXECUTE FUNCTION public.rotate_service_authority_version();

-- A null sender_approval_id on a legacy row is deliberately not backfilled.
-- Only a newly enqueued approval can start an unbound service execution.
ALTER TABLE public.outreach_send_job
  ADD COLUMN sender_approval_id uuid,
  ADD COLUMN sender_principal_id uuid,
  ADD COLUMN sender_authority_version uuid;

CREATE FUNCTION public.keep_mail_sender_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' OR NEW.approval_id IS DISTINCT FROM OLD.approval_id THEN
    NEW.sender_approval_id := NEW.approval_id;
    NEW.sender_principal_id := NULL;
    NEW.sender_authority_version := NULL;
  ELSIF NEW.sender_approval_id IS DISTINCT FROM OLD.sender_approval_id OR
        ((NEW.sender_principal_id, NEW.sender_authority_version) IS DISTINCT FROM
         (OLD.sender_principal_id, OLD.sender_authority_version) AND
         (OLD.sender_principal_id IS NOT NULL OR OLD.sender_authority_version IS NOT NULL OR
          OLD.sender_approval_id IS NULL OR OLD.sender_approval_id IS DISTINCT FROM OLD.approval_id OR
          NEW.sender_principal_id IS NULL OR NEW.sender_authority_version IS NULL OR
          OLD.state <> 'CLAIMED' OR OLD.claim_token IS NULL)) THEN
    RAISE EXCEPTION 'MAIL_SENDER_BINDING_IMMUTABLE';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.keep_mail_sender_binding() FROM PUBLIC,gain_saas_admin,gain_saas_app;
CREATE TRIGGER keep_mail_sender_binding BEFORE INSERT OR UPDATE OF
  approval_id, sender_approval_id, sender_principal_id, sender_authority_version ON public.outreach_send_job
  FOR EACH ROW EXECUTE FUNCTION public.keep_mail_sender_binding();
COMMIT;
