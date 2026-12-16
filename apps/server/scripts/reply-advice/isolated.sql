-- Isolated opt-in harness only. Do not install in the live service.
BEGIN; SET LOCAL lock_timeout = '5s';
CREATE TABLE public.reply_advice_pending (
 workspace_id uuid NOT NULL, reply_id uuid NOT NULL, request_id uuid NOT NULL DEFAULT gen_random_uuid(),
 send_id uuid NOT NULL, mailbox_id uuid NOT NULL, address_key text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,reply_id), UNIQUE(workspace_id,request_id),
 FOREIGN KEY(workspace_id,reply_id) REFERENCES public.outreach_reply(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX pending_recipient_idx ON public.reply_advice_pending(workspace_id,address_key);
ALTER TABLE public.reply_advice_pending ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reply_advice_pending FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped ON public.reply_advice_pending TO gain_saas_app
 USING (workspace_id=nullif(current_setting('app.current_workspace_id',true),'')::uuid)
 WITH CHECK (workspace_id=nullif(current_setting('app.current_workspace_id',true),'')::uuid);
GRANT SELECT,INSERT,DELETE ON public.reply_advice_pending TO gain_saas_app;
COMMIT;
