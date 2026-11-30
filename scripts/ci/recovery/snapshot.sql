-- psql variables are quoted values. This file returns only scoped counts and hashes.
WITH account AS (
  SELECT * FROM wallet_account WHERE workspace_id = :'workspace'
), hold AS (
  SELECT * FROM wallet_hold WHERE workspace_id = :'workspace'
), ledger AS (
  SELECT * FROM wallet_ledger WHERE workspace_id = :'workspace'
), task AS (
  SELECT * FROM task_run WHERE id = :'task_run' AND workspace_id = :'workspace'
), wanted(seq, event_id, ref_id, kind) AS (
  VALUES (1, :'deletion', :'deletion', 'DeletionCompleted'),
         (2, :'completion', :'engine_run', 'DiscoveryRunCompleted')
)
SELECT json_build_object(
  'artifacts', json_build_object(
    'hold', (SELECT encode(sha256(convert_to(concat_ws('|', id, workspace_id, ref_type, ref_id, held_credits), 'UTF8')), 'hex') FROM hold WHERE ref_id = :'task_run'),
    'task', (SELECT encode(sha256(convert_to(concat_ws('|', id, workspace_id, task_id, engine_run_id), 'UTF8')), 'hex') FROM task),
    'grantAndHold', (SELECT encode(sha256(convert_to(string_agg(to_jsonb(ledger)::text, ',' ORDER BY id), 'UTF8')), 'hex')
                     FROM ledger WHERE entry_type IN ('PLAN_GRANT', 'HOLD'))),
  'task', (SELECT json_build_object(
    'rows', count(*), 'running', count(*) FILTER (WHERE status = 'RUNNING' AND finished_at IS NULL),
    'done', count(*) FILTER (WHERE status = 'DONE' AND finished_at IS NOT NULL)) FROM task),
  'wallet', json_build_object(
    'accounts', (SELECT count(*) FROM account),
    'available', (SELECT available_credits FROM account), 'held', (SELECT held_credits FROM account),
    'spent', (SELECT lifetime_spent FROM account),
    'lotRemaining', (SELECT sum(remaining_credits) FROM wallet_credit_lot WHERE workspace_id = :'workspace'),
    'holdRows', (SELECT count(*) FROM hold), 'holdStatus', (SELECT status FROM hold WHERE ref_id = :'task_run'),
    'settled', (SELECT settled_credits FROM hold WHERE ref_id = :'task_run'),
    'released', (SELECT released_credits FROM hold WHERE ref_id = :'task_run'),
    'ledgerRows', (SELECT count(*) FROM ledger),
    'deltaAvailable', (SELECT sum(delta_available) FROM ledger), 'deltaHeld', (SELECT sum(delta_held) FROM ledger),
    'debits', (SELECT count(*) FROM ledger WHERE entry_type = 'SETTLE'),
    'refunds', (SELECT count(*) FROM ledger WHERE entry_type = 'RELEASE'),
    'billableUnits', (SELECT coalesce(sum(billable_units), 0) FROM ledger),
    'revenueMicros', (SELECT sum(revenue_micros) FROM ledger)),
  'outreach', json_build_object(
    'sends', (SELECT count(*) FROM outreach_send),
    'authorizationUses', (SELECT coalesce(sum(uses),0) FROM campaign_execution_authorization)),
  'events', (SELECT json_agg(json_build_object(
    'inbox', (SELECT count(*) FROM event_inbox WHERE event_id = w.event_id AND workspace_id = :'workspace'),
    'applied', (SELECT count(*) FROM event_inbox WHERE event_id = w.event_id AND workspace_id = :'workspace' AND projection_status = 'APPLIED'),
    'saasAck', (SELECT count(*) FROM event_inbox WHERE event_id = w.event_id AND workspace_id = :'workspace' AND acked_at IS NOT NULL),
    'projectedPayload', (SELECT encode(sha256(convert_to(payload::text, 'UTF8')), 'hex') FROM event_inbox
                         WHERE event_id = w.event_id AND workspace_id = :'workspace' AND type = w.kind),
    'notifications', (SELECT count(*) FROM notification WHERE workspace_id = :'workspace' AND ref_id = w.ref_id AND type = w.kind)
  ) ORDER BY w.seq) FROM wanted w)
);
