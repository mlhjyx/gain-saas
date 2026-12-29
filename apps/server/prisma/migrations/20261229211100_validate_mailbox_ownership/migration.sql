BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
ALTER TABLE public.outreach_mailbox VALIDATE CONSTRAINT mailbox_management_hold;
ALTER TABLE public.outreach_mailbox VALIDATE CONSTRAINT mailbox_ownership_shape;
ALTER TABLE public.outreach_mailbox VALIDATE CONSTRAINT mailbox_member_in_workspace;
COMMIT;
