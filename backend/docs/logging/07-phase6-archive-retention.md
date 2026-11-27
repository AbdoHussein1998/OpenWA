# Phase 6 — Storage contract

## Sources and state transitions

`LoggerService -> priority writer -> .ndjson.open -> .ndjson -> verified archive -> source retention expiry -> unlink`. The spool stays authoritative for the hot window. Archive completion does not permit deletion of recent sources. Archive expiry skips rows whose sealed source still exists. A separate bounded retention traversal advances a keyset cursor on each pass.

New writer ownership markers contain only PID, Linux kernel boot ID and PID namespace identity. Markers are written before opening a segment and removed after sealing/quarantine. Unproven `.open` files remain readable by the indexer but cannot be claimed. Malformed sealed files and proven-dead open files are moved to quarantine without overwriting another file; a recovery pass parses complete newline-terminated records using bounded buffering. Recovery writes a new immutable file, preserves original event IDs, and publishes a hash/count manifest. Duplicate recovered records are eliminated in hot storage by event ID; the raw evidence remains unchanged. No reconstruction of torn records is attempted. Valid recovered lines are identifiable through the manifest rather than rewriting canonical log records.

## Archival isolation

Maintenance processes a bounded number of candidate files in rotating order. Failed sources use independent exponential backoff; a catalog connectivity failure stops the archive pass. A malformed source is quarantined rather than blocking healthy files. Hot archive backfill likewise advances beyond individual failed archives and reports `failedArchives` and partial coverage until retried. Catalog-wide errors retry without claiming coverage.

Database destination keeps version-1 chunks and existing archive metadata. Optional version-2 destination publishes gzip to a persistent filesystem before catalog commit, verifies uncompressed SHA-256, bytes and line count, then verifies the committed archive before deleting a source outside hot retention. File publication is exclusive and retryable. Legacy endpoints and archive IDs are retained. Catalog expiry is transactional; file unlink follows so an interruption can leave an orphan, not a catalog entry pointing to a deliberately deleted file. Offline reconciliation is required for abandoned temporary/orphan artifacts. No destructive migration of prior database archives is performed.

## Capacity policy

Normal writer admission samples spool usage and filesystem availability; bytes written between samples are charged locally. Low severity cannot consume the disk reserve. At the soft ceiling the writer drops newly processed records and reports severity and pressure drop counts. Critical records have priority, not an unlimited guarantee. Cold destination checks a conservative uncompressed-size estimate plus gzip overhead against its capacity; database destination uses catalog completed-byte totals. Hot worker checks logical occupied SQLite pages and free disk, permits pruning, pauses ingestion when over budget, and exposes partial coverage. Physical SQLite, WAL and filesystem overhead are not hard capped. Quarantine over-budget is reported; raw evidence is never automatically destroyed by pressure alone.

## Operational acceptance

1. Confirm phase 1–6 tests and full app build in the actual project.
2. Start with database archive destination; verify existing downloads, current-day logs and 24h search.
3. Simulate malformed sealed files and one corrupt historical archive. Later healthy segments must still archive/index.
4. Stop a staging writer abruptly, restart and check recovery; use offline utility if ownership cannot be proven.
5. Set a small temporary spool budget in staging, verify lower severities drop and counters reflect pressure, free capacity and check recovery.
6. Verify real TypeORM catalog commit, retention and downloads with filesystem destination on Windows/Linux as applicable. Do not enable until backup/restore of catalog plus gzip directory works.
7. Run long-duration representative workloads and adjust budgets to fit at least 24 hours of diagnostic history. Review partial, quarantine and orphan evidence before any manual deletion.
