#!/usr/bin/env bash
set -euo pipefail
directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [[ $# -ne 0 ]]; then
  printf '%s\n' 'Pipe this script into psql -X -q -v ON_ERROR_STOP=1 with authorized read-only access.' >&2
  exit 2
fi

cat <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '20s';
SET LOCAL lock_timeout = '2s';
SET LOCAL TIME ZONE 'UTC';
SET LOCAL search_path = pg_catalog, public;
SELECT current_setting('transaction_read_only') AS read_only,
       max(migration_name) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS max_applied,
       (array_agg(migration_name ORDER BY finished_at DESC, migration_name DESC)
         FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL))[1] AS last_finished,
       count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) AS unfinished
FROM public._prisma_migrations;
SQL
cat "$directory/historical-candidates.sql"
cat <<'SQL'
SELECT 'followup-workspace-history-v1' AS rule_version,
       count(*) AS historical,
       count(*) FILTER (WHERE name_mark) AS marked_name,
       count(*) FILTER (WHERE qq_registration) AS qq_registration,
       count(*) FILTER (WHERE name_mark AND qq_registration) AS overlap,
       count(*) FILTER (WHERE class <> 'unclassified') AS matched,
       count(*) FILTER (WHERE class = 'unclassified') AS unmatched,
       count(*) FILTER (WHERE class = 'unclassified' AND qq_admin) AS qq_admin_only_to_review,
       count(*) FILTER (WHERE class = 'unclassified' AND test_domain_registration) AS historical_test_domain_to_review,
       (SELECT count(*) FROM evidence WHERE NOT historical AND test_domain_registration) AS later_test_domain_to_review,
       count(*) FILTER (WHERE purged) AS already_purged,
       encode(sha256(convert_to(coalesce(
         string_agg(id::text || ',' || class || ',' || basis_code, E'\n' ORDER BY id), ''
       ), 'UTF8')), 'hex') AS manifest_sha256
FROM candidates;
ROLLBACK;
SQL
