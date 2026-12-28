> **Current delivery behavior (27 December 2026).** The writer signals available offsets immediately. Normal ingestion targets one file. Directory scans handle startup, recovery, final drain and polling fallback. See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

# Phase 5 — Shared `data` Database Operational Log Storage

> **Updated 23 December 2026:** The standalone `application-logs.sqlite` worker database has been retired. Operational logs, spool checkpoints, incident projections, and archive metadata now live directly in the shared **`data`** TypeORM database (PostgreSQL in production, SQLite in single-file local mode), using the exact same entity and migration style as `Session` and `Message`.

## Data flow

`LoggerService` (all levels `fatal` through `trace` by default) → `DailyNdjsonWriter` (non-blocking local spool `.ndjson.open` → `.ndjson`, 24-hour cleanup policy) → `LogStream` (authenticated loopback segment notifications) → `LogHotStorageService` (TypeORM `'data'` DataSource) → `log_events` + `log_ingestion_checkpoints` → `LogDbIncidentService` (`log_incident_*`) → `LogArchiveService` (`log_archives`, unlinks committed sealed files).

There is no database transaction on the `LoggerService` call path; HTTP/WhatsApp execution never blocks on database stalls or recurses into database query logs.

## Entities & migration (`backend/src/modules/logging/entities/`)

All column names are **camelCase** (matching `Session`, `Message`, and `StatusUpdate`), created by dual-dialect migration `backend/src/database/migrations/1798040000000-AddApplicationLoggingTables.ts`:

| Entity | Table | Purpose |
| --- | --- | --- |
| `LogEvent` | `log_events` | Canonical sanitized log rows (`record` text + indexed filter columns; `rowId` monotonic cursor) |
| `LogIngestionCheckpoint` | `log_ingestion_checkpoints` | Per-spool file byte offsets, inode identity, invalid counts, completion flag |
| `LogIncidentProjection` | `log_incident_projection` | Singleton projection cursor (`id = 1`) and `lostRows` counter |
| `LogIncidentScope` | `log_incident_scopes` | Per-scope evidence counter and overflow flag |
| `LogIncidentEvidence` | `log_incident_evidence` | Structured evidence rows (`simple-json`) ordered deterministically |
| `LogIncident` | `log_incidents` | Derived incident summaries (`simple-json`) |
| `LogIncidentLink` | `log_incident_links` | Many-to-many links between incidents and `log_events` |
| `LogArchive` | `log_archives` | Committed sealed-segment metadata (`sha256`, counts, UTC date bounds) |

All eight tables are registered in `DATA_ENTITY_DIRECTORIES` (`backend/src/database/data-entities.ts`) and explicitly excluded from portable config backups in `EXPORT_TABLE_EXCLUSIONS` (`backend/src/modules/infra/export-tables.ts`). Operational log exports remain served via `POST /api/infra/logs/export` and `GET /api/infra/logs/archives/:archiveId/download`.

## Legacy sidecar backfill

On startup, `backfillLegacyHotSqlite()` checks for `<LOG_HOT_STORAGE_DIR || <LOG_ARCHIVE_DIR>/hot>/application-logs.sqlite`. If present, it opens it read-only, idempotently copies `log_events` (`ON CONFLICT ("eventId") DO NOTHING`) and `log_ingestion_checkpoints` into the `'data'` database, lets incidents re-project deterministically from `log_events`, and deletes `application-logs.sqlite`, `-wal`, and `-shm` only after every batch commits cleanly.

## API

All routes remain under `/api/infra/logs` with unscoped admin authentication:

- `GET /api/infra/logs?range=24h&limit=50&...` (default 24h view; explicit `from`/`to` queries span up to `LOG_RETENTION_DAYS * 24` hours, default 180 days / 6 months)
- `GET /api/infra/logs/statistics`, `/events/:eventId`, `/sessions/:id`, `/requests/:id`, `/correlations/:id`, `/stream` (SSE cursor over `log_events.rowId`)
- `GET /api/infra/logs/incidents`, `/incidents/:incidentId` (backed by `log_incident_*` in `'data'`)
- `GET /api/infra/logs/archives`, `/history?dateUtc=YYYY-MM-DD`, `/archives/:archiveId/download` (streams gzipped NDJSON directly from `log_events` in `'data'`)
- `GET /api/infra/logs/status` (adds `storageBackend: 'database'`, `databaseType`, `retentionDays`, `retentionMonths`, `diskRetentionHours`, `retentionMode`, `pgCronJobName`, `pgCronSchedule`, `pgCronRegistered`, `backfill`)

## Settings

| Variable | Default | Valid range |
| --- | --- | --- |
| `LOG_STORAGE_LEVEL` | `trace` | `fatal`, `error`, `warn`, `info`, `debug`, `verbose`, `trace` |
| `LOG_HOT_STORAGE_ENABLED` | `true` | `false` disables DB ingestion/queries |
| `LOG_HOT_RETENTION_HOURS` | `24` | `24–168` (default Explorer query window) |
| `LOG_DISK_RETENTION_HOURS` | `24` | `1–24` (local cleanup policy) |
| `LOG_RETENTION_DAYS` | `180` | `1–365` (fallback rolling DB retention when `pg_cron` is absent) |
| `LOG_DB_TRUNCATE_MONTHS` | `6` | `1–12` (`pg_cron` retention cadence metadata) |
| `LOG_PG_CRON_ENABLED` | `true` | `false` disables automatic `pg_cron` registration |
| `LOG_PG_CRON_SCHEDULE` | `0 0 1 */6 *` | Valid 5-field cron expression |
| `LOG_INDEX_INTERVAL_MS` | `1000` | Maintenance and fallback polling, `250–60000` |
| `LOG_INDEX_BATCH_SIZE` | `500` | Recovery and polling, `1–1000` |
| `LOG_QUERY_TIMEOUT_MS` | `5000` | `500–60000` |
