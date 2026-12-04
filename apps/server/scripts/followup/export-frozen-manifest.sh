#!/usr/bin/env bash
set -euo pipefail
directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [[ $# -ne 0 ]]; then exit 2; fi

# Execute only against a controlled frozen snapshot. Capture psql stdout in a private file.
cat <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '20s';
SET LOCAL TIME ZONE 'UTC';
SET LOCAL search_path = pg_catalog, public;
COPY (
SQL
cat "$directory/historical-candidates.sql"
cat <<'SQL'
SELECT id, class, basis_code FROM candidates ORDER BY id
) TO STDOUT WITH (FORMAT csv);
ROLLBACK;
SQL
