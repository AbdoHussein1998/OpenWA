# OpenWA S3 readiness audit

**28 December 2026 · Local Docker Compose deployment · Read-only production inspection**

[Administrator guide](README.md) · [Migration and rollback plan](migration.md)

## Decision

**Updated scope.** The [session storage and deletion plan](session-storage.md) adds session-first paths, a separate archive and browser credential handling. That design requires implementation before cutover. The configuration-only assessment below applies to the existing single-bucket layout.

**Feasible with a planned maintenance window. Hold the production switch pending AWS setup and a restore rehearsal.** The existing API supports an external Amazon S3 bucket. The current file set is small and uses stable relative keys. The difficult part is proving complete coverage while sessions, retention and cleanup can change both stores. No table migration, PostgreSQL conversion, frontend rewrite or startup `.env` edit is needed for this deployment if a scoped static key pair is acceptable.

Use a dedicated external bucket. Keep local storage active until the readiness gates pass. Use a frozen copy and direct S3 verification before restarting. The bundled MinIO service stores data on the same host and does not meet an off-host storage goal.

This audit did not change settings, stop sessions, transfer customer media, provision AWS resources or validate an AWS account. Bucket owner, region, billing, IAM, key policy, versioning, network access, recovery objectives and retention approval are still open.

## What was checked

| Evidence | Finding |
| --- | --- |
| Working tree | Base commit `f9e504ad` with existing local changes. Findings describe the inspected tree and running image. Recheck after a deployment. |
| Runtime | `al-hakim-api` on Linux, Node 22.23.2, working directory `/app`, Docker volume `al-hakim_data` mounted at `/app/data`. Image ID `sha256:b9dd35af6ab3ae6d453c8f5b16d7f02c85a3470e71c2a5272b334f7cbb1ddea3`. |
| Authenticated local admin checks | `GET /api/infra/status`, `/api/infra/config` and `/api/infra/storage/files/count` succeeded. Local filesystem at `./data/media`, built-in storage off, no configured S3 key pair, region, endpoint or bucket. No non-empty storage overrides found. |
| Databases | Active data store is SQLite `/app/data/al-hakim.sqlite`. Authentication and audit use `/app/data/main.sqlite`. The presence of a PostgreSQL container does not establish where these messages live. |
| Workload | Two ready sessions and one created at inspection. Chat archiving and on-demand recovery enabled, outbound archiving off, chat retention 0 days (no age purge), maximum chat archive object 25 MiB. |
| Operator workstation | Windows PowerShell with Node 24.21.0. AWS CLI, `mc` and `rclone` were absent from PATH. Prepare a trusted operator environment before the window. |

### File inventory at 14:34:16 UTC

The read-only scan matched **30 unique database references to 30 files, 24,651,388 bytes (23.51 MiB)**. No dangling references, unreferenced files, zero-length files or special filesystem entries were seen. The largest file was 5,558,362 bytes.

| Class | Files | Bytes | Additional copy in message metadata |
| --- | ---: | ---: | --- |
| Chat PDF | 3 | 685,601 | All three |
| Chat text document | 2 | 21,550 | Both |
| Chat spreadsheet | 2 | 38,059 | Both |
| Chat JPEG | 5 | 701,958 | One |
| Chat OGG/Opus voice note | 2 | 20,397 | None |
| **Chat subtotal** | **14** | **1,467,565** | **8** |
| Status MP4 | 10 | 22,831,967 | Separate status records |
| Status JPEG | 6 | 351,856 | Separate status records |
| **Status subtotal** | **16** | **23,183,823** | **16 of 98 status rows had paths** |

About 94% of the archived bytes were temporary statuses. During this audit the store grew from 24 matched files (21,811,867 bytes) at 14:16:54 UTC to 29 around 14:22 UTC and 30 at 14:34 UTC. Generate the authoritative manifest only after all writers stop.

Among 677 message rows of type document, image, voice, audio, video or sticker, 6 had an archive path only, 8 had both a path and inline data, 17 had inline data only and 646 had neither in the examined fields. These fields measure local storage coverage. They cannot establish whether WhatsApp still has a copy. The 25 inline payloads stayed in SQLite. A historical row without bytes or a file will not gain an attachment by selecting S3.

**Priority checks** include both archived voice notes and all four archive-only chat images from that snapshot if still retained. A PDF preview may succeed using inline data even with a failed transfer. Never infer that the voices are safe from a PDF test.

## Implementation findings

| Severity | Finding and impact | Control before or during cutover |
| --- | --- | --- |
| High | [StorageService](../../src/common/storage/storage.service.ts) selects S3 asynchronously. Before the first successful bucket check, reads and writes use the local directory. A failed check can leave the service in this mode while configuration says S3. | Pause all writers through startup. Require the expected bucket, successful probe, real remote write/read and no new local-only files. Reconcile any fallback interval. |
| High | After the first successful check, the flag stays true. Later S3 errors can reach the caller. [Chat archiving](../../src/modules/chat-media/chat-media-archive.service.ts) is best effort. A received message can outlive a failed archive. | Monitor errors and new rows lacking expected archives. Test with a canary. Stop intake on unexplained loss. Recovery of a failed capture is not guaranteed. |
| High | A missing S3 key (`NoSuchKey`) can read through to local disk. [Message retrieval](../../src/modules/message/message.service.ts) can also fall back to inline data on a miss. Listing, counts and export can combine stores, counting each key once with S3 authoritative. | Independently list every S3 page and GET/hash every frozen key. A successful UI preview, reported count, export or import is insufficient. |
| High | With S3 active, `deleteFile` deletes S3 first, then the local copy. Local fallback mode deletes locally. Purges and orphan sweeps can run on startup. | Keep a separate offline backup. Isolate buckets per database. Never reclaim disk using the application delete route. |
| High | The runtime passes explicit credentials, has no session-token or role-only path, and does not pin the bucket owner. [Production checks](../../src/config/bootstrap-security.ts) can reject missing or weak external keys. [Dashboard save](../../src/modules/infra/infra-config.controller.ts) stores secrets in a plaintext file. | Approve the credential model, protect volume and backups, scope keys, validate owner externally and rehearse rotation. If a role is required, block the switch pending code changes. |
| High | [Online data backup](../../src/modules/infra/infra-data.service.ts) refuses managed proxy schemas with `409 PROXY_BACKUP_NOT_READY`. [backup.sh](../../scripts/backup.sh) defaults to `openwa.sqlite` rather than this deployment's `al-hakim.sqlite` and contains no remote-object backup. | Verify an offline restore of the complete data volume and a separate object recovery procedure. Preserve any external secrets and deployment files independently. |
| Medium | [Environment loading](../../src/config/load-env.ts) favors process and project settings. [Compose](../../../docker-compose.yml) forwards canonical and legacy settings. [Status](../../src/modules/infra/infra-status.controller.ts) does not expose every possible override. | Check all storage keys at each layer without printing secrets. Confirm generated, effective and observed storage agree. |
| Medium | [Storage save](../../src/modules/infra/config-sections.ts) clears the generated custom local path on S3 switch. UI/save fallback region is `ap-southeast-1` while the service fallback is `us-east-1` and bucket default is `al-hakim`. A missing bucket can trigger a create attempt. | Specify bucket and region explicitly, clear custom endpoint for AWS, pre-create the bucket, deny creation to the app and retain the original path for rollback. |
| Medium | [Dashboard form](../../../frontend/src/hooks/useInfraConfigForm.ts) sends multiple sections and seeds type from live status. [Pending restart logic](../../../frontend/src/pages/Infrastructure.tsx) cannot reliably flag a bucket-only change. | One administrator, one save, no intervening edits. Prefer the storage-only API payload in controlled automation. Verify after every bucket, region or credential change. |
| Medium | [Startup](../../src/main.ts) checks [local writability](../../src/config/storage-root.ts) even for S3. No automatic backfill, content deduplication, remote-only enforcement or local eviction exists. | Retain the writable volume, monitor its growth, verify duplicates and reclaim approved files individually. |

### Retention, deleted sessions and backups

- [Session removal](../../src/modules/session/session-engine-controls.ts) preserves historical [message rows](../../src/modules/message/entities/message.entity.ts). A referenced chat attachment may survive deletion of its session. At the current unlimited chat TTL, assume those bytes remain until an explicit retention action removes the reference. Include all referenced paths in the migration, including historical sessions, subject to data-owner approval.
- [Status rows](../../src/modules/status-store/entities/status-update.entity.ts) have a session cascade. [Status media](../../src/modules/status-store/status-store.service.ts) normally expires 24 hours after posting. The default size cap is 10 MiB. Expiry can occur while the API is stopped. Expired rows are hidden on read and purged on startup or the periodic 15-minute pass. Orphaned files may be removed later.
- Chat age purge uses message creation time when a positive TTL is configured. Disabling new captures alone does not stop cleanup. [Orphan sweeps](../../src/common/storage/orphan-sweep.ts) look for unreferenced keys under each prefix with a grace period. A separate database sharing the bucket could remove valid files.
- Current objects, noncurrent versions, inline data, local leftovers, exports and backup copies have separate lifetimes. Agree on a deletion policy for every copy. If the data owner prohibits retaining an expiring status in an offline backup or S3 version, resolve that before moving data. [AWS delete behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html)

## Transfer choices

| Method | Assessment |
| --- | --- |
| **Offline copy of only the media tree, then independent SHA-256 verification** | Recommended here. The bucket can be proven complete before OpenWA starts using it. Simple rollback before restart. Requires a maintenance window, protected temporary space and operator access. |
| Native storage export and import | Useful for a lab or a constrained operator. Requires the service to run on both sides of a restart. There is a window for fallback writes, expiry, partial imports and misleading counts. See the [alternative procedure](migration.md#alternative-native-export-and-import). |
| Background dual writes and live backfill | Requires new engineering for retries, ordering, deletion tracking and reconciliation. Consider only if a measured maintenance window is unacceptable. |

## Verification performed

- The targeted backend run passed **240 tests in 10 suites** covering storage, S3 client behavior and re-probe, infrastructure config/status/storage/access controls, chat archival, status storage and local-root checks. SDK unit tests use mocks.
- A disposable isolated MinIO rehearsal used the deployed API image's storage class, temporary credentials, private loopback, memory-backed storage and three synthetic byte fixtures with PDF, audio and image extensions. Local export, active S3 import and direct remote reads matched **3 of 3** exactly. Adding a local-only fourth file made OpenWA report four while S3 held three. Missing-key read-through worked. Deleting a shared test key removed it from both stores.
- The lab used `pgsty/minio:RELEASE.2026-08-04T00-00-00Z`, different from the bundled Compose image. A standalone logger reported an archive I/O error without its normal logging store. The object checks were separate and passed. No real WhatsApp files, live account clone, full UI playback, AWS policy, region, encryption, network or failover test was involved.
- A second isolated test used synthetic SQLite databases and media in memory-backed directories in the API image. The tar backup and restore, both SQLite integrity checks, staging copy, manifest comparison and restoration of the previous generated settings with their owner and permissions passed. This exercised the recovery steps inside Linux. The full Windows-to-Docker transfer and a real deployment restore still require rehearsal.
- All eight [verifier tests](../../scripts/storage/verify-media.test.mjs) passed. They cover byte equality, missing, extra and mis-prefixed objects, size and same-size content differences, invalid local inventory, failed reads, CLI exit behavior, mocked AWS pagination, and active versus deleted session mapping. Local inventory and the proposed path preview were run against the actual SQLite and media paths through a read-only Docker mount. The AWS branch still needs a rehearsal against the intended account.

## Engineering backlog

These changes were assessed, not applied. The first two are prerequisites when the corresponding operational requirement is mandatory.

| Priority | Owner and work | Acceptance test |
| --- | --- | --- |
| Conditional blocker | Backend and platform teams add an explicit AWS role mode across service, boot validation, config DTO, save/load and dashboard. Keep explicit credentials for compatible stores. Support expected bucket owner. | No static secret in generated config for role mode. Temporary credentials renew, the wrong owner fails closed and legacy external MinIO still works. |
| Conditional blocker | Backend team adds strict S3 startup readiness before intake, a current health probe, bounded retries and durable accounting for failed writes. Define an explicit policy for local fallback. | Delayed boot, denied put, outage after success and recovery all produce visible health transitions. Strict mode accepts no local fallback write. |
| High | Platform and backend teams add remote-only counts, local-only counts, a dry-run reconciliation report and a resumable copy command. Keep destructive cleanup separate. | Exercise pagination, partial copy, content collision, expiry, deliberate deletion, restart and a second run. No current object is lost or resurrected. |
| High | Operations team updates scheduled backup and restore to discover the active database, preserve protected config and capture a separately recoverable S3 object set. | Restore both DBs, session state and selected objects in isolation. Verify checksums, access controls and agreed recovery targets. |
| Medium | Dashboard team adds a target test, explicit region and bucket validation, clear active versus pending settings, fallback warnings and independent local/remote reporting. | A denied put or wrong region cannot be reported as ready. A second config save cannot accidentally undo a pending storage change. |
| Separate project | Data team evaluates inline-data retention or deduplication only after measuring actual duplicates and defining reference counting and deletion semantics. | Deleting one message or session cannot remove another message's bytes. No live paths change as part of this migration. |
