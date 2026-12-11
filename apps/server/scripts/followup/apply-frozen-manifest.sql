-- psql -X -q -v ON_ERROR_STOP=1 -v expected_sha256=... -v expected_count=... -f FILE < PRIVATE.csv
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL TIME ZONE 'UTC';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TEMP TABLE followup_history_input (
  id uuid PRIMARY KEY,
  class text NOT NULL,
  basis_code text NOT NULL,
  CHECK (
    (class IN ('test', 'demo') AND basis_code = 'historical_name_v1')
    OR (class = 'test' AND basis_code = 'historical_qq_v1')
    OR (class = 'unclassified' AND basis_code = 'historical_unverified_v1')
  )
) ON COMMIT DROP;
\copy pg_temp.followup_history_input (id, class, basis_code) FROM pstdin WITH (FORMAT csv)

SELECT set_config('app.history_manifest_sha256', :'expected_sha256', true) AS expected_hash,
       set_config('app.history_manifest_count', :'expected_count', true) AS expected_rows
\gset

DO $$
DECLARE
  actual_sha256 text;
  expected_count integer := current_setting('app.history_manifest_count')::integer;
  actual_count integer;
  inserted_count integer := 0;
  unchanged_count integer := 0;
  skipped_purged_count integer := 0;
  entry record;
BEGIN
  SELECT count(*), encode(sha256(convert_to(coalesce(
    string_agg(id::text || ',' || class || ',' || basis_code, E'\n' ORDER BY id), ''
  ), 'UTF8')), 'hex')
  INTO actual_count, actual_sha256 FROM pg_temp.followup_history_input;

  IF expected_count <= 0 OR actual_count <> expected_count
    OR actual_sha256 IS DISTINCT FROM current_setting('app.history_manifest_sha256') THEN
    RAISE EXCEPTION 'frozen input count or digest mismatch';
  END IF;

  FOR entry IN SELECT * FROM pg_temp.followup_history_input ORDER BY id LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('followup-class:' || entry.id, 0));
    PERFORM set_config('app.current_workspace_id', entry.id::text, true);
    PERFORM 1 FROM public.workspace WHERE id = entry.id
      AND created_at <= timestamp '2026-12-04 20:01:32' FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'frozen input contains a missing or post-cutoff workspace';
    END IF;

    IF EXISTS (SELECT 1 FROM public.workspace WHERE id = entry.id AND status = 'ARCHIVED' AND status_note = 'PURGED') THEN
      skipped_purged_count := skipped_purged_count + 1;
      CONTINUE;
    END IF;

    INSERT INTO public.followup_workspace_class (workspace_id, class, version, basis_code)
    VALUES (entry.id, entry.class, 1, entry.basis_code) ON CONFLICT DO NOTHING;
    IF FOUND THEN
      inserted_count := inserted_count + 1;
    ELSE
      IF NOT EXISTS (
        SELECT 1 FROM public.followup_workspace_class_change
        WHERE workspace_id = entry.id AND version = 1 AND class = entry.class AND basis_code = entry.basis_code
      ) THEN
        RAISE EXCEPTION 'frozen import conflicts with an existing classification';
      END IF;
      unchanged_count := unchanged_count + 1;
    END IF;
  END LOOP;

  RAISE NOTICE 'rule=followup-workspace-history-v1 rows=% inserted=% already_applied=% purged=% manifest_sha256=%',
    actual_count, inserted_count, unchanged_count, skipped_purged_count, actual_sha256;
END
$$;
COMMIT;
