BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.outreach_domain ALTER COLUMN dkim_selector DROP DEFAULT, ALTER COLUMN dkim_selector DROP NOT NULL;
ALTER TABLE public.outreach_reply ADD COLUMN bounce_type varchar(8), ADD COLUMN source_mailbox varchar(320);
ALTER TABLE public.outreach_bounce_writeback ALTER COLUMN contact_point_id DROP NOT NULL;
CREATE UNIQUE INDEX outreach_bounce_address_origin_idx ON public.outreach_bounce_writeback(workspace_id, origin_kind, origin_id) WHERE contact_point_id IS NULL;
COMMIT;
