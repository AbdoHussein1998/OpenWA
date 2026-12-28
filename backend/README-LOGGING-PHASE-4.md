> **Current deployment.** See [streaming and shutdown](docs/logging/10-realtime-streaming-and-shutdown.md) and the [operations runbook](docs/logging/11-realtime-operations-runbook.md). The patch instructions below are historical. Use the checked-in lockfile, including the direct `ws` dependency. The current shutdown budget defaults to 10 seconds.

> **Update (23 December 2026):** Operational logs are now persisted in the shared **`data`** TypeORM database (PostgreSQL with `pg_cron` 6-month `TRUNCATE`, or SQLite in local mode), following the same entity pattern as `Session` and `Message`. Local NDJSON spool files are retained for at most 24 hours and deleted once committed in `log_events` and `log_archives`; the standalone `application-logs.sqlite` sidecar is retired. See `docs/logging/06-phase5-hot-storage.md` and `docs/logging/07-phase6-archive-retention.md`.

# Logging Engine V2 — Phase 4: reliable writer

Apply this additive/replacement patch at the backend repository root **after Phases 1–3**. Stop all backend processes sharing the log spool before upgrading; do not mix pre-Phase-4 and Phase-4 writers against a shared spool. Preserve the existing spool and database, and back them up before deployment. No new packages or database migrations are required. Node 22 is the verified test runtime.

## Optional environment settings

```dotenv
LOG_MAX_QUEUE_SIZE_MB=32
LOG_CRITICAL_QUEUE_RESERVE_MB=4
LOG_ROTATION_INTERVAL_MINUTES=60
LOG_SEGMENT_MAX_SIZE_MB=64
LOG_FLUSH_INTERVAL_MS=1000
LOG_SHUTDOWN_FLUSH_TIMEOUT_MS=10000
LOG_WRITE_RETRY_INTERVAL_MS=1000
LOG_CRASH_PERSISTENCE_ENABLED=true
```

Existing `LOG_ARCHIVE_DIR`, `LOG_STORAGE_LEVEL`, `LOG_LEVEL`, `LOG_RETENTION_DAYS` and Phase 2 settings are preserved. The new defaults apply without editing `.env`. Settings are read when the process-wide writer is constructed. See `docs/logging/05-phase4-reliable-writer.md` for ranges, failure policy and deployment details.

## Verification

```bash
node --test scripts/logging/phase1.test.cjs scripts/logging/phase2.test.cjs scripts/logging/phase3.test.cjs scripts/logging/phase4.test.cjs
npx --no-install jest --runInBand --runTestsByPath src/common/services/shutdown.service.spec.ts src/config/bootstrap-fatal.spec.ts src/config/process-error-monitor.spec.ts src/common/services/logging/logging-v2-contract.spec.ts
npm run build
```

Use your normal package manager/build command. Standalone tests require the existing TypeScript dev dependency. The source-only upload does not contain the package manifest, lockfile or Jest configuration; full Nest/Jest/SQLite integration must be run in the repository.

Inspect `GET /api/infra/logs/status` (admin/unscoped key). Existing fields are retained; `writer` adds queue, failure, emergency and unsealed-file counters. Observe `GET /api/infra/logs/today` after rotating segments and validate existing archive downloads. Stop/restart a staging backend, and verify no live files are archived. Use a staging filesystem for failure injection.

## Rollback

Stop all writers first. Preserve the entire Phase 4 spool and DB. Old writers/readers do not recognize new segmented names, so do not blindly overwrite or rename them. Restore the prior application code from version control, keep Phase 4 files backed up and separate, and retain a Phase 4-compatible reader/recovery procedure for collected evidence. Do not delete new files to make old status appear healthy. Legacy database archives remain readable; no DB schema rollback is needed.
