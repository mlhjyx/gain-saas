BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.outreach_domain ALTER COLUMN dkim_selector DROP DEFAULT, ALTER COLUMN dkim_selector DROP NOT NULL;
ALTER TABLE public.outreach_reply ADD COLUMN bounce_type varchar(8), ADD COLUMN source_mailbox varchar(320);
COMMIT;
