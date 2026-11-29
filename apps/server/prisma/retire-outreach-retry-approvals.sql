-- Run with the migration identity after draining outbound workers and isolating
-- all outreach routes. The old batch reader expires any pending approval it sees.
DO $rollback$
DECLARE
    wid uuid;
BEGIN
    PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
    FOR wid IN SELECT id FROM public.workspace LOOP
        PERFORM pg_catalog.set_config('app.current_workspace_id', wid::text, true);
        WITH retired AS (
            UPDATE public.outreach_batch_approval a
            SET state = 'EXPIRED', decided_at = CURRENT_TIMESTAMP,
                decision_reason = 'retired_for_outreach_rollback'
            WHERE a.workspace_id = wid AND a.state = 'PENDING' AND a.retry_of_send_id IS NOT NULL
            RETURNING a.id, a.batch_id, a.retry_of_send_id
        )
        INSERT INTO public.outreach_batch_event (id, workspace_id, batch_id, type, actor, detail)
        SELECT pg_catalog.gen_random_uuid(), wid, batch_id, 'SEND_RETRY_RETIRED_FOR_ROLLBACK', 'system',
               pg_catalog.jsonb_build_object('approvalId', id, 'sendId', retry_of_send_id)
        FROM retired;
        IF EXISTS (
            SELECT 1 FROM public.outreach_batch_approval a
            WHERE a.workspace_id = wid AND a.state = 'PENDING' AND a.retry_of_send_id IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Outstanding outreach retry approvals block rollback';
        END IF;
    END LOOP;
END
$rollback$;
