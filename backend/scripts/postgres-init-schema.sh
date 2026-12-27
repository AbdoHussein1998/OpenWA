#!/bin/bash
# OpenWA — built-in PostgreSQL schema & pg_cron init.
#
# Mounted at /docker-entrypoint-initdb.d/01-create-schema.sh by docker-compose.yml, so the
# postgres image runs it ONCE on first initialization (before any app migration).
# It creates the configured POSTGRES_SCHEMA (when non-public), sets the database default
# search_path, and enables pg_cron when preloaded in shared_preload_libraries.
#
# Limitation: the postgres image only runs docker-entrypoint-initdb.d scripts on FIRST init.
# An existing postgres-data volume will NOT re-run this script. The application also
# idempotently ensures the pg_cron extension and 6-month TRUNCATE schedule on startup
# (see backend/src/common/services/logging/log-pg-cron.ts).
set -euo pipefail

schema="${POSTGRES_SCHEMA:-public}"

if [ -n "$schema" ] && [ "$schema" != "public" ]; then
  identifier_re='^[A-Za-z_][A-Za-z0-9_]{0,62}$'
  if ! [[ "$schema" =~ $identifier_re ]]; then
    echo "postgres-init-schema: ERROR: POSTGRES_SCHEMA must be a valid Postgres identifier (got '${schema}')." >&2
    exit 1
  fi
  case "$schema" in
    [pP][gG]_*)
      echo "postgres-init-schema: ERROR: POSTGRES_SCHEMA must not use the reserved \"pg_\" prefix (got '${schema}')." >&2
      exit 1
      ;;
  esac

  echo "postgres-init-schema: creating schema '${schema}' and setting default search_path."
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE SCHEMA IF NOT EXISTS "$schema" AUTHORIZATION "$POSTGRES_USER";
ALTER DATABASE "$POSTGRES_DB" SET search_path TO "$schema", public;
SQL
else
  echo "postgres-init-schema: POSTGRES_SCHEMA is '${schema}' (default) — skipping schema creation."
fi

preloaded=$(psql -tAc "SHOW shared_preload_libraries;" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" | tr -d '[:space:]')
if echo ",${preloaded}," | grep -q ",pg_cron,"; then
  echo "postgres-init-schema: enabling pg_cron extension in '${POSTGRES_DB}'."
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE EXTENSION IF NOT EXISTS pg_cron;
SQL
else
  echo "postgres-init-schema: pg_cron is not in shared_preload_libraries ('${preloaded}') — skipping extension init."
fi

echo "postgres-init-schema: done."
