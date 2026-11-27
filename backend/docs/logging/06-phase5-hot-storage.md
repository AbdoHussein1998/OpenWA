# Phase 5 implementation contract

## Data flow

Phase 4 NDJSON writer → persistent spool → dedicated Node worker → SQLite WAL index → admin-only query. There is no SQLite transaction on the logging call path. The same original event ID is used for both spool and historical archive ingest. Legacy V1 and V2 records are supported; records missing a valid ID, severity or timestamp are counted as invalid rather than assigned invented identities. Existing spool/archive records are treated as trusted, already-sanitized output; protect these directories against arbitrary writes. No raw application payloads are introduced by this phase.

The worker scans active, sealed, and quarantined sources whose UTC dates overlap the hot window. It reads up to 256 KiB per segment/pass and 8 MiB per scan; up to the configured number of records is committed in each transaction. A source's stable filename (without `.open` / `.quarantine` suffix) and device/inode identity distinguish its checkpoint. Partial trailing active records are not indexed until a newline arrives. Oversized, malformed or torn sealed/quarantined records are counted; valid records are recovered without mutating original evidence. A renamed or missing file is revisited; replacement/truncation is reported as a source scan failure rather than silently resetting a checkpoint. Source enumeration itself is proportional to the number of files; capacity and orphan management are Phase 6 work.

Each batch inserts records with `ON CONFLICT(event_id) DO NOTHING` and advances its byte checkpoint in the same SQLite transaction. This provides at-least-once reads/idempotent indexed writes, not exactly-once physical logging. WAL and FULL synchronous commits are enabled in the isolated database. The schema has its own `user_version` (1), indexes on time/session/incident/correlation/request/level/component, and checkpoint table. Additional filters are exact equality predicates; benchmark before creating further indexes. The DB uses secure_delete for row cleanup but that is not a guarantee of forensic erasure from disks, WAL, backups or archives.

## Retention and archive migration

The query uses an exact rolling interval, with 24-hour default and configurable 24–168h maximum lookback. Physical row cleanup permits 5 minutes of grace for pagination and deletes up to 5,000 rows per pass. SQLite can reuse freed pages; file size need not shrink. This is not a hard disk quota. Prior-day source files are archived on the existing schedule, but retained until their UTC date is older than the hot window plus grace. Committed archives are also protected from legacy retention while needed by the index. This temporarily duplicates storage and may extend a one-day historical retention setting. The prior-day backlog count includes already archived retained sources; Phase 6 should separate this from upload backlog.

Existing completed archives are traversed using uncapped keyset pages (16 rows per request). At most one unindexed archive is imported per background step. A full existing checksum verification precedes import; decompressed bytes, newline count and SHA-256 are checked again before the completion marker. Each batch is independently committed and replayed idempotently after interruptions; the marker is not committed on incomplete import. The archive is assumed immutable after commit. Legacy archival failures retain their existing oldest-first behavior; a corrupt archive may delay backfill until Phase 6 isolation. Live spool indexing continues independently. Archive verification/reading still uses the existing main DB and can impose background I/O; no production load test has been run.

## API

`GET /api/infra/logs?range=24h&limit=50&sessionId=S1&level=error`

`GET /api/infra/logs?from=2026-11-23T13:00:00Z&to=2026-11-24T13:00:00Z` (must be within the configured lookback relative to the actual server clock).

Optional exact filters: level, component, eventType, sessionId, incidentId, correlationId, requestId, operationId, engineGenerationId, connectionAttemptId, browserInstanceId, browserProviderId, proxyId, jobId, installationId, errorCode, status, bootId. Identifier filter values accept safe tokens up to 160 characters. Invalid timestamps, invalid filters and cursor mismatch return 400. Query `limit` accepts 1–1000 (default request 200), but actual page size is capped at 64 for a bounded payload (~4 MiB for the maximum legacy 64 KiB line). Response returns `limitApplied`, `events`, `nextCursor`, `from`, `to`, `snapshot`, `coverage`. Continue with the same filters, range and cursor; limit can vary. A row-ID upper watermark excludes new inserts from later pages. Ordering is descending timestamp, boot ID, sequence number and event ID. This is not a held database transaction across requests; retention can remove rows during long pagination, and cursors must be restarted after rebuilding the index. A cursor is opaque pagination state, not an authorization token.

All routes retain the existing controller's unscoped admin guard. Existing legacy routes and archive downloads are unchanged. `hotStorage` is additive to `/status`. The frontend need not change immediately. `coverage.completeness` is `partial` or `best_effort` (never a guarantee of completeness); `scanAgeMs` is scan freshness, not true end-to-end event lag; `lastIndexedEventAt` is the newest event timestamp, not a completeness watermark. Known queue backlog, failures, drops, bad records, uncertain files and incomplete archive sweep appear as issues. Historical drops before a process restart and lost/unwritten evidence cannot be reconstructed. An open file with no partial record can be an orphan; orphan ownership proof remains Phase 6. 503 is returned while unavailable/busy. The worker allows up to eight outstanding RPCs, enforces a timeout (terminates/restarts worker if exceeded), and uses 128 MiB V8 old-generation limit; native allocations are not covered. The service retries failures and does not prevent app boot.

## Settings

| Variable | Default | Valid range |
| --- | --- | --- |
| LOG_HOT_STORAGE_ENABLED | true | false disables |
| LOG_HOT_STORAGE_DIR | `<LOG_ARCHIVE_DIR>/hot` | trusted local persistent directory |
| LOG_HOT_RETENTION_HOURS | 24 | 24–168 |
| LOG_INDEX_INTERVAL_MS | 1000 | 250–60000 |
| LOG_INDEX_BATCH_SIZE | 500 | 1–1000 |
| LOG_SQLITE_BUSY_TIMEOUT_MS | 5000 | 100–30000 |
| LOG_QUERY_TIMEOUT_MS | 5000 | 500–60000 |

Invalid numeric values use validated defaults. Worker timeout includes queue wait and index maintenance; a slow storage system may require adjustment. This is a single-deployment design; distributed log aggregation, global quotas, automatic orphan recovery, incident classification, live streaming and frontend are out of scope.

## Test evidence

36 standalone tests passed (27 from previous phases + nine Phase 5). Phase 5 uses real temporary SQLite databases with Node 22 built-in SQLite as a compatible test driver and a real worker protocol test. Core TypeScript strict checking and changed-file syntax transpilation passed. The full NestJS build, actual better-sqlite3 worker binding, real TypeORM archive integration, Windows filesystem behavior, multi-replica operation and load benchmarks require the complete repository/runtime. Validate with actual staging logs across UTC midnight before production rollout.
