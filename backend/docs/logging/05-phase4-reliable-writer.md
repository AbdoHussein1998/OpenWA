# Phase 4 — Reliable logging writer

## Scope

Built against the latest `src.zip` plus the exact Phase 1, 2 and 3 patch ZIPs. Preserve the logger API, sanitized V2 event envelope, context propagation, console/storage thresholds, archive database tables, access control and existing exit codes. Introduce no business state transitions, session recovery changes or new dependencies.

## Execution model

`LoggerService` → sanitized/bounded record → `LogPriorityBuffer` → one serial asynchronous writer → exclusive `.ndjson.open` file → sync/close/rename → immutable `.ndjson` → continuous spool ingestor → shared `data` database (`log_events`, `log_ingestion_checkpoints`, `log_incident_*`, `log_archives`; PostgreSQL or SQLite) → 24-hour disk removal.

FATAL (when enabled) bypasses the queue and writes a separate exclusive one-record segment synchronously, using the same event identity and sanitizer. The normal console path remains separate. There is no second queued copy. Actual uncaught exceptions use the existing `uncaughtExceptionMonitor` (not a swallowing handler); bootstrap errors and the second shutdown signal use the same fatal path. Existing unhandled rejection policy is unchanged. Node's own crash print can still include unsanitized exception text on stderr; application log persistence is sanitized, but OS/container stderr must have appropriately restricted access.

## Queue and loss accounting

- FIFO order for ordinary admitted events; severity determines admission/eviction, not write ordering. FATAL synchronous writes may precede older queued events on disk; use event timestamps/boot/sequence for ordering.
- WARN/ERROR (and FATAL if emergency disabled) may use the full queue capacity. INFO and lower cannot consume the reserved bytes. An incoming event can evict oldest events of strictly lower severity, starting with TRACE. No evictions if insufficient capacity can be reclaimed. Never evict in-flight records.
- Queue charge = serialized bytes + 256 bytes bookkeeping allowance, including the in-flight record. This is a bounded logical budget, not a strict V8 heap/RSS guarantee. One record may be up to 32 KiB. Each admission serializes before enqueuing.
- Async filesystem open failures retain the charged in-flight record; automatic retry uses a configured interval. Partial/uncertain write errors count the affected record as dropped, retain the segment in quarantine (or `.open` if rename fails), and continue with a fresh segment after retry. Previously written records in an uncertain segment are not counted as confirmed losses; monitor `uncertainSegments` and review evidence.
- Successful write syscall increments `writtenEvents`; this does not prove fsync completed. File sync occurs periodically and at sealing. `acceptedEvents` counts accepted queue submissions plus successfully persisted emergency records; an accepted queued record may later be evicted. `droppedByLevel` includes evicted and rejected entries and uncertain write attempts. All counters are process-local and reset on boot.
- Writer errors are reported using static stderr reason codes, avoiding logger recursion. Queue overflow and write failures are rate-limited. No unconditional guarantee of zero critical loss: disk failure, saturation of critical events, process kill and filesystem stalls can still lose evidence.

## Rotation and ownership

Legacy sealed files: `YYYY-MM-DD.INSTANCE.BOOT.ndjson`.
New files: `YYYY-MM-DD.INSTANCE.BOOT.SEGMENT_UUID.ndjson[.open|.quarantine]`.

Create with exclusive `wx` and restrictive permissions. One ordinary segment per writer. Rotate on record UTC-day change, configured file size or configured segment age; periodic maintenance also handles idle expiry. Age is measured from file creation, not wall-clock hour alignment. Before publishing sealed names, sync and close the file, then rename within the same directory. The archiver accepts only prior-day sealed names; current-day sealed files stay on disk to preserve `/today`. Current-day reader reads both sealed and open names, tolerates a concurrent rename, ignores malformed records and sorts by timestamp, boot, sequence and event ID with bounded result count. It remains a best-effort scan rather than a snapshot. Historical database search and compression remain unchanged (including the existing 50-segment search cap; Phase 5/6 will address this).

The directory must be owned by the application account and protected from untrusted writers; exclusive create and suffixes are not a defense against malicious filesystem modification. File sync does not guarantee directory-entry persistence after a host/power failure. `SIGKILL`, OOM, process abort before handlers, storage failure and power loss cannot be captured reliably by in-process logic. Monitor external OS/container logs as well.

## Recovery runbook

- `.open` files may belong to a live process, including a process on another host sharing a volume. Never infer ownership expiry from age or file timestamps alone. Do not automatically rename them.
- After a crash, inspect `writer.openFiles`, `writer.unsealedBytes`, `writer.quarantineFiles` and `writer.uncertainSegments`. `openFiles` includes live and orphan files; it is not an orphan count.
- Stop **all** backend writers and archive consumers sharing the volume and verify they are stopped. Back up the entire spool. For an orphan `.open` file, validate every complete JSON line, UTC date, bounded size and final newline, using a read-only copy first. If all records are complete, an operator may remove only the `.open` suffix after verifying the sealed destination is absent. Do not edit the source or overwrite a sealed name. Restart only after validation. If torn/corrupt, keep the original and defer automated salvage/quarantine replay to Phase 6. Do not rename a torn segment to sealed: it can block the old oldest-first archiver. Existing already-sealed corrupt files still use legacy retry logic; Phase 6 will improve it.
- On `ENOSPC` or permission failure, free disk/repair permissions externally and inspect queue counters. Never delete unarchived evidence silently. Disk capacity budgets and automated retention beyond the existing archive policy are Phase 6 work.

## Shutdown

The archive service performs a bounded flush during Nest module destroy. `ShutdownService` emits the final teardown outcome and performs another bounded flush before `process.exit`, because later lifecycle hooks can log after the archive hook. Fatal bootstrap also performs a bounded final flush after teardown. Timeout bounds the wait, not cancellation of an OS filesystem operation. Existing exit semantics remain 0/1/130; an incomplete flush is reported to stderr, not used to redefine teardown success. Two flush waits can add to the shutdown grace; configure the container termination deadline accordingly. The second signal still exits immediately after best-effort fatal persistence (synchronous I/O can itself stall). No changes to existing teardown timeout policy.

## Configuration

| Variable | Default | Valid range |
|---|---:|---|
| LOG_MAX_QUEUE_SIZE_MB | 32 | 1–256 MiB |
| LOG_CRITICAL_QUEUE_RESERVE_MB | 4 | 1–128 MiB, effective cap half queue |
| LOG_ROTATION_INTERVAL_MINUTES | 60 | 1–1440 |
| LOG_SEGMENT_MAX_SIZE_MB | 64 | 1–1024 MiB |
| LOG_FLUSH_INTERVAL_MS | 1000 | 100–60000 ms |
| LOG_SHUTDOWN_FLUSH_TIMEOUT_MS | 5000 | 100–60000 ms |
| LOG_WRITE_RETRY_INTERVAL_MS | 1000 | 100–60000 ms |
| LOG_CRASH_PERSISTENCE_ENABLED | true | false disables synchronous fatal sink |

Invalid integer settings fall back to defaults. No runtime dashboard changes; restart to apply. All settings are operator tuning defaults, not benchmarked capacity requirements.

## Status and further work

The existing administrator `/infra/logs/status` returns its original properties plus `writer` (directory omitted): queueBytes/queueCapacityBytes/queuedEvents, droppedByLevel, acceptedEvents, writtenEvents, writeFailures, emergencyWritten/emergencyFailures, uncertainSegments, openFiles/quarantineFiles/unsealedBytes, scanFailed, lastFailure, boot/instance. `backlogBytes` still counts prior-day sealed files only. This is process-level health, not centralized Prometheus metrics; dedicated metrics/infrastructure coverage is planned in Phase 8. A past failure may be reflected in counters and `lastFailure` even if writerFailed is now false.

Phase 5/6 (updated 23 December 2026): operational logs are now stored in the shared `data` TypeORM database (`modules/logging/entities/`, dual-dialect migration `1798040000000-AddApplicationLoggingTables.ts`). Local NDJSON spool files are capped at 24 hours on disk and removed after verified commit into `log_events` and `log_archives`; database rows live 6 months (`pg_cron` `TRUNCATE` when available, rolling `DELETE` fallback otherwise).

## Verification evidence

Node 22.16.0 standalone suite: 17 preceding tests plus 10 Phase 4 tests. New tests exercise real filesystem writes and rotation, separate writers, severity admission, blocked directory recovery, injected partial write (ENOSPC), timed flush, real child-process fatal exception exit, fatal bootstrap exit and actual archive discovery/current-day reader with DI/ORM decorators stubbed. Core writer and monitor/bootstrap files passed isolated strict TypeScript checks. Full application build, real archive database integration, real disk exhaustion, production throughput and complete Jest suite were not available from the source-only upload.
