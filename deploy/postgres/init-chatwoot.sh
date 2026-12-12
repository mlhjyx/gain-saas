#!/bin/sh
set -eu

case "$CHATWOOT_DATABASE_MODE" in
  new|existing) ;;
  *) echo "CHATWOOT_DATABASE_MODE must be new or existing" >&2; exit 1 ;;
esac

psql -Xq -w -v ON_ERROR_STOP=1 -d postgres <<'SQL'
\getenv db_mode CHATWOOT_DATABASE_MODE
\getenv app_password CHATWOOT_POSTGRES_PASSWORD
SELECT pg_advisory_lock(1700929016);
SELECT set_config('gain_saas.chatwoot_db_mode', :'db_mode', false);
DO $check$
DECLARE
  app_role pg_roles%ROWTYPE;
  target pg_database%ROWTYPE;
BEGIN
  SELECT * INTO app_role FROM pg_roles WHERE rolname = 'gainos_chatwoot_app';
  SELECT * INTO target FROM pg_database WHERE datname = 'gainos_chatwoot';
  IF target.oid IS NOT NULL AND target.datdba IS DISTINCT FROM app_role.oid THEN
    RAISE EXCEPTION 'gainos_chatwoot exists with a different owner; review the existing database before deployment';
  END IF;
  IF app_role.oid IS NOT NULL AND (
    NOT app_role.rolcanlogin OR app_role.rolsuper OR app_role.rolcreatedb
    OR app_role.rolcreaterole OR app_role.rolreplication OR app_role.rolbypassrls
    OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = app_role.oid)
  ) THEN
    RAISE EXCEPTION 'gainos_chatwoot_app exists with unexpected privileges';
  END IF;
  IF current_setting('gain_saas.chatwoot_db_mode') = 'existing' AND target.oid IS NULL THEN
    RAISE EXCEPTION 'Restore the existing Chatwoot database before starting in existing mode';
  END IF;
END
$check$;

SELECT format('CREATE ROLE gainos_chatwoot_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gainos_chatwoot_app')
\gexec

SELECT NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'gainos_chatwoot') AS create_database
\gset
\if :create_database
CREATE DATABASE gainos_chatwoot OWNER gainos_chatwoot_app;
REVOKE CONNECT ON DATABASE gainos_chatwoot FROM PUBLIC;
\endif
SQL

PGUSER=gainos_chatwoot_app PGPASSWORD="$CHATWOOT_POSTGRES_PASSWORD" \
  psql -Xqw -v ON_ERROR_STOP=1 -d gainos_chatwoot -c 'SELECT 1' >/dev/null

has_tables=$(psql -XqAtw -v ON_ERROR_STOP=1 -d gainos_chatwoot -c \
  "SELECT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public')")
if [ "$CHATWOOT_DATABASE_MODE" = "new" ] && [ "$has_tables" = "f" ]; then
  psql -Xqw -v ON_ERROR_STOP=1 -d gainos_chatwoot <<'SQL'
BEGIN;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
COMMIT;
SQL
fi

extensions=$(psql -XqAtw -v ON_ERROR_STOP=1 -d gainos_chatwoot -c \
  "SELECT count(*) FROM pg_extension WHERE extname IN ('pg_stat_statements', 'pg_trgm', 'pgcrypto', 'vector')")
if [ "$extensions" -ne 4 ]; then
  echo "The target Chatwoot database is missing required extensions" >&2
  exit 1
fi
