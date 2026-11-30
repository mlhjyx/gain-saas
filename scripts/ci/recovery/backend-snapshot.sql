WITH wanted(seq, event_id) AS (
  VALUES (1, :'first'::uuid), (2, :'second'::uuid)
)
SELECT json_agg(json_build_object(
  'source', (SELECT count(*) FROM outbox_event WHERE event_id = w.event_id AND workspace_id = :'workspace'),
  'published', (SELECT count(*) FROM outbox_event WHERE event_id = w.event_id AND workspace_id = :'workspace' AND published_at IS NOT NULL),
  'payload', (SELECT encode(sha256(convert_to(payload::jsonb::text, 'UTF8')), 'hex')
              FROM outbox_event WHERE event_id = w.event_id AND workspace_id = :'workspace'),
  'delivery', (SELECT count(*) FROM outbox_delivery WHERE event_id = w.event_id AND workspace_id = :'workspace' AND sink = 'saas'),
  'backendAck', (SELECT count(*) FROM outbox_delivery WHERE event_id = w.event_id AND workspace_id = :'workspace'
                 AND sink = 'saas' AND status = 'ACKED' AND acked_at IS NOT NULL)
) ORDER BY w.seq)
FROM wanted w;
