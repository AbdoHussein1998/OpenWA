> **Current delivery behavior (27 December 2026).** The phase 1 diagram, settings and route descriptions below are a historical snapshot. Current ingestion uses loopback offset notifications, the shared data connection and checkpoint recovery. See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

> **Update (23 December 2026 — Unified `data` Database Storage):** `DailyLogArchiveService`, `application-daily-log.entity.ts` (on the always-SQLite `main` connection), the standalone `application-logs.sqlite` sidecar, and the filesystem-only `cold/` archive catalog have been superseded. Operational logs, spool checkpoints, derived incident projections, and archive metadata now live as camelCase TypeORM entities (`LogEvent`, `LogIngestionCheckpoint`, `LogIncidentProjection`, `LogIncidentScope`, `LogIncidentEvidence`, `LogIncident`, `LogIncidentLink`, `LogArchive`) in the shared **`data`** database (PostgreSQL or SQLite), following the same pattern as `Session` and `Message`. See [06-phase5-hot-storage.md](06-phase5-hot-storage.md) and [07-phase6-archive-retention.md](07-phase6-archive-retention.md). Legacy migration `migrations-main/1794873600000-AddApplicationDailyLogs.ts` is retained untouched on `main` as historical record.

# Logging V2 — Phase 1 baseline and compatibility contract

Status: source inventory completed; standalone tool tests passed; application-suite and production measurement gates pending. This phase introduces no runtime changes.

## Baseline provenance

Input: latest supplied `src.zip`, SHA-256 `5df086d45b59b8742b4d553841348beb42e08b4fa0e5a1c46209dd44e7bb9791`. Contains `src/` only. No package manifest, lockfile, tsconfig, Jest configuration, frontend, production logs or running deployment supplied. This is a static source review. `inventory-v1.json` records source-relative paths, line numbers, syntactic logging candidates, literal structured event names, operation names and explicitly named metadata keys. It does not copy log message strings or metadata values. Dynamic spreads and object references are marked; type resolution, indirect dispatch and dependency internals are not included. Counts are call sites, not rates or guaranteed coverage.

## Current pipeline and ownership

```mermaid
flowchart TD
  A[Custom logger factory / Nest DI / Nest Logger adapter] --> B[LoggerService.writeLog]
  C[Request ALS: request ID and API key actor] --> B
  B --> D[Sanitize and normalize, legacy flattening]
  D --> E[Console threshold and JSON / pretty output]
  D --> F[Process-wide DailyNdjsonWriter: all emitted levels]
  F --> G[UTC daily NDJSON per instance and boot]
  G --> H[DailyLogArchiveService: prior-day segments]
  H --> I[Main SQLite: gzip chunks and archive metadata]
  G --> J[Admin today API]
  I --> K[Admin history and download API]
  L[AuditService] --> M[Separate audit records]
```

All paths below are relative to `src/`.

| Owner | Current contract / evidence |
|---|---|
| `common/services/logger.service.ts` | Transient logger, `createLogger`, Nest-compatible method surface, `event`, `withOperation`; builds UUID, UTC timestamp, context, inferred source, process identifiers; writes to spool before console filtering. |
| `common/services/logger.module.ts` | Global module, main TypeORM connection, archive service/controller and shutdown service. |
| `main.ts` | Loads environment before imports that consume it; sets console level; passes custom logger to NestFactory; registers process monitors. Native `new Logger()` callers normally route through Nest's configured adapter after it is installed. |
| `common/services/request-context.ts`, `common/middleware/request-context.middleware.ts` | AsyncLocalStorage request ID and API key actor. Client-supplied ID is accepted only if alphanumeric/dash and 1–128 characters. Not necessarily globally unique or trusted as a causal identifier. |
| `configure-app.ts` | Request context is installed after body parsers. Early parser failures can lack request IDs. |
| `common/services/logging/log-sanitizer.ts` | Key-based redaction, allowlisted strings, bounded text and recursion, binary omission, basic error serialization. Not a guarantee of complete PII removal. |
| `common/services/logging/log-writer.ts` | Process-wide writer; filename `YYYY-MM-DD.<instance>.<boot>.ndjson`; target entry cap 32 KiB, current pending stream cap 16 MiB, stream HWM 256 KiB; best-effort stderr fallback. |
| `common/services/logging/daily-log-archive.service.ts` | Five-minute maintenance, 15-minute leases, 256 KiB gzip chunks, source fingerprint, verified committed archive before unlink, oldest-first retry and UTC day retention. |
| `common/services/logging/application-daily-log.entity.ts` | `application_daily_logs`, `application_daily_log_chunks` in main DB. |
| `common/services/logging/log-query.controller.ts` | Admin and unscoped key requirements, existing routes below. |
| `modules/infra/infra-config.controller.ts` | Runtime console/retention updates subject to environment pinning; acknowledgement required to reduce retention. |
| `config/process-error-monitor.ts` | Uncaught monitor does not swallow fatal exceptions; unhandled rejection handler deliberately logs and stays up, with page-context-loss downgrade. |
| `config/bootstrap-fatal.ts`, `common/services/shutdown.service.ts` | Existing exit codes, bounded teardown and actual `process.exit`; archive service flushes on module destroy but later events can remain pending. |
| `modules/audit/` | Separate persistent audit records, authorization and retention semantics; do not merge into operational logs. |

### Inventory summary (generated from the supplied source)

- 657 production TypeScript files scanned; 777 logger-method candidates (197 log, 282 warn, 66 debug, 141 error, 91 event).
- 68 custom factory/construction candidates, 8 Nest logger constructors, 3 native logger factories/calls; 91 explicit structured-event call sites with 84 distinct literal event names. Includes the three `operation.*` events inside `withOperation` itself; no production caller of `withOperation` was found by the scan.
- 16 direct console sites, of which 3 are the intentional central console transport; 4 direct stdout/stderr sites, of which 1 is the writer's intentional emergency sink. 11 emergency helper calls and one direct central writer call.
- Major call-site groups: engine adapters 205, session 127, core plugins 59, message 48, webhook 37, Docker 33, auth 27, infra 24, integration 22, browser 19. These are syntactic counts, not runtime volumes.

### Bypasses and native sources

| Path | Current output | Later action |
|---|---|---|
| `config/load-env.ts` (4 calls) | Bootstrap console before configured logger | Phase 4/8: preserve minimal startup diagnostics; review safe buffering without importing logger before env load. |
| `main.ts` (6 calls) | Startup console announcements and warnings | Phase 8: route operational warnings through structured logger, preserve CLI usability. |
| `configure-app.ts` (1 call) | Direct warning | Phase 8: route safely into central logger. |
| `common/utils/secret-file.ts` (2 calls) | Permission warnings include path/error text | Phase 2/8: redact and classify; avoid dependency cycle. |
| `engine/browser/staging/browser-plugin-staging-cli.ts` (3 writes) | CLI JSON stdout and usage/error stderr | Keep stdout machine-readable; add separate sanitized diagnostic channel only if required. |
| `common/services/logging/log-writer.ts` | Emergency stderr, intentionally independent | Keep nonrecursive, bounded fallback. |
| `engine/adapters/baileys-logger.ts` | Native diagnostics default silent; opt-in safe categories; no session-scoped arguments | Phase 7: bind session/generation, never retain raw frames. |
| `app.module.ts`, `config/configuration.ts` | TypeORM logging controlled by `DATABASE_LOGGING` (default false) for both DB connections | Phase 8: review actual driver/logger integration in full project; never enable raw SQL/parameters for baseline by default. |
| Browser child processes, plugin subprocesses, external dependencies | Source scan cannot establish complete stdout/stderr capture or runtime sink routing | Phase 7/8: verify deployment and subprocess contracts; collect bounded safe summaries. |

### Existing configuration contract

| Setting | Behavior in supplied source |
|---|---|
| `LOG_LEVEL` | Console threshold, default INFO; not the spool threshold. |
| `LOG_FORMAT` | JSON or pretty; production JSON otherwise pretty; static override supported. |
| `LOG_ARCHIVE_DIR` | Default `./data/log-spool`, resolved on writer initialization. |
| `LOG_INSTANCE_ID` | Hostname fallback; filename-safe normalized value. |
| `LOG_RETENTION_DAYS` | Integer 1–365, default 30; cleanup of completed DB archives only. |
| `BAILEYS_LOG_LEVEL` | Silent unless configured to trace/debug/info/warn/error. |
| `DATABASE_LOGGING` | TypeORM logging toggle; false unless `true`. |
| `NO_COLOR`, `FORCE_COLOR` | Pretty console color policy. |

No new env variables are activated in Phase 1. Phase 2 must test config precedence and env validation in the full checkout, including current operator-supplied settings and generated config. Do not alter retention or trigger cleanup during baseline measurement.

### Existing query contract

Routes relative to `/api` (global prefix in full app). All require unscoped admin access. Preserve route names, response shapes, authentication and gzip downloads during migration.

| Method and route | Current semantics |
|---|---|
| GET `/infra/logs/status` | Writer/archive status, retention, backlog and DB health. |
| GET `/infra/logs/today` | Current UTC day's spool, optional sessionId/incidentId, default 200 max 1000; last matches in file scan order, not a globally sorted timeline. |
| GET `/infra/logs/archives` | Completed archives, optional dateUtc. |
| GET `/infra/logs/history` | Required dateUtc; sessionId/incidentId/limit; scans up to 50 completed archives in creation order. |
| GET `/infra/logs/archives/:archiveId/download` | Gzip NDJSON stream for a completed archive. |

Pending prior-day spool files are not included in today/history queries. Neither query guarantees rolling 24-hour completeness. The frontend is absent, so frontend consumers and exact response expectations need confirmation in full checkout. Inspect client calls before retiring any legacy fields or endpoints.

## V1 compatibility contract (must preserve unless explicitly migrated)

1. Existing logger methods, factory, DI injection, explicit `event` and generic async `withOperation` remain callable. Preserve operation return value and original thrown error identity.
2. Console JSON and NDJSON share sanitized data; console pretty is presentation only. Disk accepts emitted trace/debug even if console is INFO. Any change to storage filtering in Phase 2 must be explicit and documented.
3. Existing fields (`eventId`, `timestamp`, `level`, `context`, `message`, `source`, `instanceId`, `bootId`) stay readable; optional identity fields and legacy top-level metadata such as `action`, `trace`, `sessionId` remain compatible during migration. Preserve all literal event names in the catalog unless an explicit alias or migration exists.
4. Request ALS and audit attribution retain existing isolation and lifecycle. Do not conflate request IDs with workflow IDs.
5. Preserve operational-log admin authorization, retention confirmation, archive integrity and the separate audit store.
6. No business control flow changes: logging/incident processing never decides session ownership, proxy assignment, browser selection, retry or authentication outcomes.

Known defects are not compatibility promises: partial canonical protection, arbitrary free-text leakage risk, 1024-character truncation, missing error causes, unbounded backlog under prolonged failure, severity-blind drops, partial ordering and incomplete queries. Do not write regression tests that require these bugs to persist.

## V2 contract (design only; implement in later phases)

- Add `schemaVersion: 2`, unique event ID, UTC timestamp, per-boot sequence, component classification and optional typed correlation IDs; legacy reader treats absent schemaVersion as V1. New canonical keys cannot be overridden by legacy metadata. Maintain compatibility adapter through migration.
- Required event envelope: schemaVersion, eventId, timestamp, sequenceNumber, severity (`level`), source, component, context, message, instanceId, bootId, processId. Explicit structured events require stable `eventType`; legacy calls may use a documented generic event type. Operation start/outcome share operation ID; correlation ID spans logical workflow; engine generation and browser instance IDs identify concrete lifetimes. Incident ID spans failure/recovery; never infer root cause solely from temporal proximity.
- Validate and sanitize before all sinks. Bound errors, cause chains, stacks, metadata and serialized bytes. Avoid raw auth, QR, messages, cookies, profile data, raw protocol frames and proxy secrets. Tests must verify both console and persistence paths. Treat free text as potentially sensitive; no claim of perfect detection.
- Separate console and storage thresholds, preserving critical lifecycle and failure signals. Expose counters for drops, truncation, write failures and indexing lag. Reserve priority capacity; no unlimited queues or unconditional durability claims.
- Rolling query default 24 hours across UTC midnight, stable cursor, explicit completeness metadata. Hot index is replayable from spool with unique IDs and transactional checkpoints. Preserve source until verified archival/recovery conditions and explicit disk policy allow deletion.
- Single-node initial architecture is a proposal; shared-volume multi-replica ownership and indexing need explicit validation. No new Kafka/Redis/Elasticsearch infrastructure in this phase.

## Risk register and phase ownership

| Risk | Evidence | Phase |
|---|---|---|
| Canonical `status`, `operation`, `elapsedMs` can be overwritten by legacy merge | logger.service.ts protected-fields set incomplete | 2 |
| Unknown string fields omitted, stack limit 1024, error causes absent; interpolated identifiers may leak | sanitizer plus message projector free-text calls | 2 |
| Request correlation does not cross all callbacks/jobs, generation/incident IDs inconsistently supplied | request-context, event catalog | 3/7/8 |
| No guaranteed crash flush; severity-blind overload | writer, process monitor, shutdown | 4 |
| Prior-day unarchived logs invisible to existing queries | archive query implementation | 5 |
| Oldest-first retry blocks healthy files; malformed line blocks segment | archive maintenance/fingerprint | 6 |
| Browser V3 installation stages lack explicit structured event calls in package-install directory | inventory plus directory review; may expose state via other mechanisms | 7/8 |
| Baileys native logger not scoped to session | factory has no context parameter | 7 |
| No universal access-log entry for every outcome found | configure-app + metrics middleware/interceptor review | 8 |
| Frontend compatibility and real performance unknown | src-only upload | 1/11/12 |

## Completion gates

- [x] Latest source inspected; inventory and event catalog generated.
- [x] Compatibility and future contract documented; risks assigned to phases.
- [x] Standalone inventory and spool measurement tooling tested (Node 22).
- [x] Six Jest characterization cases added; production sources unchanged.
- [ ] Run existing and added Jest tests in complete repository using actual test configuration.
- [ ] Inspect actual frontend consumers, package/lockfile, deployment and storage mounts.
- [ ] Capture baseline measurements using `02-measurement-runbook.md`; agree performance targets and retention capacity.

Phase 2 may be prepared independently, but production implementation acceptance requires the outstanding Phase 1 gates. No production runtime modifications, database migrations or environment updates are included in this patch.
