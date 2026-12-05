BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.outreach_metric_snapshot
  ALTER COLUMN definition_version TYPE varchar(32);

COMMIT;
