# OpenWA administrator guide for Amazon S3 media storage

> **Start with the [final session storage and deletion plan](session-storage.md).** It keeps Brave profiles unchanged on local disk. The release described below uses one bucket and a fixed `media/` prefix. Session directories under `whatssapp/sessions/<session_id>/data/` and the separate `tombstone-sessions` bucket require application changes. Do not put a path in the bucket or endpoint field.

OpenWA can store newly archived chat attachments and status files in a private Amazon S3 bucket. The current deployment can switch from the Infrastructure page without editing the startup `.env`, changing the database or rebuilding the service. **Saving a configuration does not copy existing files.** For a populated server, follow the [migration and rollback runbook](migration.md) before saving anything.

[Deployment audit and recommended changes](audit.md) · [Runtime IAM policy template](openwa-s3-policy.json) · [Read-only verifier](../../scripts/storage/verify-media.mjs)

## What moves

| Data | With external S3 enabled and reachable |
| --- | --- |
| Chat PDFs, voice notes, images, videos and other successfully archived files | The API writes bytes under `media/chat-media/`. Existing files need a separate copy. |
| Archived WhatsApp status files | The API writes under `media/statuses/`. Normal expiry continues. |
| Messages, message IDs, attachment paths, MIME types, inline/base64 payloads, status records | Stay in the current database. No SQL rewrite or PostgreSQL migration is required. |
| Browser profiles, session credentials, database files, application secrets, logs, plugins, temporary exports | Stay on the protected application volume. Never copy that volume to the media bucket. |
| New files written during initial S3 unavailability | Stay in the local fallback directory until an operator reconciles them. |

A row with `mediaPath = chat-media/SESSION/ID.pdf` points to `/app/data/media/chat-media/SESSION/ID.pdf` locally or `s3://BUCKET/media/chat-media/SESSION/ID.pdf` remotely. A status uses `statuses/SESSION/ID.jpg` in the same way. Keep the original case, names and extensions. The service adds `media/` exactly once. Use the bucket name alone in the dashboard.

Users continue to open files through the authenticated OpenWA API. No public bucket, direct S3 URL, browser AWS keys, new CORS rule or change to the conversation interface is needed. Capture limits, which directions are archived, on-demand recovery, inline copies, retention and session deletion behavior remain governed by OpenWA. Changing storage does not recover unavailable history or deduplicate repeated attachments.

## 1. Choose the destination

| Option | Dashboard selection | When to use it |
| --- | --- | --- |
| Amazon S3, recommended for off-host storage | Amazon S3, built-in off, endpoint empty | Follow this guide and the AWS runbook. |
| External S3-compatible service | Amazon S3, built-in off, provider HTTPS endpoint without bucket or prefix | Test path-style addressing, signing region, certificates, missing-key semantics, listing, expiry and recovery with that provider first. The AWS verifier targets AWS only. |
| Bundled MinIO | Amazon S3, built-in on | Local development. The Compose data volume still consumes host disk. The dashboard supplies preset credentials and the container has separate startup requirements. |
| Local Filesystem | Local Filesystem, original storage path | Current deployment or an approved rollback after restoring all current files locally. |

A writable local directory remains mandatory. If the requirement is zero local media writes, short-lived runtime credentials only, or an immediate error whenever S3 is unavailable at boot, complete the [engineering changes](audit.md#engineering-backlog) first.

## 2. Prepare a private AWS bucket

1. Have the data owner approve the AWS account, region, permitted content, retention of deleted data, recovery window, and access to backups. Record the bucket owner's 12-digit account ID separately. Use one empty general purpose bucket per independent OpenWA database and environment. Never point a test instance at the production bucket. Both instances can sweep unreferenced files.
2. Pre-create the bucket with a lowercase name using letters, numbers and hyphens. Choose the exact region explicitly. Use S3 Standard for media that needs immediate playback. Enable all Block Public Access settings, use Bucket owner enforced with ACLs disabled, and require TLS through the bucket policy. [AWS S3 security guidance](https://docs.aws.amazon.com/AmazonS3/latest/userguide/security-best-practices.html) and [Object Ownership](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-ownership-new-bucket.html)
3. Select default encryption. SSE-S3 is the simplest compatible option. For a customer-managed SSE-KMS key, keep it in the bucket region and grant the required `kms:GenerateDataKey` and `kms:Decrypt` rights through IAM and the key policy to the appropriate writers and readers. The API sends no explicit encryption or ACL headers. A policy requiring a particular request header can therefore block writes even with bucket defaults. Test a real application upload. [AWS encryption requirements](https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingKMSEncryption.html)
4. Agree on recovery versus deletion before enabling versioning. In a versioned bucket a normal delete creates a delete marker and earlier versions can still hold bytes and incur cost. Define approved noncurrent-version expiry, delete-marker cleanup and backup expiry separately for chat and status data. Avoid independent expiry or archive-tier transitions of current referenced objects. If enabling versioning for the first time, allow AWS's recommended 15 minutes before writes. [Versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html), [deleting versions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html) and [enablement timing](https://docs.aws.amazon.com/AmazonS3/latest/userguide/manage-versioning-examples.html)
5. Allow DNS and HTTPS access from the API container and migration workstation to the approved regional S3 service. Check time synchronization and trusted certificates. Keep the admin connection on trusted HTTPS or a secured local tunnel. Never disable certificate verification.

### Permissions and credentials

The following policy applies only to the existing single-bucket implementation. The [planned access model](session-storage.md#implementation-and-migration) separates runtime, archive and deletion permissions.

Use separate identities. The [identity policy template](openwa-s3-policy.json) is for the running API in the commercial AWS partition. Replace **both** occurrences of `REPLACE_WITH_BUCKET_NAME`. Review any other grants and bucket denies. Do not paste the template into a bucket policy.

| Identity | Access |
| --- | --- |
| Platform administrator | Provision and protect the bucket, key, IAM, monitoring, retention and recovery. Keep this access out of OpenWA. |
| Runtime API | `s3:ListBucket` on the dedicated bucket and `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` only under `media/*`. No bucket creation, public ACL, version deletion or policy management. |
| Temporary migration profile | Bucket list and `PutObject` under `media/*` for the upload. Permit multipart abort if needed for larger transfers. No delete or bucket administration. |
| Verification profile | Bucket list and `GetObject` under `media/*`. Add decryption rights if needed. Use a separate controlled recovery identity for older versions. |

The application checks `HeadBucket` without a prefix. Restricting all bucket-list permissions with an `s3:prefix` condition can break that check. Bucket-wide listing can expose object names, hence the dedicated bucket. [HeadBucket permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadBucket.html) and [S3 action mapping](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)

AWS recommends temporary role credentials for workloads. This version of OpenWA explicitly constructs an S3 client with a static key pair. It cannot use an instance role alone or session-token credentials through this form. If approved, use a dedicated, narrowly scoped service identity, store the pair in the organization's secret manager, and plan rotation. Otherwise hold the switch for role support. Never use a root key. Operator CLI profiles can use temporary credentials. [AWS IAM guidance](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html)

## 3. Configure OpenWA as an administrator

Use an unscoped administrator account. For an existing installation, do this only at the **save** step in the [runbook](migration.md#3-drain-and-save). First protect the previous generated settings and review the whole form. The dashboard submits other infrastructure sections too.

Open **Infrastructure → Storage Configuration**.

| Field | Value for AWS | Saved setting |
| --- | --- | --- |
| Storage type | **Amazon S3** | `STORAGE_TYPE=s3` |
| Use Built-in MinIO Container | **Off** | `MINIO_BUILTIN=false` |
| Bucket Name | Exact pre-created name, no scheme or slashes | `S3_BUCKET` |
| Region | Exact bucket region, for example `eu-west-1` only if that is the actual location | `S3_REGION` |
| Access Key | Runtime access key ID | `S3_ACCESS_KEY_ID` |
| Secret Key | Matching runtime secret | `S3_SECRET_ACCESS_KEY` |
| Custom Endpoint (optional) | Clear the field for AWS. An explicit endpoint switches to path-style requests. | `S3_ENDPOINT` removed |

Leave database, cache, engine, chat capture and retention settings unchanged. Select **Save Configuration** and choose **Restart Later** for a controlled cutover. Confirm the save succeeded, verify the intended settings, then restart the API at the approved step. Avoid further saves before restart, including from another admin tab. The form takes the mode from the running process.

**Where settings live.** The API writes `/app/data/.env.generated`, a plaintext secret file intended to be mode `0600`. Protect the volume, Docker access, and all backups. The startup `.env` stays unchanged. Non-empty process settings and project `.env` values take precedence over generated values. Check for pinned settings and legacy `S3_ACCESS_KEY` or `S3_SECRET_KEY` values before switching. A blank key field normally preserves the previous secret. Changing accounts or rotating requires entering both new values. Saving S3 clears the generated custom local path. On this deployment the fallback default already matches `./data/media`.

### Admin API equivalent

For change automation, an authorized administrator can send just the `storage` section to `PUT /api/infra/config` over a protected connection. The following is a **schema example**. Substitute the two secrets in memory. Keep request bodies out of shell history, logs, tickets and source control.

```json
{
  "storage": {
    "type": "s3",
    "builtIn": false,
    "s3Bucket": "replace-with-approved-bucket",
    "s3Region": "replace-with-region",
    "s3AccessKey": "<runtime-access-key-id>",
    "s3SecretKey": "<runtime-secret>",
    "s3Endpoint": ""
  }
}
```

Check the response body for `saved: true` even with HTTP 200. Confirm `GET /api/infra/config` shows the target bucket, region, empty endpoint and `storage.s3CredentialsSet: true`. The secret values are withheld. A saved configuration becomes active on restart. Treat a change between two S3 buckets as another migration even if the dashboard shows no pending type change.

## 4. Prove that S3 is serving media

1. Check `GET /api/infra/status` after restart. Require `storage.type = s3`, `builtIn = false`, the approved bucket and `s3Available = true`. Inspect boot logs for fallback or bucket errors. The flag records a successful probe and can stay true during a later outage.
2. Receive an approved test image, PDF and voice note on an isolated test conversation. Use inbound messages where outbound archival is disabled. Verify new database paths, direct S3 object reads and matching bytes, and absence of new local-only files. Then open, download or play each through OpenWA.
3. For migrated content, check old files against the frozen hashes. Use the authenticated stored-media GET and a direct S3 GET. The UI can use inline data or local read-through. A count or a successful preview alone cannot prove remote storage.
4. Test an unexpired status if available and confirm normal expiry later. Test deletion on disposable lab content only. Review archive failures, S3 errors, latency, local disk growth and backup health.

## 5. Operate and troubleshoot

| Symptom | Action |
| --- | --- |
| Saved S3 but status says local | Check the save response, restart, conflicting admin saves, process and project pins, and that the correct data volume is mounted. |
| S3 unreachable at startup | Pause intake. Check bucket spelling, region, endpoint, DNS, clock, TLS, credentials and `ListBucket`. Look for fallback writes. The default retry interval is 60 seconds. Recovery does not upload the backlog. |
| Status green, new archives fail | Test a real authorized put/get in isolation. Check object permissions, key policies, default encryption requirements and connectivity. The initial probe tests bucket access only. Treat missing captures as an incident. |
| Old files work but are missing remotely | Check the exact `media/` prefix and direct remote hashes. OpenWA can read a missing S3 key from local disk. Reconcile both stores while writes are paused. |
| PDFs open but audio or pictures fail | Check whether those rows have inline copies, a `mediaPath` or neither. Verify the bytes under the exact key. A file absent from both sources cannot be recovered by a storage switch. |
| Counts or disk use look wrong | Separate live objects, old versions, local fallbacks, inline database bytes, profiles, exports and backups. Look for duplicate prefixes and expected status expiry. |
| Need to rotate the key | Issue a second scoped pair, validate, save both fields, restart in a controlled window, verify real writes and reads, then retire the old pair and update recovery materials. |
| Need to return to disk | Follow [rollback](migration.md#6-rollback). Switching to Local Filesystem clears generated S3 settings and cannot fetch remote-only files. |

Do not use OpenWA's delete API to remove duplicate local copies. When S3 is active, the API deletes the same key from **both** stores. For local disk reclamation use the [controlled cleanup procedure](migration.md#7-monitor-back-up-and-reclaim-disk).
