# Local disk to Amazon S3 migration and rollback for the current layout

> **This runbook applies only to the original single-bucket layout.** For the requested two-bucket architecture, follow the [final session storage plan](session-storage.md#production-cutover). Its media migration excludes Brave profiles. The full-volume backup examples, original S3 configuration and flat sync below do not apply to that migration.

[Deployment audit](audit.md) · [Administrator guide and IAM setup](README.md) · [Runtime policy](openwa-s3-policy.json) · [Read-only verifier](../../scripts/storage/verify-media.mjs)

**Status — planned, no production change made.** This is a one-time maintenance procedure for the audited single-node Linux Docker Compose API, administered from Windows PowerShell. The current source is SQLite plus `/app/data/media`. The destination is a fresh private AWS general purpose bucket in an approved region. Keep the existing database, sessions, archive options, startup `.env`, image and Compose deployment.

[Schedule](#0-change-decision-and-schedule) · [Rehearsal](#1-prepare-and-rehearse) · [Preflight](#2-preflight-the-actual-target) · [Drain](#3-drain-and-save) · [Backup and transfer](#4-back-up-copy-and-verify-while-stopped) · [Reopen](#5-start-test-and-reopen) · [Rollback](#6-rollback) · [Cleanup](#7-monitor-back-up-and-reclaim-disk) · [Sign-off](#change-record)

## 0. Change decision and schedule

Use a frozen offline copy. Upload only the contents of the media directory to `s3://BUCKET/media/`. Prove exact equality with the database and S3 before starting the API. Keep the independent backup until the approved retirement date.

| When | Owner | Deliverable and exit criterion |
| --- | --- | --- |
| Before scheduling | Service and data owners | Approve the account, location, data scope, credential policy, deletion and backup retention, access, downtime and rollback deadline. Name a decision maker. |
| Before the rehearsal | Cloud administrator | Separate test and production buckets, scoped identities, monitoring, encryption, network path and restore access. No production media in the lab. |
| One or more days before | Operations and application leads | Rehearse backup, restore, S3 checks, failure and reversal. Record measured times and minimum free space. |
| Maintenance start | OpenWA administrator | Pause intake, preserve the prior settings, drain sessions, save the S3 configuration once, then stop the API cleanly. |
| While stopped | Backup operator and migration operator | Make and verify an offline snapshot. Compare references, keys, lengths and every SHA-256 before releasing the restart. |
| Before reopening | Application lead | Check active target, old and new media, status expiry, permissions and session state. Review any changes since the freeze. |
| First hour, next day, end of agreed observation period | On-call and data owner | Reconcile new and expired files, review alerts, prove independent recovery, approve local cleanup or extend the rollback period. |

**Estimate.** With access ready, budget half a day for provisioning and rehearsal as a planning estimate. Reserve a provisional 30–60 minute maintenance window only if the timed rehearsal supports it. The roughly 21 MiB initial media sample does not predict the size or copy time of browser profiles and databases. Calculate the window from the actual drain, full-volume backup, restore check, upload, full remote download, application checks and rollback times. Set the last go/no-go point to the window end minus the **measured rollback time plus a safety margin**. If that time arrives before verification, roll back.

Aim for zero missing or changed bytes among all frozen references. This does not guarantee delivery of WhatsApp messages arriving during a disconnect. Identify queue and replay behavior, record last processed events, and agree how to investigate gaps and duplicates. Price the region's current and noncurrent storage, backups, LIST/PUT/GET calls, data transfer, logging and optional KMS requests. Use measured daily chat growth, status turnover and retention. Do not extrapolate a monthly bill from a single live count.

**Stop conditions** include the wrong source, wrong AWS account, unknown override, missing or conflicting file, denied operation, unapproved historical or expired data, failed restore, unexplained writer, session drain failure or insufficient rollback time. Preserve evidence and use [rollback](#6-rollback). Do not take a forced restart or delete data to make a check pass.

## 1. Prepare and rehearse

1. Use the [administrator guide](README.md) to prepare AWS. Pre-create the production bucket and leave it empty. Use a different bucket and synthetic database in a disposable test deployment of the same image. Ensure ordinary admin actions, including session stop/start, are available. Keep production sessions and production secrets out of the test deployment.
2. In the lab, test the exact production policy shape and defaults. Exercise `HeadBucket`, list, put, read, overwrite and delete using disposable content under both prefixes. Confirm the application cannot manage the bucket or read/write object bodies outside `media/`. Prove the expected encryption and version recovery behavior. Test playback, historical download and a status expiry. Use a sandbox to test denied put, unavailable-at-boot fallback, recovery with an outstanding local file and an outage after a successful probe.
3. Rehearse the entire procedure below, including rollback **after** creating a new S3-only file and a local fallback file. Recover one old and one new object with matching hashes. Practice a collision and ensure it stops reconciliation. Confirm session credentials survive normal stop/start without running a cloned live account.
4. Separately rehearse an offline restore of a protected deployment backup into an isolated empty volume without starting the gateway. Check database integrity, profile ownership and required secrets. Verify recovery of the pre-change generated settings. Keep backups encrypted, access restricted and independent from the source disk and runtime IAM identity.
5. Prepare a clean trusted operator workstation with Docker access to the intended local engine, PowerShell, Node 22.23 or 24 with `node:sqlite`, the project's installed backend dependencies including `@aws-sdk/client-s3`, and AWS CLI v2. Use approved short-lived CLI profiles. Remove any unintended custom AWS endpoints or environment credential overrides from the operator session. Do not change the application's startup environment. Run the verifier tests before the window.
6. Confirm the current storage selection, actual paths, session list and pinned keys using the [audit](audit.md). Compare live `/api/infra/status` and `/api/infra/config`. Check `STORAGE_TYPE`, `STORAGE_LOCAL_PATH`, `MINIO_BUILTIN`, `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, both canonical key names and both legacy names. Inspect presence without dumping secret values. A conflicting non-empty pin is a blocker for a dashboard-only migration.
7. Disable competing changes, scheduled restarts and deployments during the window. Check disk space for the source, a complete volume archive, a separate restored volume, two media working copies, SQLite sidecars, staging and logs. Confirm AWS credentials will outlast the change and rollback.

## 2. Preflight the actual target

Run the PowerShell examples **one block at a time**, from the repository root in the same session. They assume the inspected Docker volume, paths, service and AWS partition. Change the placeholders to approved values only. Use a new empty folder on an encrypted restricted drive outside the repository and any sync service. Docker must be able to mount it. Keep command output private. No key material belongs in these examples.

```powershell
$ErrorActionPreference = 'Stop'
function Assert-OpenWANativeSuccess {
    if ($LASTEXITCODE -ne 0) { throw "External command failed with exit $LASTEXITCODE" }
}
$Bucket = 'REPLACE_WITH_BUCKET_NAME'
$Region = 'REPLACE_WITH_REGION'
$Owner = 'REPLACE_WITH_12_DIGITS'
$Upload = 'openwa-migration'
$Read = 'openwa-verification'
$Work = 'E:\REPLACE_WITH_SECURE_NEW_DIRECTORY'
$Api = 'al-hakim-api'
$Volume = 'al-hakim_data'
$Verifier = (Resolve-Path -LiteralPath 'backend/scripts/storage/verify-media.mjs').Path
if ($Owner -notmatch '^\d{12}$' -or $Bucket -cnotmatch '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$' -or
    $Region -cnotmatch '^[a-z0-9-]+$' -or $Work -match 'REPLACE_WITH|,') { throw 'Check target values' }
if (Test-Path -LiteralPath $Work) { throw 'Use a fresh protected directory' }
New-Item -ItemType Directory -Path $Work | Out-Null
$Media = Join-Path $Work 'media'
$Db = Join-Path $Work 'al-hakim.sqlite'
$Target = "s3://$Bucket/media/"
$SourceMount = "type=volume,source=$Volume,target=/source,readonly"
$WorkMount = "type=bind,source=$Work,target=/rescue"
$ReadWork = $WorkMount + ',readonly'
$Image = docker inspect --format '{{.Image}}' $Api
Assert-OpenWANativeSuccess
$Mounted = docker inspect --format '{{range .Mounts}}{{println .Name .Destination}}{{end}}' $Api
Assert-OpenWANativeSuccess
if ($Mounted -notcontains "$Volume /app/data") { throw 'Unexpected volume' }
$Image
node --test backend/scripts/storage/verify-media.test.mjs
Assert-OpenWANativeSuccess
aws --version
Assert-OpenWANativeSuccess
foreach ($Profile in @($Upload, $Read)) {
    aws sts get-caller-identity --profile $Profile --region $Region --no-cli-pager
    Assert-OpenWANativeSuccess
    aws s3api head-bucket --bucket $Bucket --expected-bucket-owner $Owner --region $Region --profile $Profile --no-cli-pager
    Assert-OpenWANativeSuccess
}
$Count = aws s3api list-objects-v2 --bucket $Bucket --expected-bucket-owner $Owner --region $Region --profile $Read --max-keys 1 --no-paginate --query KeyCount --output text --no-cli-pager
Assert-OpenWANativeSuccess
if ($Count -ne '0') { throw 'Target is not empty' }
```

Compare the image ID, caller identities, owner, actual bucket region and account against the approved record. Verify the AWS CLI has no custom endpoint overrides. Ask the provisioning administrator to confirm there are no previous versions, delete markers, cross-environment writers or unexpected lifecycle rules. The listing above checks current keys only. Confirm the application identity separately. The migration profile succeeding is not a test of the app's key.

Use [HeadBucket](https://docs.aws.amazon.com/cli/latest/reference/s3api/head-bucket.html) and [ListObjectsV2](https://docs.aws.amazon.com/cli/latest/reference/s3api/list-objects-v2.html) against the exact target. Keep the bucket dedicated and restrict the uploader to it. Run no upload until these checks pass.

## 3. Drain and save

1. Start the maintenance notice. Block incoming application traffic except the controlled admin connection. Pause scheduled sends, automation, other API replicas and any external writers. Let queued work drain. Record session state and last processed events privately.
2. Use **Stop** for the previously active sessions. Avoid logout, deletion, forced kill and re-pairing. Confirm browsers are retired and sessions will remain stopped at the next boot. Check the [session recovery runbook](../session-recovery-runbook.md) if a stop is incomplete. Keep the administrator connection open.
3. Preserve the current generated configuration **before saving S3**. Retain a separate protected copy of the deployment configuration and external secret references. Record the current local path. The following helper reads only the generated file and preserves its Linux ownership and mode in the archive.

```powershell
docker run --rm --pull never --network none --user 0:0 --mount $SourceMount --mount $WorkMount --entrypoint /usr/bin/tar $Image -cf /rescue/before.tar -C /source .env.generated
Assert-OpenWANativeSuccess
$Previous = Join-Path $Work 'before.tar'
$PreviousHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Previous).Hash
$PreviousHash
```

4. Record the digest in the restricted change record. Confirm the archive contains only `.env.generated`. The audited file was mode `0600` and owned by UID/GID `997:997`. Verify actual ownership before making a change. Stop if the layout differs.
5. Follow [Configure OpenWA](README.md#3-configure-openwa-as-an-administrator) and save the external S3 settings once. Choose **Restart Later**. Prefer the storage-only admin API if other sections have pending differences. Check `saved` and the target, and rule out unrelated configuration changes. Do not select Restart Now. If the API restarts unexpectedly, assume it could have written data and use the post-start rollback branch.
6. Stop the API with the existing Compose grace period. This stops background purges as well as incoming writes. Keep the stopped container for restart.

```powershell
docker compose stop al-hakim-api
Assert-OpenWANativeSuccess
$State = docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' $Api
Assert-OpenWANativeSuccess
if ($State -ne 'exited 0 false') { throw "Review shutdown before proceeding ($State)" }
docker ps --filter "volume=$Volume" --format '{{.Names}}'
Assert-OpenWANativeSuccess
```

Require no remaining writers, successful drain logs and no forced termination. The application has a 40-second shutdown budget and Compose allows 45 seconds. Do not send a second signal. Inspect any other container using the data volume. Record the UTC freeze time. From this point through verification, keep the API stopped.

## 4. Back up, copy and verify while stopped

### Preserve and restore the source

The full snapshot below includes both SQLite databases and any sidecars, sessions, keys, plugins, profiles, media and **the newly saved S3 settings**. Pair it with `before.tar` for a return to local storage. Never send either tar file to the media bucket. Do not use PowerShell text redirection for binary archives.

```powershell
docker run --rm --pull never --network none --user 0:0 --mount $SourceMount --mount $WorkMount --entrypoint /usr/bin/tar $Image -cf /rescue/data.tar -C /source .
Assert-OpenWANativeSuccess
$Snapshot = Join-Path $Work 'data.tar'
Get-FileHash -Algorithm SHA256 -LiteralPath $Snapshot
$Restore = 'openwa-check-' + [guid]::NewGuid().ToString('N')
docker volume create $Restore
Assert-OpenWANativeSuccess
$RestoreMount = "type=volume,source=$Restore,target=/restore"
docker run --rm --pull never --network none --user 0:0 --mount $ReadWork --mount $RestoreMount --entrypoint /usr/bin/tar $Image -xpf /rescue/data.tar -C /restore
Assert-OpenWANativeSuccess
$Check = @'
const {DatabaseSync} = require("node:sqlite");
for (const name of ["al-hakim.sqlite","main.sqlite"]) {
  const db = new DatabaseSync("/restore/" + name, {readOnly:true});
  const result = db.prepare("PRAGMA quick_check").all();
  db.close();
  if (result.length !== 1 || result[0].quick_check !== "ok") throw Error(name);
  console.log(name, "ok");
}
'@
$Check | docker run -i --rm --pull never --network none --user 0:0 --mount $RestoreMount --entrypoint node $Image -
Assert-OpenWANativeSuccess
```

Check the archive digest after copying it and `before.tar` to independent encrypted backup storage. Record the recovery location and the temporary restore volume name for controlled disposal. Inspect the profile and config metadata inside that isolated restore without exposing secrets. Never run the API from this clone. If integrity checks fail, stay stopped and investigate.

Stage the media tree from the restored snapshot. Keep the database and any sidecars alongside the media directory, outside the upload root. A separate check against the original frozen volume protects against a staging copy error.

```powershell
$RestoreRead = $RestoreMount + ',readonly'
$Stage = @'
const fs = require("node:fs");
if (fs.existsSync("/rescue/media")) throw Error("Use a new staging directory");
fs.cpSync("/restore/media", "/rescue/media", {recursive:true, force:false, errorOnExist:true});
for (const suffix of ["","-wal","-shm","-journal"]) {
  const name = "al-hakim.sqlite" + suffix;
  if (fs.existsSync("/restore/" + name)) {
    fs.copyFileSync("/restore/" + name, "/rescue/" + name, fs.constants.COPYFILE_EXCL);
  }
}
'@
$Stage | docker run -i --rm --pull never --network none --user 0:0 --mount $RestoreRead --mount $WorkMount --entrypoint node $Image -
Assert-OpenWANativeSuccess
$OriginalJson = Get-Content -LiteralPath $Verifier -Raw | docker run -i --rm --pull never --network none --user 0:0 --mount $SourceMount --entrypoint node $Image --input-type=module - inventory /source/media /source/al-hakim.sqlite
Assert-OpenWANativeSuccess
$Original = $OriginalJson | ConvertFrom-Json
$FrozenJson = node $Verifier inventory $Media $Db
Assert-OpenWANativeSuccess
$Frozen = $FrozenJson | ConvertFrom-Json
if (!$Frozen.passed -or !$Original.passed -or $Frozen.manifestSHA256 -ne $Original.manifestSHA256) { throw 'Snapshot mismatch' }
$Frozen
```

If a read-only SQLite WAL needs shared-memory creation, use an isolated writable **copy** of the stopped database with its sidecars for the query and compare the original media files. Never open the source for writes to bypass a failed check. Protect the staging directory from any modifications. Resolve extra files, unexpected paths, missing references or expired-content concerns with the data owner before uploading.

### Upload just the verified media directory

**Single-bucket `media/` layout only.** This transfer cannot produce `whatssapp/sessions/<session_id>/data/`. Changing only the destination prefix would still put the session ID in the wrong position.

Review the dry run. The destination must contain only `media/chat-media/...` and `media/statuses/...`. Prohibit `media/media/`, root-level files, database files, credentials, session folders, exports, folder markers and symlinks. Ensure the bucket is still empty and the uploader is the only writer.

```powershell
aws s3 sync $Media $Target --no-follow-symlinks --dryrun --region $Region --profile $Upload --no-cli-pager
Assert-OpenWANativeSuccess
```

When the dry run matches the frozen manifest, perform the approved one-way copy. Do not add `--delete`. The CLI sync decision does not establish byte equality. [AWS CLI sync behavior](https://docs.aws.amazon.com/cli/latest/reference/s3/sync.html)

```powershell
aws s3 sync $Media $Target --no-follow-symlinks --only-show-errors --region $Region --profile $Upload --no-cli-pager
Assert-OpenWANativeSuccess
$RemoteJson = node $Verifier verify $Media $Db $Bucket $Region $Owner $Read
Assert-OpenWANativeSuccess
$Remote = $RemoteJson | ConvertFrom-Json
$Remote
if (!$Remote.passed -or !$Remote.remoteChecked -or $Remote.manifestSHA256 -ne $Frozen.manifestSHA256 -or
    $Remote.files -ne $Frozen.files -or $Remote.bytes -ne $Frozen.bytes) { throw 'Do not start the API' }
```

**Verification gate.** Record total references, files, bytes and manifest digest. Require zero issues and `remoteChecked: true`. The [verifier](../../scripts/storage/verify-media.mjs) checks the two SQLite path columns against ordinary files under the expected session directories. It pages the AWS `media/` prefix, compares the complete current key set, and streams every matching object for length and SHA-256. It specifies the expected owner on list and get. Only current objects are checked. It does not validate prior versions, inline data, other databases, encryption policy, ACLs or the runtime identity.

- Exit 0 means the requested check passed. `inventory` alone never verifies AWS. Exit 1 means a discrepancy. Exit 2 means verification could not complete. Any nonzero exit blocks startup. Inspect the JSON or repeat with `--details` appended in a protected terminal to identify affected paths. Keep identifiers and per-file hashes out of tickets.
- Missing, empty, shared, unreferenced and unusual files require investigation. If interrupted, compare before retrying. Re-upload only verified missing objects. Investigate hash conflicts and unexpected keys instead of overwriting or deleting them. Repeat the full check after repairs. ETags alone cannot establish equality for every encryption and multipart case. [AWS object integrity](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html)
- Full verification reads every byte back and incurs requests and potentially transfer charges. Keep the original files and the independent snapshot intact. Do not start if the target identity, hash, allowed retention or time budget is uncertain.

## 5. Start, test and reopen

Start the same stopped container. Do not rebuild, upgrade, recreate the volume or start a second API.

```powershell
docker compose start al-hakim-api
Assert-OpenWANativeSuccess
docker compose ps al-hakim-api
Assert-OpenWANativeSuccess
```

Keep customer traffic held. Inspect the API logs locally and record only sanitized results. From the first boot onward, assume the database and both stores may change. Startup purges can delete expired statuses even before a session starts.

| Check | Required evidence |
| --- | --- |
| Boot and configuration | Normal readiness, same two databases, previous engine and cache settings, no unexpected session starts. Admin `GET /api/infra/status` shows `storage.type=s3`, the intended bucket, `builtIn=false` and `s3Available=true`. No fallback or bucket errors. |
| Historic voice and images | Retrieve every retained archive-only voice note and chat image in the frozen set. Compare the stored-media response with the original SHA-256. Play audio and view images through the UI. |
| Historic documents | Download a PDF and another document, compare hashes and open them safely. A generic binary attachment MIME type can be expected. Confirm the key exists directly in S3 even when the UI shows an inline copy. |
| Status | Check an unexpired item through OpenWA and S3. For a disappearance, match the expiry timestamp and database change to expected cleanup. Never re-upload a legitimately expired item to equalize counts. |
| New data | With authorization, start just the controlled test session. Receive a small synthetic image, PDF and voice note under the existing inbound capture rules. Record each new `mediaPath` privately, GET the exact S3 object, compare with the stored API response and confirm no matching local file was created. Use the received bytes, since the messaging service may transform uploaded media. |
| Access and isolation | Authorized users can retrieve the intended media via OpenWA. An unrelated user cannot access the session. Confirm the bucket remains private. Do not expose a real customer key for access testing. |
| Operational health | No archive, access, decryption, orphan sweep or unexpected session errors. Review the local fallback tree for growth. Reconcile every new or removed path since the freeze. |

For previously archived chat data, use authenticated `GET /api/sessions/{sessionId}/messages/{chatId}/{waMessageId}/media`. URL-encode each path segment and use the WhatsApp message ID. For a status, use `GET /api/sessions/{sessionId}/status/{waStatusId}/media`. Avoid an on-demand POST as evidence because it may fetch a fresh copy. A successful GET can still use local or inline bytes. The independent pre-start hash check and a new S3-only object are both essential.

To check an individual current object directly, set `$Key` to the exact approved **relative** database path in a private session. Use a new output filename for each check. Keep the downloaded bytes protected and outside `$Media`.

```powershell
if ($Key -cnotmatch '^(chat-media|statuses)/[\w-]+/[\w-]+\.[a-zA-Z0-9]+$') { throw 'Review the exact media key' }
$Sample = Join-Path $Work ([guid]::NewGuid().ToString('N') + '.bin')
aws s3api get-object --bucket $Bucket --key "media/$Key" --expected-bucket-owner $Owner --region $Region --profile $Read --no-cli-pager $Sample
Assert-OpenWANativeSuccess
Get-FileHash -Algorithm SHA256 -LiteralPath $Sample
```

**Release gate.** On any unexplained discrepancy, halt the canary and use [rollback](#6-rollback). Otherwise the application lead signs off, starts previously running sessions one at a time, checks their actual connection and send/receive behavior, and restores callers and queues in stages. Leave previously idle sessions idle. Check replay, duplicates and gaps since the recorded last events. End the notice only after monitoring is staffed.

## 6. Rollback

The incident lead owns this decision. Trigger rollback for the wrong destination, repeated fallback, failed integrity or playback, new media missing remotely, access regression, unapproved retention, unstable sessions or exhaustion of the agreed time budget. Pause intake immediately. Do not delete or empty either store. Record UTC times, latest successful check and the active configuration without secrets.

### A. Before the API has started with S3

If the settings were never saved, the original local backend is still selected. If saved, restore the original generated settings while the API is stopped. Verify the existing local tree against the frozen inventory, then start the API as in step 5 and validate local mode. A partial S3 upload stays isolated for review and approved disposal.

This example is **only** for the audited deployment when configuration changes have been locked throughout. Confirm the archive digest against the independently recorded value, mounted volume and single archive member first. This operation replaces one generated settings file. It does not replace the database or touch the startup `.env`.

```powershell
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Previous).Hash -ne $PreviousHash) { throw 'Backup changed' }
$Stopped = docker inspect --format '{{.State.Status}}' $Api
Assert-OpenWANativeSuccess
if ($Stopped -ne 'exited') { throw 'Stop API first' }
$Member = docker run --rm --pull never --network none --user 0:0 --mount $ReadWork --entrypoint /usr/bin/tar $Image -tf /rescue/before.tar
Assert-OpenWANativeSuccess
if (@($Member).Count -ne 1 -or $Member -ne '.env.generated') { throw 'Unexpected archive' }
$RollbackMount = "type=volume,source=$Volume,target=/destination"
docker run --rm --pull never --network none --user 0:0 --mount $ReadWork --mount $RollbackMount --entrypoint /usr/bin/tar $Image -xpf /rescue/before.tar -C /destination .env.generated
Assert-OpenWANativeSuccess
docker run --rm --pull never --network none --user 0:0 --mount $SourceMount --entrypoint /usr/bin/stat $Image -c '%a,%u,%g' /source/.env.generated
Assert-OpenWANativeSuccess
```

Verify permissions and ownership match the original. If any unrelated settings have changed since the backup, preserve them and use a reviewed storage-only update instead. A running, controlled API can save `{"storage":{"type":"local","builtIn":false,"localPath":"./data/media"}}` via the admin configuration API before graceful shutdown. Require a successful save, no unscheduled restart and full local coverage before boot.

### B. After any API start, canary or production writes

**Do not restore the old database over current messages.** A switch back to Local Filesystem cannot see new remote-only files. Even the first boot can change references through expiry and cleanup.

1. Drain again as in step 3. Freeze all writers and background jobs. Before recovery, take a new time-stamped protected copy of the **current** full volume, including the current generated configuration. Preserve current S3 object metadata, versions where allowed, and the latest stored objects independently. Use new staging and restore locations. Keep the original frozen backup unchanged.
2. Build a fresh list from the current SQLite snapshot. The following read-only query represents desired files. Validate each path and its expected prefix against the verifier's layout before using it. Flag duplicate paths or abnormal values. Never construct shell commands from database values.

```sql
SELECT 'chat-media/' AS expected_prefix, mediaPath AS object_path
FROM messages WHERE mediaPath IS NOT NULL
UNION ALL
SELECT 'statuses/', mediaPath
FROM status_updates WHERE mediaPath IS NOT NULL;
```

3. In a new protected empty candidate media tree, reconcile **each current reference** against the current local volume and the exact remote key. Use the individual direct GET from step 5 for the small current inventory. Preserve each relative path. Distinguish a verified absent key from a denied or timed-out read. Inspect status expiries with the data owner before restoring any expired bytes.

| Current coverage | Recovery action |
| --- | --- |
| Same SHA-256 in both stores | Keep one verified local copy. |
| Remote only | Download to staging, verify length and SHA-256 against the current remote bytes, then place at the original relative path. |
| Local only | Preserve the current file. Record the fallback interval and compare any available independent hash or backup. |
| Same key, different bytes | Stop. Compare the prior manifest, object versions, current database and write history. Have the incident lead choose the proven current copy. |
| Missing from both or AWS unreachable | Restore a proven matching copy from independent backup if available. Otherwise declare the specific gap. Do not promise a complete rollback or silently discard new records. |
| No current reference | Keep out of the rebuilt tree. Investigate deletions, expired statuses and orphans under the approved retention policy. |

4. Run `node $Verifier inventory $Candidate $CurrentDb` on the rebuilt tree and current snapshot. Require zero issues. Compare hashes with the recorded current source for every path. Inventory alone checks local coverage and cannot prove which bytes won a conflict.
5. With the API stopped, have the volume operator preserve the existing tree separately and install the verified candidate at the **original** local path using the rehearsed Linux volume restore process. Preserve ownership, directory permissions and file modes. Re-run inventory against the installed tree and current database. Compare the resulting digest to the candidate. Do not replace profiles, account state, session history or database files.
6. Restore local configuration as in branch A only after the files are ready. If a storage-only change was saved during the controlled drain, verify it instead of restoring stale settings. Restart the same image, confirm local status, test old content and every newly created canary, and resume in stages. Retain a restricted copy of S3 until reconciliation and data-owner approval for disposal.

If a full disaster recovery restore becomes necessary, restore the matching database, profiles, configuration and media set together into an isolated volume. Validate it offline. Obtain explicit approval for any post-snapshot data loss before replacing active state. Never run a second copy of the WhatsApp account.

## 7. Monitor, back up and reclaim disk

| Time | Owner actions |
| --- | --- |
| First 15 minutes | Watch API availability, bucket probe, real capture success, session state, S3 errors and local file growth. Review the first expiry pass. Treat any unexplained missing expected archive as an incident. |
| First hour | Compare new database paths against current S3 keys. Investigate fallback, denied reads, failed puts, throttling and cleanup errors. Record latency and application error rates against the pre-change baseline. |
| Next 24 hours | Review a full status lifetime, inbound voice and PDF retrieval, current and noncurrent size, request charges, backup job and local disk trend. Check why every disappeared path was removed. |
| Until the agreed rollback deadline | Repeat daily reconciliation. Test an independent restore of sample old and new objects plus matching database references in isolation. Rotate credentials on the agreed schedule. Keep one named on-call owner. |

**Fallback recovery.** If the startup probe fails, OpenWA can write locally. It normally probes again every 60 seconds. Once reachable, it resumes remote writes without uploading intervening local files. A later outage after a good probe can instead cause archive errors. Pause capture, investigate, then take a fresh protected snapshot of both stores. Reconcile against current references using the table in step 6. Upload only missing, still-referenced local files to their exact keys under a controlled freeze. Verify every repaired key directly. Never sync a stale frozen tree after cutover.

**Backup design.** Keep consistent database and session snapshots, current config recovery material, a key manifest tied to each snapshot, and an independently recoverable copy of the corresponding S3 objects. Include any local-only delta. Protect the backup with separate access and approved retention. Track recovery time and recovery point against the agreed objectives. Test restores periodically and after identity or encryption changes. Versioning alone does not recover database references or protect against every account-level failure.

**Local reclamation requires separate approval.** After the rollback window and a proven restore, freeze writers briefly again. Compare each current local file against the latest database and a direct S3 GET. Quarantine only proven byte-identical duplicates outside the live media root using filesystem-level operations. Preserve local-only files, investigate differences and retain the writable root. Re-test old voice notes, PDFs, images and new S3-only files with duplicates absent. Restore from quarantine if needed. Never use `StorageService.deleteFile`, a session deletion, a broad directory wipe, a destructive sync or an S3 lifecycle rule to reclaim local duplicates.

Dispose of approved quarantined files, staging copies, temporary restore volumes, test credentials, exports, test objects and old versions on their authorized schedule. Record evidence of disposal. Do not erase a retained backup still needed for recovery. Disk savings are limited to verified local media removed. SQLite payloads, logs, profiles, application settings and the fallback directory remain.

## Alternative native export and import

The [admin storage controller](../../src/modules/infra/infra-storage.controller.ts) and [transfer implementation](../../src/common/storage/storage-transfer.ts) expose a server-side tar workflow. Use this as an alternative in a rehearsed environment, never in addition to a successful direct migration.

1. Freeze user writes, make an independent backup and manifest, then keep the source API in local mode for export. `GET /api/infra/storage/files/count` gives a useful baseline. `GET /api/infra/storage/export` creates a compressed archive under `data/exports` and returns a JSON `download` path on the server. Preserve it securely before the default one-hour cleanup timer or a later boot sweep for files older than 24 hours. Do not place it under the media directory.
2. Compare the archive entries and bytes against the manifest. Export can skip unreadable files. Check import limits in advance. Defaults are 200 MiB per entry and 100,000 entries. Confirm the approved archive is still present under the permitted exports directory.
3. Save target settings and restart with writers paused. Verify the intended bucket and S3 availability. Send `POST /api/infra/storage/import` with `{"filePath":"data/exports/<exact-returned-filename>.tar.gz"}` using the actual relative path. The importer writes to the active backend, can overwrite keys, skip entries or leave partial results. Avoid replaying an old archive after retention changes.
4. Inspect `imported`, `count` and `storageType`. Independently verify S3 keys and bytes and reconcile any expiration during restart. Apply the same acceptance tests and rollback rules. A successful response or a combined store count cannot prove a complete remote copy.

## Change record

Keep this in a restricted operations record. Exclude access keys, secret values, account contents, chat identifiers and per-object paths from general tickets.

- [ ] Change lead, cloud owner, data owner, on-call and rollback decision maker named
- [ ] AWS account, region, bucket, retention, cost owner and runtime credential model approved
- [ ] Maintenance start, cutover deadline, measured restore time and acceptable recovery point recorded
- [ ] Service image, current volume, database paths and unchanged startup configuration confirmed
- [ ] Rehearsal and pre-change restore passed, protected backup locations and digests recorded
- [ ] Last events, session intent, freeze time and successful shutdown recorded
- [ ] Original, restored and remote file totals, byte totals, manifest digests and zero discrepancies recorded
- [ ] Active destination verified, old and new media tested, no unexpected fallback, status changes explained
- [ ] Go/no-go decision, operator, UTC timestamp and any rollback steps recorded
- [ ] Monitoring, backup restore, cleanup approval, remaining copies and disposal dates recorded
