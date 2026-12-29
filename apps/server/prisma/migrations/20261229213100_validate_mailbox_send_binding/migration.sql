BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
ALTER TABLE public.outreach_batch VALIDATE CONSTRAINT outreach_batch_mailbox_binding;
COMMIT;
