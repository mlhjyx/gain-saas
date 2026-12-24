BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Preserve the most recent discontinuity, not just the current status.
-- No invented historical timestamps for existing workspaces or accounts.
ALTER TABLE public.membership ADD COLUMN personal_authority_after timestamptz;
ALTER TABLE public.users ADD COLUMN personal_authority_after timestamptz;
ALTER TABLE public.workspace ADD COLUMN personal_authority_after timestamptz;

CREATE FUNCTION public.mark_personal_authority_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    -- Older onboarding SQL supplies a local wall-clock created_at, whereas
    -- Prisma writes UTC to the same timestamp column. Record an actual instant.
    NEW.personal_authority_after := CASE WHEN TG_TABLE_NAME='membership' THEN clock_timestamp() ELSE NULL END;
  ELSIF OLD.status IS DISTINCT FROM NEW.status THEN
    NEW.personal_authority_after := clock_timestamp();
  ELSIF TG_TABLE_NAME='membership' THEN
    IF OLD.role IS DISTINCT FROM NEW.role OR OLD.position IS DISTINCT FROM NEW.position
       OR OLD.user_id IS DISTINCT FROM NEW.user_id OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id THEN
      NEW.personal_authority_after := clock_timestamp();
    ELSE
      NEW.personal_authority_after := OLD.personal_authority_after;
    END IF;
  ELSE
    NEW.personal_authority_after := OLD.personal_authority_after;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.mark_personal_authority_change() FROM PUBLIC,gain_saas_admin,gain_saas_app;

CREATE TRIGGER employment_authority_change BEFORE INSERT OR UPDATE ON public.membership
  FOR EACH ROW EXECUTE FUNCTION public.mark_personal_authority_change();
CREATE TRIGGER account_authority_change BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.mark_personal_authority_change();
CREATE TRIGGER workspace_authority_change BEFORE INSERT OR UPDATE ON public.workspace
  FOR EACH ROW EXECUTE FUNCTION public.mark_personal_authority_change();
COMMIT;
