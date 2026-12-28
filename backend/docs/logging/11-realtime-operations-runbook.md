# Operational logging runbook

For missing events, unexplained incidents or overlapping downloads, use the [logging table guide and read-only diagnostic queries](12-logging-tables-and-agent-diagnostics.md).

## Verify delivery

1. Open Infrastructure → Logging → Overview as an administrator or query `GET /api/infra/logs/status` with existing unscoped admin credentials. Check `hotStorage.available`, `hotStorage.issues` and `hotStorage.stream`. The overview refreshes status every ten seconds while visible.
2. Check `mode` (websocket, reconnecting, polling or disabled), `connected`, `pendingRecords`, `pendingBytes`, `inFlight`, `reconnects` and `recovery`. Pending counters cover the in-memory transport only. During a disconnect, consult file backlog, failed files and writer counters too.
3. Generate a harmless test event in staging and search for its ID. `lastAckAt` is the last acknowledged notification. `latencyMs` measures the oldest included notification through acknowledgement. A quiet system can have an old acknowledgement. Recovery and direct shutdown commits do not generate socket acknowledgements.
4. Inspect `lastCleanupAt` and archive errors. Verify sealed files become eligible only after confirmed ingestion and committed archive metadata. An active file can remain until rotation. The default Explorer 24-hour filter is independent of disk cleanup.

## Diagnose delays and recovery

- For rising reconnect counts, check local loopback availability, database errors, locks, transaction latency and disk access. No public port or reverse proxy is required. Check for `log_db_ingest_unavailable` in restricted process diagnostics.
- For persistent backlog, compare checkpoint progress with spool size and free space. Restore database connectivity and allow replay. Preserve the spool, quarantine files and owner markers. Never remove an active segment or reset a checkpoint to clear an alert.
- After a controlled stop, inspect stderr for `log_database_drain_incomplete`, `log_database_drain_failed` or `log_shutdown_flush_incomplete`. Verify the last event IDs in the database and check late teardown logs again after restart. Confirm the orchestrator's grace period covers application teardown and logging waits.
- Test forced termination only against disposable databases and copied volumes. Compare IDs after restart. Validate duplicate protection, rollback during database failure, incomplete lines, storage pressure and cleanup across the 24-hour boundary.

## Verification and rollback

From `backend` run `npm run build`, then `node scripts/logging/realtime-benchmark.cjs`. Repeat with `LOG_STREAM_ENABLED=false`. The script uses a temporary spool, in-memory SQLite and 20 sequential samples per severity. It measures writer submission through query visibility, including sampling overhead. Run `npx --no-install jest --runInBand log-realtime log-db-storage` for transaction and recovery checks. Run `node scripts/logging/realtime-recovery.cjs` to terminate a disposable writer after a successful append and verify that two ingestion starts produce exactly one database record.

On Windows with Node 24.21.0, a local smoke run showed p95 INFO / ERROR of 125 / 16 ms with streaming and 1015 / 1021 ms with polling, with zero reported drops. These numbers do not establish production throughput or PostgreSQL latency. Repeat on staging with representative concurrency, API latency, CPU, event-loop and disk monitoring.

To roll back, set `LOG_STREAM_ENABLED=false` and recreate the API using the same database and persistent volume. Check `mode=polling` and verify a new event plus outstanding records. Restore true and restart to re-enable streaming. Do not delete files, change schema or reset offsets.
