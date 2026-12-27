BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE outreach_mailbox
  ADD COLUMN sent_folder varchar(128),
  ADD COLUMN sent_scope varchar(16) NOT NULL DEFAULT 'threads',
  ADD COLUMN sent_uid_validity bigint,
  ADD COLUMN sent_last_uid bigint,
  ADD COLUMN sent_cursor_since timestamptz(6),
  ADD COLUMN sent_last_polled_at timestamptz(6),
  ADD COLUMN sent_last_error varchar(128),
  ADD COLUMN sent_has_more boolean NOT NULL DEFAULT false,
  ADD COLUMN sent_repair_at timestamptz(6),
  ADD COLUMN sent_last_repair_at timestamptz(6),
  ADD COLUMN sent_repair_uid bigint,
  ADD COLUMN sent_repair_validity bigint,
  ADD COLUMN sent_repair_through_uid bigint,
  ADD COLUMN sent_repair_since timestamptz(6),
  ADD COLUMN sent_imported integer NOT NULL DEFAULT 0,
  ADD COLUMN sent_skipped integer NOT NULL DEFAULT 0,
  ADD COLUMN sent_duplicates integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT mailbox_sent_scope_check CHECK (sent_scope IN ('contacts','threads') AND
    (sent_folder IS NULL OR (length(trim(sent_folder))>0 AND lower(trim(sent_folder))<>'inbox' AND lower(trim(sent_folder))<>lower(trim(imap_mailbox))))) NOT VALID;
CREATE TABLE outreach_sent_record (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  mailbox_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  anchor_id uuid NOT NULL,
  source_send_id uuid,
  reply_id uuid,
  kind varchar(16) NOT NULL CHECK (kind IN ('reply','outbound')),
  message_key text NOT NULL,
  recipient_key text NOT NULL,
  folder_key text NOT NULL,
  uid_validity bigint NOT NULL CHECK (uid_validity>0),
  uid bigint NOT NULL CHECK (uid>0),
  sent_at timestamptz(6) NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT sent_record_identity UNIQUE(workspace_id, mailbox_id, message_key),
  CONSTRAINT sent_record_location UNIQUE(workspace_id, mailbox_id, folder_key, uid_validity, uid),
  FOREIGN KEY(workspace_id, mailbox_id) REFERENCES outreach_mailbox(workspace_id,id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY(workspace_id, thread_id) REFERENCES followup_thread(workspace_id,id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY(workspace_id, anchor_id) REFERENCES followup_message(workspace_id,id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY(workspace_id, source_send_id) REFERENCES outreach_send(workspace_id,id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY(workspace_id, reply_id) REFERENCES outreach_reply(workspace_id,id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX sent_record_thread ON outreach_sent_record(workspace_id,thread_id,sent_at);
CREATE INDEX sent_record_reply ON outreach_sent_record(workspace_id,reply_id);
CREATE INDEX sent_record_anchor ON outreach_sent_record(workspace_id,anchor_id);
CREATE INDEX sent_record_recipient ON outreach_sent_record(workspace_id,recipient_key,sent_at);
CREATE INDEX sent_record_source ON outreach_sent_record(workspace_id,source_send_id);
ALTER TABLE outreach_sent_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE outreach_sent_record FORCE ROW LEVEL SECURITY;
CREATE POLICY outreach_sent_record_tenant ON outreach_sent_record
 USING (workspace_id=public.current_workspace_id()) WITH CHECK (workspace_id=public.current_workspace_id());
REVOKE ALL ON outreach_sent_record FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT, DELETE ON outreach_sent_record TO gain_saas_app;

-- Followup erasure retains an unlinked tombstone. Its imported metadata must not outlive it.
CREATE FUNCTION public.erase_sent_anchor() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.outreach_sent_record WHERE workspace_id=OLD.workspace_id AND anchor_id=OLD.id;
  RETURN NEW;
END $$;
CREATE TRIGGER erase_sent_anchor AFTER UPDATE OF erased_at,thread_id ON followup_message
 FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL OR OLD.thread_id IS DISTINCT FROM NEW.thread_id)
 EXECUTE FUNCTION public.erase_sent_anchor();
COMMIT;

-- Validate separately, after releasing the exclusive lock on existing mailboxes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE outreach_mailbox VALIDATE CONSTRAINT mailbox_sent_scope_check;
COMMIT;
