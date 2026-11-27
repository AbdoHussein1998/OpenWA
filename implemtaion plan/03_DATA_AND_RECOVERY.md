# Plan 03 — Data integrity and session recovery

Owner: Agent 3 | Branch: `feature/data-recovery` | Gate: G3. Read [master](00_MASTER_PLAN.md). Phase 3.1 can start at G0; storage implementation after G1 and retirement-dependent recovery after G2.

## Objective and baseline

Resolve database drift (F), authentication-preserving backup/restore (E), interrupted permanent deletion (G). Existing data source defaults to SQLite; main DB has its own SQLite data source. Migration drift snapshot and proxy audit exist. Existing portable backup v2 is offline, empty-target, strips proxy secrets, archives runtime history and restores STOP; `restore-fresh` deliberately needs empty auth roots and fresh pairing. Do not treat archived attempts as executable proof. Existing durable deletion reserves via ownership columns, protects name/proxy capacity, rejects unverified runtime, and cannot resume after owner crash. Preserve normal successful deletion; add recovery only with exclusive storage and verified retirement. Proxy deletion is not session deletion.

## File scope

| Path (repo-relative) | Responsibility |
|---|---|
| `backend/src/database/**` | Own entity lists, migration discovery, CLI, audits and all migration IDs; drift tests at `migrations/__tests__/migration-drift.spec.ts` and fixture |
| `backend/src/modules/session/entities/**`, `backend/src/modules/proxy/entities/**` | Schema changes only with consumer approval |
| `backend/src/modules/infra/proxy-backup-v2.ts`, `proxy-backup-v2.policy.ts`, `proxy-restore-fresh.policy.ts`, `proxy-backup-v2.integration.spec.ts` | Portable backup and recovery policy |
| `backend/src/database/proxy-backup-cli.ts`, `proxy-backup-file.ts` | Offline operator entrypoint, safe bounded file access |
| `backend/src/modules/infra/infra-data.service.ts`, `infra-data.controller.ts`, `export-tables.ts`, `table-importers.ts`, `migration-tables.types.ts` | Review existing import/export and maintenance fences; online path remains gated unless proven |
| `backend/src/modules/session/durable-session-deletion.ts`, `session-deletion-reservation.ts` | Crash-resumable purge and finalization |
| New provider-specific auth storage files under `backend/src/engine/builtin/{baileys,whatsapp-web-js}/` (proposed) | Implement approved storage contracts; Agent 1 reviews registration |
| `backend/src/engine/adapters/baileys-session-store.ts`, `backend/src/engine/browser/browser-profile.manager.ts`, `runtime/browser-managed-profile-purge.ts` | Coordinate with Agent 2: canonical roots/locks, no conflicting writes |
| `backend/src/modules/session/session.service.ts`, `session-engine-lifecycle.service.ts`, `session-crash-recovery.ts` | Requests to Agents 1/2; consume trusted proof and invoke deletion startup recovery |
| `backend/src/config/storage-root.ts`, `env.validation.ts`, Docker volumes | Inspect; changes through Agents 0/4 |
| `backend/test/data-recovery/**` (proposed), colocated integration specs | Real migrations, backup/restore, interruption cases |
| `docs/data-recovery/{architecture,workflow,classes}.md` | Mandatory source-aligned docs |

No distributed transaction coordinator or SDK. No destructive auto-sync, snapshot regeneration to hide drift, backup of live mutable profile without approved consistent-snapshot mechanism, cross-engine auth conversion or online replacement of running sessions.

## 3.1 — Schema consistency

Run baseline dependency-installed migrations and entity comparison for data SQLite, data PostgreSQL and main SQLite. Inspect `data-source.ts`, `data-source-main.ts`, `data-entities.ts`, `main-entities.ts`, `migration-files.ts`, `pg-boot-migrations.ts` and existing schema adoption logic. Inventory migrations, FK lifetimes, primary/unique/partial indexes, CHECK constraints, defaults, UUIDs, nullability, JSON types and migration ledger. Use actual supported bootstrap path, test fresh DB and upgrade representative existing copy. Compare drift against existing known snapshot; classify legitimate migration-owned SQL vs real mismatch. Do not drop or rewrite deployed migrations. Use forward corrective migrations with unique timestamps reserved in one ledger; verify SQLite rebuilds preserve data/constraints and PostgreSQL transactional DDL. Record before/after schema diff, row counts/checks, FK checks and rollback/restore rehearsal. Agent 2 requests persistent runtime identities; Agent 3 owns migrations. Do not add per-session engine selection. Confirm data DB with operator; if undecided run both support lanes; main stays SQLite. Keep both synchronization flags false. G3 requires real drivers, not only node:sqlite fixture SQL.

## 3.2 — Authentication backup and restore

Inventory effective auth roots for active and historical providers: env overrides, Baileys per-session stores, Chromium profiles incl managed namespaces, permissions/UID/GID and mounted volume identity. Prove no live writers: stop sessions, flush state, retire runtime, stop backend or enforce exclusive offline maintenance. Operator must confirm acceptable downtime; default plan uses offline backup. Pair DB and auth snapshot in one versioned manifest with engine ID/version, provider/artifact, session ID/name/account mapping, checksums, schema/migrations, root mapping and encrypted payload. Keep portable v2 compatibility; use a new explicit version/container for authenticated backup, not silently change v2 wire format. Encrypt authenticated material and proxy secret bundle using approved authenticated encryption and external key management; avoid plaintext staging/logs, password-derived public hashes and path traversal/symlink/hardlink escapes. Preserve managed proxy secrets via separate encrypted export/reprovision with key rotation policy. No key embedded in archive. Stream/bound sizes, safe temp permissions, atomic publication. Validate integrity before restore, empty isolated destination, correct engine and runtime compatibility, source not still active, target roots exclusive. Use staged directories and durable journal/atomic promotion with rollback/compensating recovery across filesystem and DB; no assumption they share ACID. Restore STOP, archive history, establish new verified runtime lineage only after storage ownership and complete import. Explicit Start only; verify expected account identity without logging credentials; mismatch quarantine, revoked/expired auth may require QR. No automatic downgrade to fresh pairing unless operator chooses it. Test corrupt archive, wrong key, wrong engine, source active, path traversal, missing profile, interrupted restore and successful real pairing-free reconnect for both engines separately.

## 3.3 — Interrupted permanent deletion

Retain durable reservation and normal flow. After G2 verified retirement, define durable stages (reserved, purge pending/in progress, verified purge, finalize) or equivalent idempotent journal. Bind session ID, name, generation, provider/storage identity, reservation token and exact auth roots. On startup prove exclusive process/container ownership and no surviving runtime, then adopt reservation using conditional DB update; unknown or remote storage stays fenced. Idempotent credential purge must not touch unrelated sessions; lock all historical provider namespaces in stable order, verify exact canonical paths and absence; repeat safely if crash after purge. Revalidate token/row/version under transaction; delete row/tombstone and release proxy capacity only after cleanup proof. Keep messages/audit/runtime history and FK semantics. Notify post-commit. Refuse new Start, same name reuse and assignment while reserved. Tests: kill at each stage incl before/after purge, two requests same name, partial purge, DB failure, missing profile with known root, unverified runtime, repeated retry, history preserved. Proxy deletion remains STOP/disconnect only and must not invoke purge.

## G3 completion

Provide real migration evidence, restore/deletion failure-injection results, storage and encryption runbook, migration ledger and actual docs. If storage/backup policy unknown, retain offline restricted behavior and mark feature blocked. Agent 4 independently verifies live recovery. See [architecture](../backend/docs/data-recovery/architecture.md), [workflow](../backend/docs/data-recovery/workflow.md), [classes](../backend/docs/data-recovery/classes.md).
