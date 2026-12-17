BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.outreach_manual_reply (
  workspace_id uuid NOT NULL,
  reply_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  snapshot text NOT NULL CHECK (snapshot LIKE 'enc:v2:%'),
  PRIMARY KEY (workspace_id, reply_id),
  FOREIGN KEY (workspace_id, reply_id) REFERENCES public.outreach_reply(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  message_id uuid NOT NULL,
  FOREIGN KEY (workspace_id, message_id) REFERENCES public.followup_message(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  mailbox_id uuid NOT NULL,
  FOREIGN KEY (workspace_id, mailbox_id) REFERENCES public.outreach_mailbox(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  thread_id uuid NOT NULL,
  FOREIGN KEY (workspace_id, thread_id) REFERENCES public.followup_thread(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  source_send_id uuid NOT NULL,
  FOREIGN KEY (workspace_id, source_send_id) REFERENCES public.outreach_send(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX manual_reply_message_scope ON public.outreach_manual_reply (workspace_id, message_id);

CREATE TABLE public.outreach_manual_reply_action (
  workspace_id uuid NOT NULL,
  reply_id uuid NOT NULL,
  request_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('submit','decide','send','loopback')),
  receipt text NOT NULL CHECK (receipt LIKE 'enc:v2:%'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, reply_id, request_id),
  FOREIGN KEY (workspace_id, reply_id) REFERENCES public.outreach_manual_reply(workspace_id, reply_id) ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE public.outreach_manual_reply ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_manual_reply FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.outreach_manual_reply
  USING (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.outreach_manual_reply TO gain_saas_app;

ALTER TABLE public.outreach_manual_reply_action ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_manual_reply_action FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.outreach_manual_reply_action
  USING (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.outreach_manual_reply_action TO gain_saas_app;

-- Erasure removes encrypted drafts and action receipts together.
CREATE FUNCTION public.erase_isolated_manual_reply() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  old_scope text := current_setting('app.current_workspace_id', true);
BEGIN
  IF TG_RELID <> 'public.followup_message'::regclass OR TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'Invalid erasure trigger target';
  END IF;
  PERFORM set_config('app.current_workspace_id', NEW.workspace_id::text, true);
  DELETE FROM public.outreach_manual_reply WHERE workspace_id = NEW.workspace_id AND message_id = NEW.id;
  PERFORM set_config('app.current_workspace_id', coalesce(old_scope, ''), true);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.erase_isolated_manual_reply() FROM PUBLIC;
CREATE TRIGGER erase_isolated_manual_reply AFTER UPDATE OF erased_at, erasure_hold_at
ON public.followup_message FOR EACH ROW
WHEN (NEW.erased_at IS NOT NULL OR NEW.erasure_hold_at IS NOT NULL)
EXECUTE FUNCTION public.erase_isolated_manual_reply();

COMMIT;
