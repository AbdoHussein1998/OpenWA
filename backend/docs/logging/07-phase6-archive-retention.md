> **Current delivery behavior (27 December 2026).** Cleanup runs independently every five minutes by default, including during socket outages. The 24-hour policy governs stale local storage. A pending commit or storage failure can delay removal. See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

# Phase 6 — Spool Lifecycle, Database Archives, and 6-Month `pg_cron` Retention

> **Updated 23 December 2026:** The filesystem-only `cold/` archive catalog (`LogArchiveCatalog`) has been superseded by the shared **`data`** database (`log_events` + `log_archives`). Local disk holds NDJSON spool segments as a recovery buffer under a **24-hour** policy, while database rows live for **6 months** and are truncated every 6 months via PostgreSQL `pg_cron`.

## Lifecycle and state transitions

`LoggerService (all levels)` → priority writer → `.ndjson.open` → WebSocket offset notifications → `LogHotStorageService` commits batches to `log_events` + `log_ingestion_checkpoints` → writer seals `.ndjson` → ingestion confirms EOF (`complete = true`) → `LogArchiveService` inserts `log_archives` metadata → local sealed `.ndjson` file is unlinked.

- **24-hour local cleanup policy (`LOG_DISK_RETENTION_HOURS=24`):**
  - Sealed `.ndjson` files are deleted immediately after both `log_ingestion_checkpoints.complete = true` and the `log_archives` row commit.
  - Orphan `.open` files from other boots older than 24 hours are quarantined, salvaged, ingested, archived, and removed.
  - Stale `.quarantine`, `.recovery.json`, and `.owner` markers older than 24 hours are removed once recovered data is committed in the database.
  - Legacy `cold/*.ndjson.gz` + `.archive.json` files are imported idempotently into `log_events` + `log_archives` and then removed.
- **6-month database retention (`LOG_DB_TRUNCATE_MONTHS=6`, `LOG_RETENTION_DAYS=180`):**
  - Built-in PostgreSQL builds from `backend/docker/postgres-pgcron.Dockerfile` (`postgres:16-bookworm` + `postgresql-16-cron`) and starts with `-c shared_preload_libraries=pg_cron -c cron.database_name=${DATABASE_NAME:-al-hakim}`. By default, leave `DATABASE_*` and `COMPOSE_PROFILES` unset in `.env` so the app starts on SQLite (`/app/data/al-hakim.sqlite`) and remains switchable to PostgreSQL from the Dashboard Infrastructure page (`DockerService` checks for the locally built `al-hakim-postgres-pgcron:16` image before pulling). If pinning PostgreSQL via `.env`, also set `COMPOSE_PROFILES=postgres` (or pass `--profile postgres`).
  - `backend/scripts/postgres-init-schema.sh` creates the `pg_cron` extension on first initialization when preloaded.
  - On startup, `ensureLogPgCronJob()` idempotently verifies/enables `pg_cron` and registers cron job **`al_hakim_log_truncate_6m`** on schedule **`0 0 1 */6 *`** (UTC):
    ```sql
    TRUNCATE TABLE "<schema>"."log_incident_links", "<schema>"."log_incidents",
      "<schema>"."log_incident_evidence", "<schema>"."log_incident_scopes",
      "<schema>"."log_events", "<schema>"."log_archives" RESTART IDENTITY;
    UPDATE "<schema>"."log_incident_projection" SET "cursor" = 0, "lostRows" = 0 WHERE "id" = 1;
    ```
  - `log_ingestion_checkpoints` is retained across `TRUNCATE` (and pruned separately after 48 hours once spool files are gone) so active spool tailing never duplicates committed offsets.
  - **Graceful fallback:** On SQLite or external PostgreSQL instances without `pg_cron` preloaded/permitted, `retentionMode` reports `rolling-delete` and periodic maintenance deletes expired rows older than `LOG_RETENTION_DAYS` (default `180` days) in bounded batches.

## Archive downloads and history queries

- `GET /api/infra/logs/archives` lists committed `log_archives` rows from the `'data'` database.
- `GET /api/infra/logs/history?dateUtc=YYYY-MM-DD` queries `log_events` directly for that UTC day.
- `GET /api/infra/logs/archives/:archiveId/download` streams gzipped NDJSON generated on-the-fly from `log_events` matching that archive's UTC day and `bootId`. No `cold/` files are required after the 24-hour disk window expires.

## Capacity and safety

- Normal writer admission continues to enforce `LOG_SPOOL_MAX_SIZE_MB`, `LOG_DISK_MIN_FREE_MB`, and `LOG_QUARANTINE_MAX_SIZE_MB` with priority reservation for `warn`/`error`/`fatal`.
- `export-tables.ts` excludes all 8 logging tables from `/api/infra/data/export` so operational logs cannot bloat or 413 config backups.
- Database backup/restore of PostgreSQL automatically covers operational logs and incident history alongside `sessions` and `messages`.
