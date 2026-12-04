BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE followup_delivery ADD CONSTRAINT followup_delivery_workspace_id_engagement_id_id_key
  UNIQUE (workspace_id, engagement_id, id);
CREATE UNIQUE INDEX outreach_draft_workspace_id_id_key ON outreach_draft(workspace_id, id);
CREATE UNIQUE INDEX outreach_send_workspace_id_id_key ON outreach_send(workspace_id, id);
CREATE UNIQUE INDEX outreach_reply_workspace_id_id_key ON outreach_reply(workspace_id, id);
CREATE UNIQUE INDEX outreach_mailbox_workspace_id_id_key ON outreach_mailbox(workspace_id, id);

CREATE TABLE followup_touch (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  engagement_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  contact_id uuid,
  contact_point_id uuid,
  company_channel_ref text,
  channel text NOT NULL DEFAULT 'email' CHECK (channel = 'email'),
  origin text NOT NULL DEFAULT 'seller_draft' CHECK (origin = 'seller_draft'),
  operation_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, engagement_id, id),
  UNIQUE (workspace_id, operation_key),
  UNIQUE (workspace_id, draft_id),
  CHECK (
    (contact_id IS NOT NULL AND contact_point_id IS NOT NULL AND company_channel_ref IS NULL)
    OR (contact_id IS NULL AND contact_point_id IS NULL AND company_channel_ref IS NOT NULL)
  ),
  FOREIGN KEY (workspace_id, engagement_id, delivery_id)
    REFERENCES followup_delivery(workspace_id, engagement_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (workspace_id, draft_id)
    REFERENCES outreach_draft(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX followup_touch_engagement_created_idx ON followup_touch(workspace_id, engagement_id, created_at, id);
CREATE INDEX followup_touch_contact_idx ON followup_touch(workspace_id, contact_id);
CREATE INDEX followup_touch_contact_point_idx ON followup_touch(workspace_id, contact_point_id);

CREATE TABLE followup_thread (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  engagement_id uuid,
  touch_id uuid,
  mailbox_id uuid,
  mailbox_scope text NOT NULL,
  claim_state text NOT NULL CHECK (claim_state IN ('linked', 'legacy_matched', 'pending')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, id, mailbox_scope),
  UNIQUE (workspace_id, touch_id, mailbox_scope),
  CHECK (
    (claim_state = 'linked' AND engagement_id IS NOT NULL AND touch_id IS NOT NULL)
    OR (claim_state IN ('legacy_matched', 'pending') AND engagement_id IS NULL AND touch_id IS NULL)
  ),
  CHECK (
    (mailbox_scope IN ('legacy', 'manual') AND mailbox_id IS NULL)
    OR (mailbox_scope ~ '^mailbox:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND (mailbox_id IS NULL OR mailbox_scope = 'mailbox:' || mailbox_id::text))
  ),
  FOREIGN KEY (workspace_id, engagement_id, touch_id)
    REFERENCES followup_touch(workspace_id, engagement_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (workspace_id, mailbox_id)
    REFERENCES outreach_mailbox(workspace_id, id) ON DELETE SET NULL (mailbox_id) ON UPDATE CASCADE
);
CREATE INDEX followup_thread_engagement_created_idx ON followup_thread(workspace_id, engagement_id, created_at, id);
CREATE INDEX followup_thread_claim_created_idx ON followup_thread(workspace_id, claim_state, created_at, id);
CREATE INDEX followup_thread_mailbox_idx ON followup_thread(workspace_id, mailbox_id);

CREATE TABLE followup_message (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  thread_id uuid,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  mailbox_id uuid,
  mailbox_scope text NOT NULL,
  message_key text NOT NULL,
  in_reply_to_key text,
  reference_keys text[] NOT NULL DEFAULT ARRAY[]::text[],
  send_id uuid,
  reply_id uuid,
  folder_key text,
  uid_validity bigint,
  uid bigint,
  arrived_at timestamptz NOT NULL DEFAULT now(),
  encrypted_pending_content text,
  retention_until timestamptz,
  erased_at timestamptz,
  erasure_hold_at timestamptz,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, mailbox_scope, message_key),
  UNIQUE (workspace_id, send_id),
  UNIQUE (workspace_id, reply_id),
  CONSTRAINT followup_message_imap_delivery_key UNIQUE (workspace_id, mailbox_scope, folder_key, uid_validity, uid),
  CHECK (
    (mailbox_scope IN ('legacy', 'manual') AND mailbox_id IS NULL)
    OR (mailbox_scope ~ '^mailbox:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND (mailbox_id IS NULL OR mailbox_scope = 'mailbox:' || mailbox_id::text))
  ),
  CHECK (
    (folder_key IS NULL AND uid_validity IS NULL AND uid IS NULL)
    OR (direction = 'inbound' AND folder_key IS NOT NULL AND uid_validity > 0
      AND uid BETWEEN 1 AND 4294967295 AND uid_validity IS NOT NULL AND uid IS NOT NULL)
  ),
  CHECK (
    (erased_at IS NOT NULL AND thread_id IS NULL AND send_id IS NULL AND reply_id IS NULL
      AND in_reply_to_key IS NULL AND cardinality(reference_keys) = 0 AND encrypted_pending_content IS NULL)
    OR
    (erased_at IS NULL AND thread_id IS NOT NULL AND
      (direction = 'outbound' AND send_id IS NOT NULL AND reply_id IS NULL AND encrypted_pending_content IS NULL
       OR direction = 'inbound' AND send_id IS NULL))
  ),
  CHECK (encrypted_pending_content IS NULL OR
    (direction = 'inbound' AND reply_id IS NULL AND retention_until IS NOT NULL
      AND encrypted_pending_content LIKE 'enc:v2:%')),
  FOREIGN KEY (workspace_id, thread_id, mailbox_scope)
    REFERENCES followup_thread(workspace_id, id, mailbox_scope) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (workspace_id, mailbox_id)
    REFERENCES outreach_mailbox(workspace_id, id) ON DELETE SET NULL (mailbox_id) ON UPDATE CASCADE,
  FOREIGN KEY (workspace_id, send_id)
    REFERENCES outreach_send(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (workspace_id, reply_id)
    REFERENCES outreach_reply(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX followup_message_thread_arrived_idx ON followup_message(workspace_id, thread_id, arrived_at, id);
CREATE INDEX followup_message_retention_idx ON followup_message(workspace_id, retention_until);
CREATE INDEX followup_message_erased_key_idx ON followup_message(workspace_id, direction, message_key)
  WHERE erased_at IS NOT NULL;
CREATE INDEX followup_message_mailbox_idx ON followup_message(workspace_id, mailbox_id);

CREATE TABLE followup_message_subject (
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  message_id uuid NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('contact', 'contact_point', 'buyer_company', 'address')),
  subject_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('sender', 'recipient', 'cc', 'referral', 'context')),
  PRIMARY KEY (workspace_id, message_id, subject_kind, subject_id, role),
  FOREIGN KEY (workspace_id, message_id) REFERENCES followup_message(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX followup_message_subject_lookup_idx ON followup_message_subject(workspace_id, subject_kind, subject_id);

DO $rls$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['followup_touch', 'followup_thread', 'followup_message', 'followup_message_subject'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id())',
      relation || '_tenant_isolation', relation
    );
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, gain_saas_app', relation);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.%I TO gain_saas_app', relation);
  END LOOP;
END
$rls$;

GRANT UPDATE (thread_id, send_id, reply_id, in_reply_to_key, reference_keys, encrypted_pending_content, erased_at, erasure_hold_at)
  ON followup_message TO gain_saas_app;
COMMIT;
