#!/bin/sh
set -eu

state=$(PGPASSWORD="$POSTGRES_PASSWORD" psql -XqAtw -v ON_ERROR_STOP=1 \
  -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USERNAME" -d "$POSTGRES_DATABASE" <<'SQL'
SELECT CASE
  WHEN to_regclass('public.schema_migrations') IS NOT NULL
    AND to_regclass('public.accounts') IS NOT NULL
    AND to_regclass('public.conversations') IS NOT NULL
    AND to_regclass('public.messages') IS NOT NULL THEN 'initialized'
  WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') THEN 'partial'
  ELSE 'empty'
END;
SQL
)

case "$state:$CHATWOOT_DATABASE_MODE" in
  initialized:new|initialized:existing)
    exec bundle exec rails db:abort_if_pending_migrations
    ;;
  empty:new)
    exec bundle exec rails db:chatwoot_prepare
    ;;
  *)
    echo "Chatwoot database state '$state' is incompatible with mode '$CHATWOOT_DATABASE_MODE'; verify the migration before starting" >&2
    exit 1
    ;;
esac
