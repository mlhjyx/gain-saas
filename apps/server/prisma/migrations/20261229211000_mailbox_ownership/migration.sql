BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Expand only. Unclassified historical connections and writes from old clients
-- have no owner or authority by default. No data is relabelled by this DDL.
ALTER TABLE public.outreach_mailbox
  ADD COLUMN kind varchar(16),
  ADD COLUMN membership_id uuid,
  ADD COLUMN owner_user_id uuid,
  ADD COLUMN ownership_since timestamptz(3),
  ADD COLUMN ownership_version integer NOT NULL DEFAULT 0,
  ADD COLUMN management_paused boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT mailbox_management_hold CHECK (NOT management_paused OR
    (kind IS NOT DISTINCT FROM 'personal' AND state IN ('PAUSED','RETIRED'))) NOT VALID,
  ADD CONSTRAINT mailbox_ownership_shape CHECK (
    (kind IS NULL AND membership_id IS NULL AND owner_user_id IS NULL AND ownership_since IS NULL AND ownership_version=0)
    OR (kind IS NOT NULL AND ownership_version>0 AND ownership_since IS NOT NULL AND isfinite(ownership_since) AND (
      (kind='shared' AND membership_id IS NULL AND owner_user_id IS NULL) OR
      (kind IN ('assigned','personal') AND membership_id IS NOT NULL AND owner_user_id IS NOT NULL)
    ))
  ) NOT VALID,
  ADD CONSTRAINT mailbox_member_in_workspace FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT NOT VALID;

-- Retain one owner for a personal connection, even when a generic admin
-- operation or an older worker updates that row. A->B->A never restores A's old jobs.
CREATE FUNCTION public.guard_mailbox_ownership() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.kind IS NOT NULL AND NEW.kind IS NULL)
       OR ((OLD.kind='personal' OR NEW.kind='personal') AND
         (NEW.kind,NEW.workspace_id,NEW.membership_id,NEW.owner_user_id,NEW.address) IS DISTINCT FROM
         (OLD.kind,OLD.workspace_id,OLD.membership_id,OLD.owner_user_id,OLD.address)) THEN
      RAISE EXCEPTION 'PERSONAL_MAILBOX_NOT_TRANSFERABLE' USING ERRCODE='23514';
    END IF;
    IF NEW.kind IS NOT NULL AND
       (NEW.kind,NEW.membership_id,NEW.owner_user_id,NEW.ownership_since,NEW.ownership_version,NEW.management_paused,NEW.state) IS DISTINCT FROM
       (OLD.kind,OLD.membership_id,OLD.owner_user_id,OLD.ownership_since,OLD.ownership_version,OLD.management_paused,OLD.state) THEN
      NEW.ownership_version := OLD.ownership_version + 1;
      NEW.imap_lease_token := NULL;
      NEW.imap_lease_until := NULL;
    END IF;
  ELSIF NEW.kind IS NOT NULL THEN
    NEW.ownership_version := 1;
  END IF;
  IF NEW.kind IN ('personal','assigned') AND (TG_OP='INSERT' OR
      (NEW.state='ACTIVE' AND NEW.state IS DISTINCT FROM OLD.state) OR
      (NEW.membership_id,NEW.owner_user_id,NEW.workspace_id,NEW.ownership_since) IS DISTINCT FROM
      (OLD.membership_id,OLD.owner_user_id,OLD.workspace_id,OLD.ownership_since)) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.membership m WHERE m.workspace_id=NEW.workspace_id AND m.id=NEW.membership_id
        AND m.user_id=NEW.owner_user_id AND m.status='active'
    ) THEN
      RAISE EXCEPTION 'MAILBOX_MEMBER_UNAVAILABLE' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_mailbox_ownership() FROM PUBLIC, gain_saas_admin, gain_saas_app;
CREATE TRIGGER mailbox_ownership_guard BEFORE INSERT OR UPDATE OF
  workspace_id,kind,membership_id,owner_user_id,ownership_since,ownership_version,management_paused,address,state
  ON public.outreach_mailbox FOR EACH ROW EXECUTE FUNCTION public.guard_mailbox_ownership();

-- Also cover employee status changes issued by an existing provisioning
-- operation rather than the tenant controller. Never reopen on reactivation.
CREATE FUNCTION public.pause_employee_mailboxes() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.outreach_mailbox
    SET state=CASE WHEN state='RETIRED' THEN state ELSE 'PAUSED' END,
        ownership_version=ownership_version+1,
        imap_lease_token=NULL,imap_lease_until=NULL
    WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.id AND kind IN ('assigned','personal');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.pause_employee_mailboxes() FROM PUBLIC, gain_saas_admin, gain_saas_app;
CREATE TRIGGER pause_departed_employee_mailboxes AFTER UPDATE OF status,user_id ON public.membership
  FOR EACH ROW WHEN ((OLD.status='active' AND NEW.status IS DISTINCT FROM OLD.status)
    OR NEW.user_id IS DISTINCT FROM OLD.user_id) EXECUTE FUNCTION public.pause_employee_mailboxes();
COMMIT;
