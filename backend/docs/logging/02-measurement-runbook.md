> **Current delivery behavior (27 December 2026).** Measure submission through database visibility separately from SSE refresh. Compare enabled and disabled streaming using the [benchmark procedure](11-realtime-operations-runbook.md). See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

> **Update (23 December 2026):** Operational logs are stored in the shared **`data`** database (`log_events`, `log_incidents*`, `log_archives`; PostgreSQL in production with `pg_cron` 6-month `TRUNCATE`, SQLite in single-file local mode). Local NDJSON spool files serve solely as a crash-safe write buffer with a strict 24-hour disk lifetime. Measure spool disk overhead only over that 24-hour buffer and measure 6-month log table growth on the shared `data` database.

# Phase 1 — baseline measurement runbook

## Install and run

Apply the patch at the backend repository root (the directory containing `src`, `package.json` and lockfile). No new dependency is required beyond the project's TypeScript dev dependency, and scripts use Node built-ins. Use the repository's normal package manager and locked dependency installation; do not substitute a new lockfile.

```sh
node scripts/logging/inventory.cjs src > docs/logging/inventory-local.json
node --test scripts/logging/phase1.test.cjs
```

PowerShell commands are identical. If the project installs TypeScript via a different workspace layout, run with its normal module resolution or set `NODE_PATH` to the installed TypeScript's parent `node_modules` directory. Do not install an arbitrary global version just for the inventory.

Run the normal backend test command; if Jest is available through the project package manager, example (adapt to existing configuration):

```sh
npx --no-install jest --runInBand --runTestsByPath src/common/services/logging/logging-v1-contract.spec.ts src/common/services/logger.service.spec.ts src/common/services/logging/log-sanitizer.spec.ts src/common/services/request-context.spec.ts src/common/middleware/request-context.middleware.spec.ts
```

The new Jest suite mocks the writer and console; it will not create log files. Existing tests are unchanged and may use the real singleton writer; run with an isolated disposable spool via `LOG_ARCHIVE_DIR` set before the test process starts. Run the full project regression suite afterward. No package.json, Jest config or tsconfig is supplied here, so these commands are examples for the actual checkout, not claims of executed Jest tests.

## Capture a representative baseline

Use a staging deployment with the same app revision, DB configuration, storage filesystem, Node version and representative session count as production. Do not change log thresholds, retention or DB logging for the baseline. Avoid any real customer data in synthetic traffic; avoid failure injection against production.

1. Record build/revision, deployment topology, CPU/RAM, disk type, Node version, configured log levels, session count, and exact UTC observation window. Never record secrets or env dumps.
2. Run a warmup, then steady traffic and a controlled reconnect burst in staging. Measure API request p50/p95/p99 latency, throughput, error rate, event-loop lag if exposed, Node RSS/heap and CPU. Repeat using identical workload after each relevant phase. Use existing request metrics and deployment monitoring (e.g. `docker stats --no-stream` sampled repeatedly if Docker is the deployment). No load generator is imposed; use existing test infrastructure and safe representative requests. Collect baseline for a normal 24-hour period as well if possible.
3. Query existing admin `/api/infra/logs/status` at beginning/end: backlog bytes, pending dates, dropped events, writer failure, database availability, archive health. Store only sanitized aggregate observations. Measure existing `/today` and `/history` response latency with the same session/date/filter/limit on each repetition; do not compare them as if they provide complete 24h queries.
4. Collect immutable copies of relevant NDJSON segments into a restricted snapshot directory; obtain a consistent copy using deployment-supported snapshots or a staging graceful shutdown. Do not read actively changing files with the measurement script. Prior-day archives can be downloaded through existing admin API and decompressed in a protected scratch directory; do not mix duplicate spool/archive copies. The script does not read the production database or download anything. Retain originals untouched. Treat log files as sensitive even though they are sanitized.
5. Run the aggregate-only analyzer, with explicit UTC observation bounds (`from` inclusive, `to` exclusive), on every relevant snapshot file. Example:

```sh
node scripts/logging/spool-baseline.cjs 2026-11-23T12:00:00Z 2026-11-24T12:00:00Z snapshot/day1.ndjson snapshot/day2.ndjson > baseline.json
```

The script reports observed record count/rate, serialized bytes, average/max record size, severity counts, identifier presence, malformed/oversized/unterminated lines and first/last observed timestamps. It limits per-line buffering to 64 KiB, counts only complete newline-terminated records, refuses changed snapshots, and does not emit messages, actual identifiers or raw records. It deduplicates identical resolved paths, not duplicate records across different files. Coverage must be established independently from the archive list and writer status; gaps, dropped records, and unsupplied files are not inferred. Identifier presence does not prove correct correlation. `scannedBytes` includes all input bytes; `recordBytesInWindow` includes newline bytes for accepted records only. The tool deliberately does not measure app latency or CPU/RSS by reading logs.

6. Record compressed archive sizes and main DB/storage growth from safe deployment metrics or consistent snapshots. Measure total spool size separately. Never copy a live SQLite DB without the relevant WAL-consistent backup mechanism.

## Results worksheet (not measured yet)

| Metric | Steady | Reconnect burst | Collection method |
|---|---|---|---|
| Active sessions / requests per second | Pending | Pending | Existing metrics/load driver |
| API p50/p95/p99 | Pending | Pending | Existing metrics/load driver |
| API error rate | Pending | Pending | Existing metrics/load driver |
| Node CPU / RSS / heap | Pending | Pending | Deployment monitoring |
| Event-loop p95/p99 delay | Pending | Pending | Existing instrumentation if available |
| Observed log records/sec and bytes/sec | Pending | Pending | Spool analyzer |
| Mean/max serialized bytes | Pending | Pending | Spool analyzer |
| Dropped events delta / writer health | Pending | Pending | Existing admin status |
| Spool backlog / disk free space | Pending | Pending | Admin status/deployment |
| Archive compressed bytes / DB growth | Pending | Pending | Archive metadata/consistent snapshots |
| Query latency p95 (`today` / `history`) | Pending | Pending | Repeated admin queries |

Use captured rates and archive sizes to set V2 storage budgets; include hot index overhead, spool duplication, SQLite WAL, exports, quarantine, and reserve disk capacity. Proposed acceptance goals from the master plan (not measured): common indexed queries p95 <500 ms, normal indexing lag <2s, representative API latency overhead <5%, no WARN/ERROR drops under agreed normal load. Define exact workload and hardware before treating targets as binding.

## Verify phase completion

The patch does not change any production TypeScript file. Review archive provenance in `01-baseline-and-contract.md`; run tests and attach sanitized benchmark results before marking Phase 1 fully accepted. Rollback: remove only the eight added files listed in root README; no schema, settings, data or runtime rollback is necessary.
