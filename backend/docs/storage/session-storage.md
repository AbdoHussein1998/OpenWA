# Final plan for session storage and deletion

**Decision.** Use two private S3 buckets for session data. Leave Brave profiles on the existing local volume exactly as configured. Add no profile encryption, relocation, sync or backup job. Keep the startup `.env` unchanged.

**Status.** This is a plan. OpenWA currently uses a local directory in this deployment and supports a single S3 bucket under `media/`. The read-only path preview is available. The session layout, archive worker and two-bucket verification still need implementation. Do not use the old flat sync for this design.

[Storage paths](#storage-decision) · [Deletion sequence](#delete-a-session) · [Release plan](#implementation-and-migration) · [Cutover](#production-cutover) · [Failure tests](#acceptance-tests) · [Audit](audit.md)

## Storage decision

The active bucket holds captured attachments and temporary statuses. The separate `tombstone-sessions` bucket holds retained history after deletion. The database continues to hold searchable messages, ownership and attachment references. S3 bucket encryption settings apply only to objects in S3.

| Data | Destination | Lifetime |
| --- | --- | --- |
| Archived PDF, audio, images, other chat files | `s3://<active-bucket>/whatssapp/sessions/<session_id>/data/chat-media/<file>` | Active chat retention rules, followed by the approved archive policy on deletion |
| Status files | `s3://<active-bucket>/whatssapp/sessions/<session_id>/data/statuses/<file>` | At most the existing 24-hour visibility window. Remove on session deletion. Exclude from long-term history. |
| Deleted chat attachments | `s3://tombstone-sessions/whatssapp/sessions/<session_id>/data/chat-media/<file>` | Approved deleted-session retention period |
| Proposed history export | `s3://tombstone-sessions/whatssapp/sessions/<session_id>/data/deletions/<job_id>/messages.jsonl` | Same history policy, with access restricted to the historical owner and authorized administrators |
| Recovery inventory | Same deletion directory, `manifest.json` | Records the committed set, hashes, sizes, schema, counts, source snapshot and deletion time |
| Live Brave profile | Unchanged at `/app/data/brave-profiles/<session-name>/` on the existing volume | Keep on stop and restart. Use the existing local credential purge on session deletion. |
| Session ownership and searchable history | Existing database plus a proposed storage job and object location index | Retained under the same history policy. No deleted session can reconnect. |

The spelling `whatssapp` is intentional here. Use exactly that prefix for both buckets. `<session_id>` is the stable database session UUID, never a phone number, account name or browser directory name. Keep the generated filenames. Moving an existing object between buckets preserves the key. Do not add a leading slash or an extra `media/` segment.

Use `tombstone-sessions` as the requested bucket name only after verifying ownership and availability. If unavailable, choose a private environment-specific name such as `tombstone-sessions-<account>-<region>-<environment>` and keep the logical name in Infrastructure. Block startup of the archive worker if either owner is wrong or both bucket names resolve to the same destination. [AWS bucket naming rules](https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucketnamingrules.html)

### What deletion retains

The proposed default includes chat attachments, a message-history export and a recovery manifest. The history export would contain only approved message fields such as IDs, timestamps, direction, type, text and attachment references. Store bytes once per attachment within the archive. Never serialize entire database rows, arbitrary metadata, secrets, raw authentication events, browser contents, proxy credentials, QR codes, session keys or API keys into the archive.

For rows with inline bytes only, validate the payload and MIME type, generate a stable file identifier for the job and write the bytes once to the archive. For a row with both inline and file bytes, verify agreement before referencing one archived copy. Flag conflicts. Record unavailable or omitted media explicitly. Never treat URLs as base64 or fetch missing media from WhatsApp during deletion. Include counts for exported messages, file copies, inline-only attachments and missing media. The file preview below does not count inline payloads.

Retain existing SQL history for authorized reads in the first release. Removing old inline payloads or moving SQL history entirely off the database requires a separate retention and restore change. The archive is a historical record, never a working login. A request for complete erasure needs a distinct approved process covering archived objects, inline data, old versions and backups.

## Brave profiles remain unchanged

Keep the current path, session-name mapping, filesystem permissions, browser locks, recovery procedure and backup policy. Leave existing host protections untouched. The [engine lifecycle](../../src/modules/session/session-engine-lifecycle.service.ts) passes the session name and database UUID separately. The [profile manager](../../src/engine/browser/browser-profile.manager.ts) uses the name for the local directory. Only S3 keys use the database UUID.

The migration must never enumerate browser directories as media, upload profiles to either bucket or restore a deleted login. Use the [existing session recovery procedure](../session-recovery-runbook.md) for browser incidents. Losing a local profile may require re-pairing. The S3 history archive cannot restore a WhatsApp login.

## What OpenWA already does

[Session deletion](../../src/modules/session/session-engine-controls.ts) checks ownership and outstanding teardown, invokes [provider credential cleanup](../../src/engine/engine.factory.ts), then commits the [session tombstone](../../src/modules/session/entities/session-tombstone.entity.ts) and removes the live row. Credential cleanup failure can leave the session name reserved. Messages and batches survive as historical data. Status rows cascade when the parent is removed. [Historical access](../../src/modules/access-control/session-tenant-access.service.ts) gives a live session precedence over an old tombstone and enforces the recorded owner.

Today the [storage service](../../src/common/storage/storage.service.ts) adds `media/` to S3 keys and has no deleted-session bucket routing. The existing `session:deleted` plugin hook runs **before** the database transaction commits. Using that hook alone could move files even if the database deletion subsequently fails. A durable job committed with the tombstone is needed.

## Delete a session

The following is the proposed sequence. Credential removal must remain available even during an S3 outage. The admin interface should show separate outcomes for login removal, archive verification and source cleanup.

1. **Reserve and stop.** Authorize the operation. Persist a unique deletion ID and reserve the session UUID and name. Reject new starts, reconnects and writes for that session. Drain browser activity, outstanding attachment writes, on-demand downloads, message projection and jobs. Preserve existing lease, provider and proxy safety checks.
2. **Capture the retained set.** Under the reservation, record a durable inventory of chat paths, inline-only rows, current object identities, status paths, owner and export boundary before removing the session. Include local fallback files. Pin retained chat bytes against retention and orphan cleanup until reconciled. Preserve the ordinary status expiry rules. Store no browser secrets in the job. If preparation fails, keep the session stopped and reserved for an explicit retry.
3. **Purge the profile.** Use the existing provider purge. Confirm all owned credential directories are absent before releasing the name. On failure, retain the reservation and surface an incomplete deletion. Never copy credentials into either bucket. If the database fails after a successful purge, retry finalization using the durable deletion ID. Never recover the old profile to undo the purge.
4. **Commit history and queue the move together.** In the same database transaction that writes the tombstone and removes the live session, finalize the archive inventory and mark the job ready. Recheck ownership, generation and inventory consistency. A rollback leaves the sources intact. A worker may act only on a committed job. Allow retry after a crash without repeating completed work.
5. **Copy retained data.** Read the exact active source version or guarded current object and upload any validated local-only bytes. Create destination objects conditionally and compare existing destinations on retry. Match an existing hash to reuse the object. Stop on conflicting bytes. Write the approved history export and the manifest last. Cross-bucket moves require a copy followed by deletion. [AWS copy and move behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/copy-object.html) and [conditional operations](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-requests.html)
6. **Verify and switch historical reads.** Independently stream destination objects, including the export. Compare all expected keys, byte lengths and SHA-256 hashes. Reconcile database counts, inline exceptions and recorded omissions. In a transaction, mark the verified generation authoritative. Until then, authorized history continues reading the recorded source locations. Afterward read only the committed archive for that generation. Never let the browser client supply a bucket or raw key.
7. **Remove sources safely.** Recheck the committed destination, source version, remaining references and any retention hold. Delete only the exact active copies listed for that job, including verified local duplicates. Use a backend-specific operation. The current generic delete can remove both a local and an S3 copy. Remove status files under their separate cleanup policy. Do not delete by session-name prefix. Mark complete only after verifying cleanup or recording a policy hold.
8. **Show the result.** Report the deletion time, profile purge result, archive state, expected and verified totals, pending cleanup and next retry in the admin page. Alert on stalled work. A failed transfer keeps the source and an actionable job. A failed cleanup leaves the verified archive readable. An ordinary session delete cannot purge the tombstone archive.

An archive outage should never trigger re-pairing or a fallback to an unrelated session. Retain the source and retry with bounded backoff, an operator-visible failure state and idempotent per-object checkpoints. Normal S3 deletes can leave noncurrent versions. Define retention for these versions and backups independently. [AWS versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html)

## Preview the current files

The [read-only verifier](../../scripts/storage/verify-media.mjs) supports `plan-sessions`. Run from the repository root. Set `$Media` to the frozen copy of the media directory and `$Db` to the matching SQLite snapshot. Keep the database outside the media directory.

```powershell
node backend/scripts/storage/verify-media.mjs plan-sessions $Media $Db
if ($LASTEXITCODE -ne 0) { throw 'Resolve session mapping issues first' }
```

The preview checks the path owner against each message or status row, checks live and deleted identities, and computes the proposed destination and file hash. It rejects unknown owners, cross-session paths and status references belonging only to deleted sessions. Use `--details` only in a protected location for exact paths. An inventory with errors must be reviewed before use. The preview makes no AWS requests, creates no archive and performs no uploads. Its manifest digest includes the proposed locations, so it differs from the old `inventory` digest.

On 28 December 2026 the read-only check found three live session rows and one tombstone. All 30 file references mapped to active sessions. No archived files belonged to the deleted session at inspection. That result cannot demonstrate a real move on deletion. Repeat against the final frozen snapshot and exercise deletion with synthetic data first.

## Implementation and migration

| Phase | Changes and release gate |
| --- | --- |
| 1. Storage model | Keep existing database paths such as `chat-media/<session_id>/<file>`. Add a shared resolver for local paths, old S3 keys, session-scoped active keys and verified deleted-session keys. Validate ownership against the database. Update get, put, delete, count, pagination, export, import, reconciliation and both sweeps. Scope live cleanup to the active bucket and exclude pinned jobs. |
| 2. Admin controls | Add admin-only Infrastructure fields for layout, active bucket, archive bucket, regions, expected owner IDs, credential references, archive retention and health. Show the exact key preview. Test each allowed action using disposable content. Preserve startup `.env`. Existing bucket and endpoint fields cannot express these paths by themselves. |
| 3. Access separation | Provision two private buckets with S3 default encryption and billing alerts. Grant the live writer access only to session chat and status prefixes in the active bucket. Use a separate worker to read active objects and write and verify the archive. Limit cleanup to active sources. Give the historical reader read-only archive access behind the existing tenant checks. Keep permanent archive deletion under a separate retention role. The old `media/*` IAM template is incompatible. |
| 4. Deletion jobs | Add job and per-object records with session ID, generation, owner, source store and version, destination, length, hash, attempt count, last error and timestamps. Implement the sequence above, crash recovery and admin retry. Coordinate with TTL and orphan sweeps. Require tests on SQLite and PostgreSQL. |
| 5. Rehearse | Use disposable sessions and two test buckets. Test browser teardown, historical reads, ownership, failure recovery and source cleanup. Require the failure tests below and a timed offline restore. No live credentials in test fixtures. |
| 6. Transfer tools | Build a copier that uses the exact source and destination pairs from the manifest. Implement direct listing and GET verification in each bucket. The current `verify` command checks only `media/`. Test missing files, unexpected keys, interrupted uploads and same-size corruption. |
| 7. Production rollout | Complete the cutover below. Keep the old reader and local files available through the agreed rollback window. Reclaim only independently verified copies. |

## Production cutover

1. **Prepare.** Confirm the exact bucket names, regions, owners, AWS identities, deleted-history retention period and recovery deadline. Use the timed rehearsal to set the maintenance window. Confirm the new Infrastructure controls can save a pending target while the local backend remains active.
2. **Pause writes.** Stop intake and background writers cleanly. Record which sessions were running. Preserve the existing generated settings, database with its sidecars, job state and media tree using a consistent offline snapshot. Verify the recovery copy. Leave the Brave directories and their existing backup process alone. Never upload a whole application volume.
3. **Transfer.** Run the [preview](#preview-the-current-files) again. Resolve every exception. Copy only retained files to the exact destination in the manifest. Use the archive workflow for historical sessions. Exclude expired statuses, secrets and unrelated files. Keep the local originals.
4. **Verify before switching.** List both buckets independently and compare every expected key, size and SHA-256 with the frozen source. Require zero unexplained differences. Verify that profiles, credentials and databases are absent. An application file count can combine local and remote objects and cannot prove success.
5. **Activate.** Apply the tested settings from the admin-only Infrastructure page and restart the API in the maintenance window. Require the correct active and archive targets, successful reads and writes, and no unexpected local fallback. Verify an old PDF, voice note and image. Receive a new test attachment and confirm the exact S3 key directly.
6. **Reopen and monitor.** Resume only previously running sessions. Review pending archive jobs, failed uploads, local fallback growth and status expiry during the first hour and again after 24 hours. Keep rollback copies until the agreed period ends and an independent restore succeeds. Remove only verified local duplicates through a filesystem operation scoped to media. The normal application delete can remove both copies.

**Rollback.** Before switching reads, leave the verified source in place and disable promotion if any check fails. After new writes, pause intake and deletion jobs, snapshot the current database and job ledger, and copy new active-only bytes back to the old layout with full verification. Preserve committed tombstone routing through a compatible reader. A release unaware of the archive cannot safely replace that reader until all historical references have a tested, access-controlled destination. Never restore deleted credentials, undo tombstones or overwrite newer history with an older snapshot.

## Acceptance tests

- A PDF, image, voice note and unexpired status land in the intended session directory. No object appears under `media/` or in another session's data.
- Deletion stops the correct Brave process, removes its profile and preserves a different session's profile and files. A same-name replacement receives a fresh UUID, empty credentials and no inherited history.
- A test session with file-only, inline-only and dual-copy attachments produces a verified archive with correct counts and an explicit list of unavailable items. Status, credentials and profile files are absent. An authorized owner can read retained history. An unrelated tenant cannot.
- Simulate storage denial, a crash after credential purge, a failed SQL commit, a worker crash after copy, a conflicting object, a cleanup failure and a repeated request. The source remains recoverable until verification. No retry creates duplicate history or deletes a different generation.
- Test retention firing during transfer, local fallback bytes, pagination, a stale tombstone beside a live session, and an empty session. Verify an empty archive can finish without fabricating media.
- Restore a permitted historical export in isolation. Verify its hashes and ownership without creating a browser profile or reconnecting an account. Confirm that cutover and rollback leave the existing Brave path, encryption settings and backup policy unchanged.
