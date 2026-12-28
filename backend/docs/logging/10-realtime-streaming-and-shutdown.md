# Real-time operational logging

The writer sends the name and byte offset of a local segment through an authenticated loopback WebSocket. The shared TypeORM data connection commits complete records and their checkpoint together. SQLite and PostgreSQL use the same path. There is no public socket, new container, schema migration or change to the browser SSE feed.

```mermaid
flowchart LR
  W[Sanitized writer] --> F[Persistent NDJSON]
  W -->|After append| C[Socket client]
  C -->|Segment and offset| S[Loopback gateway]
  S --> I[Targeted ingestion]
  F --> I
  I --> D[(Events and checkpoints)]
  D -->|Committed offset| C
  F --> R[Recovery scan]
  R --> I
  D --> A[Archive metadata]
  A --> X[Independent cleanup]
```

## Delivery contract

- `log-writer.ts` sends notifications after complete appends, sealing, quarantine and synchronous fatal persistence. Sanitization, event IDs, boot identity, sequence numbers and correlation fields remain in the original bounded record. An append may precede file synchronization.
- `log-stream.ts` owns both endpoints. A random per-process bearer credential protects an ephemeral 127.0.0.1 port. No credential is sent to the dashboard. Frames are capped at 1 KiB. The v1 request carries `v`, `id`, `name` and `offset`. The receiver checks the outstanding request, safe integer offset and permitted segment name. Log text and arbitrary paths are excluded.
- The client combines notifications by segment and sends one request at a time. WARN, ERROR, FATAL and seal requests trigger immediate dispatch when the connection is free. Other records wait up to the batching interval unless a size or count threshold is reached. Outstanding work can increase latency. Capacity pressure at 256 pending segments triggers reconciliation.
- `log-hot-storage.service.ts` reads only the named file from its checkpoint through the available offset in bounded chunks. It commits records and offsets in one transaction. The response carries `id` and committed `offset`. This confirms processing through that byte position. Malformed or expired records still follow existing validation and retention rules. Event ID conflicts are ignored on replay.
- The client reconnects with exponential backoff on disconnect, ingest failure or missing acknowledgement. Startup, reconnection and offline fallback use directory scans. The normal maintenance timer still updates incidents, statistics and retention. Ingestion and maintenance share a serialized queue to avoid overlapping transactions on SQLite. Slow maintenance can delay delivery.
- The archive service runs separately every five minutes by default. Eligible sealed segments can leave disk before 24 hours after checkpoint completion and archive metadata commit. The 24-hour policy also governs stale-file handling. Failed delivery can extend local residence. Never assume a fixed deletion deadline during an outage. Keep the persistent data volume across restarts.

## Shutdown and failure boundaries

The Nest `beforeApplicationShutdown` hook runs after module destruction and before TypeORM closes. It stops new notifications, waits for queued work, flushes and seals the writer, then directly reconciles persisted records against the database until complete, stalled or timed out. This final pass bypasses the socket so shutdown can finish during a disconnect. A timeout bounds the wait and cannot cancel outstanding OS or database work. The existing post-close writer flush preserves late teardown events for the next startup. They may appear only after restart.

Both socket endpoints stop with the process. Forced termination can lose unsynced or memory-only records. Emergency fatal persistence remains best effort. Retain external process diagnostics and monitor storage pressure. The ingestion path assumes one active backend writer per deployment. Review ownership before using shared multi-writer volumes.

## Configuration

Restart the backend after changing these settings. Empty values select defaults.

| Setting | Default | Meaning |
|---|---:|---|
| `LOG_STREAM_ENABLED` | true | Set false to use polling |
| `LOG_STREAM_TRANSPORT` | websocket | Supported transport |
| `LOG_STREAM_BATCH_INTERVAL_MS` | 100 | Normal wait, 1–1000 ms |
| `LOG_STREAM_BATCH_SIZE` | 100 | Record limit, 1–1000 |
| `LOG_STREAM_BATCH_MAX_BYTES` | 262144 | Read and dispatch limit, 32768–262144 |
| `LOG_STREAM_ACK_TIMEOUT_MS` | 5000 | Confirmation deadline, 100–60000 ms |
| `LOG_STREAM_RECONNECT_MIN_MS` | 500 | Initial retry, 100–60000 ms |
| `LOG_STREAM_RECONNECT_MAX_MS` | 30000 | Retry cap, at least the initial retry and at most 60000 ms |
| `LOG_SHUTDOWN_FLUSH_TIMEOUT_MS` | 10000 | Database drain budget and writer flush setting |
| `LOG_INDEX_INTERVAL_MS` | 1000 | Maintenance and fallback cadence |
| `LOG_INDEX_BATCH_SIZE` | 500 | Recovery and polling batch limit |
| `LOG_ARCHIVE_MAINTENANCE_MS` | 300000 | Independent cleanup cadence |
| `LOG_DISK_RETENTION_HOURS` | 24 | Local cleanup policy |

`LOG_HOT_STORAGE_ENABLED=false` disables ingestion including WebSocket delivery. The default storage threshold remains trace. Database retention continues to use scheduled PostgreSQL truncation or the rolling 180-day fallback. See the [operations runbook](11-realtime-operations-runbook.md) for testing and rollback.
