# OpenWA handoff · 23 December 2026

## Unified PostgreSQL operational logging on 23 December

- **Root cause replaced:** Operational logs were previously isolated inside `/app/data/log-spool/hot/application-logs.sqlite` via a standalone `better-sqlite3` worker, cold archives used filesystem-only `cold/` files (`LogArchiveCatalog`), and legacy migration `migrations-main/1794873600000-AddApplicationDailyLogs.ts` targeted the always-SQLite `main` DB. In addition, local `.env` was still running the `data` connection on SQLite instead of PostgreSQL.
- **TypeORM `data` entities & migration (`Session`/`Message` style):** Added 8 camelCase entities under `backend/src/modules/logging/entities/` (`LogEvent`, `LogIngestionCheckpoint`, `LogIncidentProjection`, `LogIncidentScope`, `LogIncidentEvidence`, `LogIncident`, `LogIncidentLink`, `LogArchive`) registered in `data-entities.ts`, excluded from `/api/infra/data/export` via `EXPORT_TABLE_EXCLUSIONS` (`export-tables.ts`), and created by dual-dialect migration `backend/src/database/migrations/1798040000000-AddApplicationLoggingTables.ts`.
- **Pipeline, retention, and `pg_cron`:**
  - `LoggerService` continues writing asynchronously to the local NDJSON spool at default storage level **`trace`** (all levels `fatal` through `trace`).
  - `LogHotStorageService` now ingests directly into the shared `data` database (`log_events` + `log_ingestion_checkpoints`), runs `LogDbIncidentService` projections, and retired the `application-logs.sqlite` worker.
  - `LogArchiveService` records committed sealed segments in `log_archives`, unlinks sealed local spool files after DB commit, streams gzipped NDJSON downloads directly from `log_events`, and caps local disk spool/quarantine/owner retention at **24 hours** (`LOG_DISK_RETENTION_HOURS=24`).
  - Built-in PostgreSQL now builds from `backend/docker/postgres-pgcron.Dockerfile` (`postgres:16-bookworm` + `postgresql-16-cron` 1.6) with `shared_preload_libraries=pg_cron` and `backend/scripts/postgres-init-schema.sh` enabling `pg_cron`. Startup `ensureLogPgCronJob()` registered **`al_hakim_log_truncate_6m`** on **`0 0 1 */6 *`** (6-month `TRUNCATE` of `log_incident_links`, `log_incidents`, `log_incident_evidence`, `log_incident_scopes`, `log_events`, `log_archives`, resetting `log_incident_projection`), with rolling `LOG_RETENTION_DAYS=180` deletion fallback when `pg_cron` is absent.
  - Updated `docker-compose.yml`, `docker-compose.dev.yml`, `backend/.env.example`, `env-precedence.ts`, `docker.service.ts`, and `compose-parity.spec.ts` for the new `LOG_*` variables and `al-hakim-postgres-pgcron:16` spec.
- **Cutover & data preservation:**
  - Default deployment mode restored (no `.env` database pinning): `DATABASE_*` and `COMPOSE_PROFILES` are unset in `.env`, so `al-hakim-api` starts cleanly on SQLite (`/app/data/al-hakim.sqlite`, holding all `log_*` tables alongside `sessions` and `messages` with zero `application-logs.sqlite` sidecar) and can be switched to PostgreSQL anytime from the Dashboard Infrastructure page (`DockerService` now checks for the local `al-hakim-postgres-pgcron:16` image before pulling). Earlier at `15:12Z` on 23 December 2026, `al-hakim_data` and `al-hakim_postgres-data` had been recreated fresh.
  - Backed up `al-hakim.sqlite`, `main.sqlite`, and `application-logs.sqlite` to `/app/data/backups/pre-pg-20261223/`.
  - Applied all **43** TypeORM migrations on `al-hakim-postgres`, copied existing SQLite rows with zero mismatches (`proxies: 1`, `proxy_operations: 1`, `sessions: 1`, `proxy_reconfiguration_jobs: 1`, `session_runtime_attempts: 1`, `messages: 41`, `lid_mappings: 13`), and ran the automatic startup backfill (**7,836** events, **83** checkpoints migrated; `/app/data/log-spool/hot` removed).
- **Verified live:**
  - `GET /api/health/ready` → `200`; `GET /api/sessions` → `200` (1); `GET /api/admin/proxies` → `200` (1).
  - `GET /api/infra/logs/status` → `200` (`archiveDestination: "database"`, `databaseType: "postgres"`, `retentionDays: 180`, `archiveLevel: "trace"`, `retentionMode: "pg_cron"`, `pgCronRegistered: true`, `pgCronSchedule: "0 0 1 */6 *"`, `diskRetentionHours: 24`, `retentionMonths: 6`, `available: true`).
  - `log_events`: **8,292** rows (`info: 6675`, `debug: 708`, `error: 653`, `trace: 131`, `warn: 125`), `log_ingestion_checkpoints`: **84**, `log_incident_scopes`: **17**, `log_incident_evidence`: **18**, `cron.job`: **`al_hakim_log_truncate_6m`** active.
  - `GET /api/infra/logs?range=24h&limit=3` → `200`, `GET /api/infra/logs/statistics?range=24h` → `200` (`counted: 8292`), `GET /api/infra/logs/incidents?limit=5` → `200`, `GET /api/infra/logs/archives` → `200`.
- **Tests & docs:**
  - `nest build` (production Docker image `openwa-al-hakim-api:latest` + `al-hakim-postgres-pgcron:16`) passed cleanly.
  - Passed: `log-db-storage.spec.ts`, `logging-v1-contract.spec.ts`, `logging-v2-contract.spec.ts`, `data-entities.spec.ts`, `export-tables.parity.spec.ts`, `docs-schema-accuracy.spec.ts`, `env-precedence.spec.ts`, `docker.service.spec.ts`.
  - Known pre-existing failures outside this change: `compose-parity.spec.ts` (`docker-compose.dev.yml` missing `PROXY_TEST_TIMEOUT_MS` and `PROXY_TEST_DESTINATIONS_ENABLED`); `migration-drift.spec.ts` (historical pinned drift on `sessions`, `agents`, `api_keys`, `agent_template_send_usage` — zero drift on any new `log_*` table).
  - Updated all logging docs under `backend/docs/logging/` (`01`–`09`), `backend/README-LOGGING-PHASE-4.md`, and restored exact `backend/docs/05-database-design.md` (29 `data` + 5 `main` tables matching TypeORM metadata).

**Release decision — hold production rollout.** The isolated rollback exercise passed on SQLite and PostgreSQL 18. Live certification and the production canary are outstanding. See the [release review and rollback procedure](backend/docs/proxy-system/release-checklist.md).

**Local proxy workflow.** A TCP connection confirmed in the past 24 hours enables capacity deployment and offline assignment to an ownerless session that has never started. The existing tunnel timeout on port 3128 qualifies while fresh. Use Deploy, then Assign / reassign. Saving the binding does not start the session. Live operations still require verified engine support and runtime acceptance.

## Chat loading and navigation on 23 December

- Deployed API and dashboard changes for chat-list protocol timeouts and navigation during history fetches. The direct session `test` resumed with its original profile and reached Ready. A stale profile lease from the removed container was archived after verifying the owner had exited. Automatic recovery of orphaned leases remains outside this change.
- All 169 chats returned in 121, 28 and 29 ms through the local API. A sample room returned eight history messages in 123 ms. The focused backend test and 63 frontend tests passed. See [chat loading](backend/docs/engine/chat-loading.md) for scope and verification.

## Direct session connected after phone scan on 23 December

- The new session `ssssss` accepted the phone scan. A local HTML cache write under the read-only API root interrupted the transition from identity loaded to message listeners attached.
- Native selection and native retries now explicitly disable HTML caching in both client constructors. Remote pins are unchanged. Rebuilt only the local API and started the failed session with its saved profile. No second scan was required.
- **Verified Ready** through the session API, the `event_bridge_ready` and `ready` events, and the connected, synchronized WhatsApp page with its message callback installed. No live message or proxy test was performed.
- Four version-selection tests and 31 QR, reconciliation and timeout tests passed. The broader adapter suite has the same 91 failing cases before and after this change. See [post-scan recovery](backend/docs/engine/qr-pairing.md#post-scan-recovery-on-a-read-only-api).

## Saved-profile QR recovery on 23 December

- Reproduced the direct-session timeout. Brave displayed a pairing canvas while whatsapp-web.js waited for an unavailable socket module. Earlier DNS failures were separate.
- Deployed the rendered QR fallback to the local API. The existing direct session reached `qr_ready` and served a PNG in about six seconds. The profile was preserved. All 31 targeted tests passed.
- This earlier check ended before a phone scan. The later direct-session result is recorded above. See [QR pairing and browser login](backend/docs/engine/qr-pairing.md) for the workflow, evidence, troubleshooting and rollback.

## Earlier QR pairing and assigned session deletion checks on 23 December

- Two earlier direct sessions reached CONNECTED with an identity while WhatsApp still reported hasSynced=false. The server then reloaded the page at 90 seconds. Removed that automatic post-link reload. While waiting for sync, OpenWA now checks for a missed sync event every ten seconds and can replay it once when WhatsApp confirms sync and identity. The separate recovery for a confirmed missing event bridge is unchanged. The server still requires real readiness before reporting Ready.
- The latest direct session hit HTTP 504 before QR generation. The ignored local .env now sets WWEBJS_AUTH_TIMEOUT_MS=90000 for browser login. WWEBJS_WEB_VERSION=off keeps native version selection. The proxy test timeout remains 50 seconds.
- QR polling now follows the selected session's state. Late responses cannot reopen a closed modal or overwrite a more recent socket update. Failed starts display an error instead of opening an empty QR spinner. Unscanned WhatsApp codes can still rotate.
- Delete now accepts an idle proxy-assigned session that has never started and has no runtime history or unfinished work. It reserves the session during credential cleanup and releases capacity with row removal. The proxy and operation history survive. Live and previously started managed sessions still require verified retirement.
- Passed 42 targeted backend tests (nine worker-death cases excluded), 34 frontend tests and TypeScript. The production image generated a QR in about five seconds with a disposable profile. A disposable SQLite deletion through SessionEngineControls verified session removal and capacity release. No user session was started or deleted. Actual phone pairing and message readiness remain unverified.

## Direct WhatsApp Web startup on 22 December

- The 23:46 local failure on the direct session occurred after Brave launched. The automatically selected build 2.3000.1060303758-alpha reported unresolved JavaScript dependencies in a disposable browser and still failed the login wait at 90 seconds. The proxy connection timeout is independent.
- Set WWEBJS_WEB_VERSION=off in the ignored local .env to use native WhatsApp Web selection. This keeps the browser engine enabled. In auto mode, a direct session waiting for login on a remote build can now retry once with native selection, within the existing initialization deadline and only after the first browser is cleaned up. Explicit version pins stay in force. A final login wait timeout now maps to HTTP 504.
- Disposable OpenWA adapter tests produced a QR in 12.3 seconds with native selection and 42.2 seconds with automatic fallback. No QR was scanned. The failed user session and its profile were left intact. Retry Start on the direct session to pair the account. The managed proxy route remains a separate issue.

- Local API deployed with native selection. Readiness and the Sessions page returned HTTP 200. All 17 focused tests passed. The wider adapter and session suites have the same 98 failing test names before and after the change.

## Proxy dashboard update

- **HTTP(S) `CONNECT` hostname fix, 23 December 2026.** Reproduced a separate `TUNNEL_REFUSED` failure on `45.38.107.97:6014`: `CONNECT web.whatsapp.com:443 HTTP/1.1` returned `HTTP/1.0 200 OK\r\n\r\n` in 288 ms (with or without `curl`'s extra headers), whereas the probe's IP-literal `CONNECT 102.132.97.54:443 HTTP/1.1` hung 19,334 ms and reset with `ECONNRESET` (mapped to `TUNNEL_REFUSED` with no logged reason). Runtime clients (Baileys `HttpsProxyAgent` / Undici `ProxyAgent`, Chromium `--proxy-server`) send hostnames, so this failure was specific to `proxy-probe.transport.ts`. Updated HTTP(S) `CONNECT` to send `url.hostname:443` while keeping pre-flight proxy/destination DNS validation, proxy-hop TCP pinning (`proxyIps[0]`), TLS SNI/certificate verification against `url.hostname`, SOCKS4/SOCKS5 IP literals, and credential non-downgrade intact. Also preserved a bounded, sanitized internal failure `reason` (e.g. `ECONNRESET`, `EOF`, `HTTP_502`, `INVALID_REPLY`) logged by `ProxyTestService` using sanitizer-allowlisted metadata (`proxyScheme`, `port`, `phase`, `host`, `code`, `reason`, `latencyMs`) without credentials/headers/bodies and stripped before caching or returning the HTTP response. Verified in `openwa-trial:local`: `src/modules/proxy` passed **192/192 tests in 14 suites**, `tsc -p tsconfig.build.json` passed, and `scripts/proxy-protocol-smoke.cjs` passed all 7 protocol combinations. Release gates (`ProxyFeatureGate`, startup env validation, missing signed v3 evidence, WebRTC `-Ice`, Point 1 reconnect/recovery) remain intentionally unchanged.

- **Unverified local override (`PROXY_ALLOW_UNVERIFIED_LOCAL`), 23 December 2026.** After rebuilding with the 32 KiB destination header limit, `45.38.107.97:6014` passed both `google.com` (`HTTP 301 · 544 ms`) and `web.whatsapp.com` (`HTTP 200 · 742 ms`), while the exit-IP check still hit `19418 ms` because `.env` still pointed at `https://api.ipify.org`, and starting session `4107c91e-0330-409d-93d1-5917721842bd` returned `503 PROXY_RUNTIME_EVIDENCE_REQUIRED` because `PROXY_TRIAL_SESSION_ID` was pinned to `98917dd8-4669-43bd-a260-3e92387fd3ef`. Added explicit opt-in `PROXY_ALLOW_UNVERIFIED_LOCAL` (default `false`; requires `PROXY_REGISTRY_ENABLED`, `PROXY_OFFLINE_ASSIGNMENT_ENABLED`, and `PROXY_RUNTIME_ATTEMPTS_ENABLED`, and is rejected with `NODE_URL` or `BROWSER_PACKAGE_CLUSTER_MODE=true`) wired through `env-precedence.ts`, `env.validation.ts`, `docker-compose.yml`, `docker-compose.dev.yml`, `backend/.env.example`, and local `.env` (also switched local `PROXY_TEST_EGRESS_URL` to `https://checkip.amazonaws.com`). Supports both `chromium-direct` (Brave/Chromium) and `baileys` while keeping hard-unsupported runtimes/protocols rejected (`managed-cdp`, authenticated SOCKS on Chromium, and newly enforced `socks4` on Baileys), `DELETING`/capacity/deletion-fence/pending-job guards intact, and `engineEligibility` honestly `'unknown'`. Updated `Proxies.tsx`, `types/proxy.ts`, and all 13 locales (`proxies.unverifiedLocalHint`) so untested proxies can deploy/assign and stopped/created/disconnected/failed non-legacy sessions are selectable when the flag is active. Production rollout gates remain unchanged.

- **Follow-up after rebuilding `al-hakim-api`, 23 December 2026.** Retesting `45.38.107.97:6014` confirmed hostname `CONNECT` fixed `google.com` (`HTTP 301 · 475 ms`) and moved `web.whatsapp.com` past `CONNECT` and TLS (`599 ms`). The two remaining failures were distinct: (1) `web.whatsapp.com` returned ~9,083 bytes of response headers on `HEAD /` without a `User-Agent`, triggering `HPE_HEADER_OVERFLOW` (reported as `code=EGRESS`) under the 8,192-byte limit — raised `maxHeaderSize` for `HEAD` destination probes to 32,768 bytes (keeping `CONNECT` and exit-IP probes at 8,192 bytes) and preserved sanitized HTTP/socket error `reason` codes in `requestThroughProxy()` (`HPE_HEADER_OVERFLOW`, `HTTP_<code>`, `INVALID_ENCODING`, `BODY_TOO_LARGE`, `INVALID_IP`, `ABORTED`). (2) `45.38.107.97:6014` itself drops `CONNECT` to `api.ipify.org` (19,339 ms `ECONNRESET` / `EOF`), `api4.ipify.org` (19,333 ms), `ifconfig.me` (19,334 ms), `icanhazip.com` (79 ms), and times out on `api.ip.sb`, whereas `https://checkip.amazonaws.com` returned `HTTP 200` with `45.38.107.97\n` in 759 ms. Switching `PROXY_TEST_EGRESS_URL=https://checkip.amazonaws.com` in the local `.env` and recreating `al-hakim-api` is needed for this proxy's exit-IP check to pass.

- Standalone checks of 74.82.50.155 on port 3128 using the previous pinned HTTPS destinations timed out at CONNECT for google.com (50,045 ms) and web.whatsapp.com (50,040 ms). These checks ran outside the registry and did not modify the saved test or session. Earlier hostname-based Google curl results are separate observations.

- **Port 3128 comparison, 22 December 2026.** TCP connected. From the API container, curl and a reproduction of OpenWA's CONNECT headers each timed out after 50 seconds with both api.ipify.org and its resolved IPv4 address. Windows curl also timed out to api.ipify.org. Both environments received CONNECT 200 for google.com in about 11 seconds. Container curl then failed certificate validation with a self-signed certificate in the chain. The earlier Windows trace with verification disabled showed Squid 403 ERR_ACCESS_DENIED. The observed difference followed the destination. Keep IP pinning, TLS validation and the 50-second deadline unchanged. These standalone tests left registry and session data unchanged.
- The proxy table now shows Working, Restricted, HTTP only, Authentication required, Certificate error, Tunnel timeout, Connection timeout, Offline, Invalid configuration, Testing and Not tested. It also distinguishes DNS, other TLS failures, tunnel refusal, exit IP failures, phase-specific timeouts and expired tests. Expand Test details for TCP, proxy TLS where applicable, authentication, tunneling, destination TLS and exit IP verification. The UI reconstructs these stages from the saved result and leaves unknown stages unverified.
- The API distinguishes a CONNECT denial, a SOCKS5 policy denial and an HTTP 403 from the exit IP check. All three display Restricted. A tunnel timeout proves TCP reachability only. Connection timeouts, refused ports, configuration failures and unknown outcomes remain ineligible.
- With PROXY_TEST_DESTINATIONS_ENABLED=true, each Test also attempts HTTPS HEAD requests to google.com and web.whatsapp.com via the proxy in parallel. Expand Test details to inspect HTTP status codes, failures and timings. The main exit IP result persists in the database. Supplemental observations are held in the API process for up to 512 proxy records, keyed by ID and test time. Retest after an API restart to restore these details. These probes cannot verify WhatsApp sign-in or message delivery.
- The server allows a new test of the same proxy three seconds after the previous start, subject to concurrency limits and five tests per admin per minute. The dashboard uses the retry interval returned with HTTP 429.
- The proxy on port 3128 previously failed TLS when configured as HTTPS. Its latest saved HTTP test reached TCP but timed out during CONNECT. A standalone test from the API container using the new 30-second deadline also returned `TUNNEL_TIMEOUT` after 34,024 ms including the optional HTTP diagnostic. This test left dashboard history unchanged. Confirm CONNECT to port 443 and any provider access restrictions before relying on the endpoint.
- The local API uses PROXY_TEST_TIMEOUT_MS=50000 for HTTP, HTTPS, SOCKS4 and SOCKS5. Verified 50 seconds after restart and HTTP 200 for readiness. The anonymous HTTP diagnostic can add up to four seconds. Deployments without an override default to 30 seconds.
- Rebuilt and started the local API and dashboard. Verified HTTP 200 for readiness and the page, the served JavaScript, and the offline capability in the running API. Passed 33 frontend tests, TypeScript and 213 backend tests. Nine worker-death tests were excluded. Live WhatsApp traffic remains unverified.

Workspace: `D:\SPgroup\Technical\Current\OpenWA` · Git HEAD: `8cc9dc94`. Changes are **uncommitted**. Open this same workspace or transfer the working tree including untracked files. A fresh checkout of HEAD will omit the work. Do not reset unrelated ZIP changes or the pre-existing deletions under `implemtaion plan/`. Never share the local .env or keys.

## Deployment snapshot

- Dashboard: [Infrastructure](http://127.0.0.1:2886/infrastructure) and [Proxies](http://127.0.0.1:2886/admin/proxies). The API, dashboard and Nginx were healthy at the latest check. The Docker socket proxy was running. The local API and dashboard were rebuilt with the existing volume. Both API readiness and the Proxies page returned HTTP 200 through Nginx.
- Local API flags include `PROXY_REGISTRY_ENABLED=true` and `PROXY_OFFLINE_ASSIGNMENT_ENABLED=true`. The latter defaults to false elsewhere. `PROXY_RUNTIME_ATTEMPTS_ENABLED`, `PROXY_NETWORK_EVIDENCE_ENABLED`, `PROXY_ALLOCATION_ENABLED` and `PROXY_MUTATIONS_ENABLED` are all false.
- Local .env enables the registry using the existing credential key, https://api.ipify.org for the exit IP probe and `PROXY_TEST_ALLOWED_PORTS=public` for any valid port on public proxy addresses. This option excludes internal IP exceptions. Compose defaults can differ. Preserve the existing keyring.
- **Port 8081 diagnostic** — the saved HTTP proxy originally returned CONFIG at 0 ms because the port was absent from the deployment allowlist. Added only 8081 in the ignored local .env and confirmed the running API allows it. Two standalone OpenWA probes returned TIMEOUT at 10 seconds. One TCP connection completed in 305 ms but no proxy CONNECT response arrived. A separate curl test also timed out at 15 seconds. Standalone probes do not update dashboard history. Retest in the dashboard after confirming HTTPS CONNECT support and access from the API host.
- The remote proxy check was a reachability diagnostic only. No real WhatsApp account was used for routing tests. No live session was reassigned. No production networking evidence was issued.

## Public proxy testing · 22 December 2026

- The [protocol checks](backend/docs/proxy-system/README.md#proxy-protocol-test) cover HTTP, HTTPS, SOCKS4 and SOCKS5. The isolated smoke test passed all seven supported anonymous and authenticated combinations. The focused run passed 106 backend tests and 29 frontend tests.
- Anonymous HTTP(S) proxies that fail CONNECT receive a separate HTTP forwarding diagnostic. HTTP_ONLY proves TCP reachability for deployment and offline assignment. It cannot verify HTTPS traffic. Private addresses stay blocked in public mode. To restore a restricted port list, set PROXY_TEST_ALLOWED_PORTS to the approved comma-separated ports and recreate the API.
- After deployment, the saved port 8081 endpoint returned TUNNEL_TIMEOUT in 12.6 seconds. The HTTP diagnostic also failed to establish a valid response. The standalone test left the saved dashboard history unchanged.

## Completed

| Area | Delivered | Limit |
|---|---|---|
| Infrastructure | Deployed layout has Database left, Storage over Redis right, Engine beside Browsers, full-width logs and Save bottom left. Desktop and mobile checked in Edge | Admin browser checks used fixture data |
| Iframe | Deployed Nginx frame policy allows self and the requested parent http://localhost:3000. Local iframe rendering verified | Other origins require an explicit policy change. Real parent login continuity remains unverified |
| Proxy registry | Enabled Add Proxy by correcting the disabled server setting. Existing code supports save, edit, probe, empty deployment and capacity management | The dialog was verified with fixtures. Real credential creation and an external probe still need an authorized test environment |
| Restart queue | Disabled tracking no longer spends restart retries. STOP work remains eligible. Job-ID pagination advances beyond a stuck first batch of 25. Added busy, ownership, claim and recovery counters | Cursor resets on process restart. No cross-node takeover |
| Launch safety | Resolver rechecks direct, legacy and managed configuration inside launch admission. Stale route changes reject before marking the attempt started | No support for silently falling back to direct traffic |
| Lost completion | A fresh worker lease can finish an already active replacement in the same process after validating the original route, exact engine, job, owner claim, incarnation, versions and evidence | Process death, an absent handle, ambiguous history or stale evidence still block completion |
| Transport checks | Added a repeatable loopback observer for the Baileys agent and Fetch dispatcher plus native Brave and Chromium launch plans. Covers WebSocket reconnect, WSS, HTTPS upload, browser upload/download, bad Node credentials and proxy outage | This exercises transport components. It does not prove end-to-end WhatsApp routing |

## Point 1 progress · 22 December 2026

**In progress.** STOP recovery and restart admission now apply the same retirement checks as crash recovery. A matching job and ledger reference could previously identify the wrong Baileys attempt. A retirement date could also precede reservation. Both cases now block the operation. Unknown or incomplete history stays quarantined.

The [integration suite](backend/src/modules/proxy/session-runtime-attempt.integration.spec.ts) kills a [separate Node worker](backend/scripts/proxy-restart-worker.cjs) with SIGKILL on Linux. It runs the real job store, resolver, ownership and ledger against disposable databases with simulated adapter closure and routing evidence. It checks ownership before expiry, moves the lease timestamps past expiry, retries claim three times and checks attempt counts, session name, phone and RUN intent.

| Worker death checkpoint | Verified result on SQLite and PostgreSQL 18 |
|---|---|
| Predecessor bound, retiring, retired, or restart prepared | The incomplete job blocks takeover even when the predecessor has closed |
| Replacement reserved, active, or inside final commit before COMMIT | One replacement record remains. The job stays RUNNING and the operation stays PROCESSING. No second claim succeeds |
| Immediately after commit | The job stays SUCCEEDED. The active attempt blocks takeover without closure evidence |
| After verified replacement closure | Recovery clears the expired owner and a fresh process can claim the session |

- Concurrent explicit STOP during preparation is rejected while the restart is pinned. No STOP is queued. A two-session operation retains the first success and reports FAILED when the second session exhausts its retry budget with invalid history.
- A separate one-off PostgreSQL 18 exercise killed the worker before commit, waited for the standby to replay a later marker, stopped the primary immediately, promoted the standby and reconnected the test client. The incomplete job still blocked takeover. This used a temporary test harness. It does not cover replica lag, lost acknowledged writes or automatic application reconnection.
- **Still open** — prove repeated engine reconnects and preservation of actual authentication and profile files with an isolated test session. Observe live runtime counts independently. Define safe recovery for pinned jobs after process loss. Never infer closure from an expired lease or clear an unresolved attempt manually.

## Point 2 progress · 22 December 2026

**Isolated transport checks passed. Real WhatsApp routing remains unverified.** No authorized staging account, controlled external proxy or independent external observer was identified. No live session, key, feature flag or deployment was changed.

- Added a [Docker test runner](backend/scripts/proxy-observed-smoke.ps1) and [independent packet counter](backend/scripts/proxy-loopback-observer.py). Only loopback is present. The observer checks the direct control and both proxy source addresses, records aggregate counters and rejects unexpected traffic or dropped packets. An injected DNS/UDP and IPv6 negative control failed as expected.
- Extended the [transport fixture](backend/scripts/proxy-transport-smoke.cjs) with a 503 followed by a successful manual retry, an auxiliary fetch, a second proxy and a fresh browser process using the same temporary profile. Both Brave and Chromium retained a localStorage marker. This does not establish WhatsApp authentication continuity or test the session assignment API.
- **WebRTC remains unverified.** With the separate `-Ice` check, host-only ICE gathering did not finish within eight seconds on either browser. An equal-duration idle run reproduced the extra TCP and IPv6 packets. Disabling the image's localhost API health check in the disposable runner removed those packets in both ICE runs. Neither ICE run passed. Repeat with a controlled staging network and peer before granting eligibility.
- **Next** — obtain an isolated authorized account, controlled remote proxies and an external observer with direct egress denied. Verify one stopped session stays stopped on assignment, start explicitly, then correlate the job, attempt and traffic across real WebSocket, media retry, auxiliary requests, outage, disconnect, restart and reassignment. Do not issue routing evidence from these fixtures.

## Point 3 · Engine eligibility implementation complete

- Added an [offline evidence producer](backend/scripts/proxy-evidence-producer.cjs), a [signed report contract test](backend/scripts/proxy-evidence-producer.test.cjs) and [setup instructions](backend/docs/proxy-system/eligibility-and-workflow.md). The signer consumes trusted observer reports outside the API. It cannot independently confirm the truth of supplied measurements.
- Version 3 rejects old reports, missing checks, expired observations, packet drops, unexpected egress and mismatched pins. File withdrawal invalidates subsequent checks. Existing connections are not automatically terminated.
- Linux Baileys and separate built-in Brave and Chromium identities bind to a deployment digest. Browser evidence requires a strict native executable path and binds its content digest, provider, platform and launch settings. Managed CDP and distributed operation remain excluded.
- **Certification is pending point 2.** Only ephemeral test keys and synthetic reports were used. No real evidence was issued.

## Point 4 · API and dashboard implementation complete

- A new capacity deployment or offline binding requires proof of TCP connectivity on the current configuration less than 24 hours old. A successful exit IP test remains mandatory for live assignment and automatic allocation. Route edits invalidate the saved result.
- Inventory reports test freshness, engine eligibility and a safe deferral code. The Sessions admin link preselects a session in Proxies. The picker distinguishes desired assignment and a matching active runtime with a valid lease. Actual egress requires independent observation.
- Retry uses a separate server capability for existing work. Unused deletion checks bindings and related outstanding jobs in the same transaction. Bound deletion and new assignment remain behind the release gate.
- The dashboard Add → Test → Deploy → Assign → Track flow passed with simulated HTTP responses. The backend workflow passed against SQLite with a simulated probe and engine support. These are separate integration tests. Live deployment and real account acceptance remain in points 2 and 5.

## Point 5 · Release review and rollback rehearsal

- Reviewed the startup validator, server gate, unscoped admin permissions, existing-job Retry and dashboard capabilities. Live assignment, automatic allocation and evidence enablement remain closed. Startup also retains the Baileys-only staging restriction. Browser identity support alone does not authorize browser traffic.
- Added a [one-session rollback test](backend/src/modules/proxy/session-runtime-attempt.integration.spec.ts) with temporary signed evidence. Withdrawing the evidence file just before commit preserved the prior binding, job count, operation count and candidate deployment state. A separate successful switch and return restored the original capacity counts. The session stayed stopped throughout with no runtime attempt. Subsequent assignment of the revoked candidate was denied.
- **Still required for release** — an authorized disposable WhatsApp session, controlled external proxies, independent external traffic observation, proven authentication continuity and a reviewed canary build. The rehearsal used a simulated engine descriptor and synthetic measurements. No live account was started, no deployment was performed and no production evidence was issued.
- [Release checklist](backend/docs/proxy-system/release-checklist.md) documents stop conditions and recovery when a previous route or attempt cannot be verified. Keep affected sessions stopped in that case.

## Verification record

- Nest backend build passed. The final focused backend run passed **676 of 676 tests in 24 suites** including startup, feature flags, HTTP permissions, process-death tests and the stopped-session rollback. The Compose checks require both repository YAML files mounted read-only in the test container. PostgreSQL 18 passed the earlier 22 tests and the new rollback case in a targeted run. Results overlap. The separate standby promotion exercise passed once.
- **Seven existing webhook tests fail** in `backend/src/modules/session/session.service.spec.ts` under engine message-event webhook dispatch. The same seven failed in the original test image (335 passed, 7 failed). Keep this separate from the proxy regression results.
- Frontend passed 40 Infrastructure tests and TypeScript checks. The latest Proxies, Sessions, policy and locale run passed **28 tests**. The frontend production build including the TypeScript check passed in a temporary output directory.
- Observed Linux transport tests without ICE passed for Brave and Chromium. Each initially recorded 18 proxied requests, one direct control and zero unexpected direct requests. Browser background requests can vary. Both blocked the tested requests during proxy outage. Windows Chromium previously passed a separate HTTP check using launch flags.
- The latest isolated backend image is `openwa-eligibility:local`. Mount the current integration spec as shown below to include the rollback test and updated worker timeout. The Nest build and **two offline signer tests** passed. Test images are local snapshots. `openwa-recovery:local` was built from `openwa-reconcile:local` with the updated backend source and crash worker. The latest integration spec was mounted read-only for the final runs. `openwa-al-hakim-api` and `openwa-chromium-check:local` supplied compiled transports for the smoke tests.

## Five-point checklist

1. **Finish restart recovery.** The database and worker checks above passed. Next verify repeated reconnects, exact runtime count and authentication continuity at the engine level. Address unresolved jobs and failover limits before permitting takeover.
2. **Verify real traffic in isolated staging — in progress.** See point 2 above. Resolve the WebRTC findings and run the live staging matrix before claiming verified routing.
3. **Closed for implementation** · Engine eligibility and offline signing. Real evidence depends on point 2.
4. **Closed for implementation** · API and dashboard workflow. Live assignment awaits point 5.
5. **Release held.** Control review and stopped-session rollback passed. Live canary, authenticated rollback and rollout remain blocked by the outstanding checks in points 1 and 2. Keep automatic allocation disabled.

### Limits on live assignment

[ProxyFeatureGate](backend/src/modules/proxy/proxy-feature-gate.ts) returns `mutationsEnabled:false` and rejects live changes. Offline assignment requires the separate opt-in, preserve policy, eligible session history and no outstanding work. [Environment validation](backend/src/config/env.validation.ts) rejects enabling allocation, mutations or network evidence. [Runtime context](backend/src/modules/proxy/proxy-allocation-context.service.ts) separately requires verified support. Do not bypass these checks. The frontend follows the capabilities response.

## Files and reproduction

- [Audit overview](backend/docs/proxy-system/README.md) · [Button-to-API map](backend/docs/proxy-system/buttons-and-api.md) · [Classes and workflow](backend/docs/proxy-system/runtime.md) · [Backlog](backend/docs/proxy-system/development.md)
- [Restart and routing plan, test commands and acceptance criteria](backend/docs/proxy-system/restart-and-routing-plan.md) · [Metrics](backend/docs/proxy-operations-metrics.md) · [Transport test](backend/scripts/proxy-transport-smoke.cjs)
- [Worker](backend/src/modules/proxy/proxy-reconciler.service.ts) · [Job store](backend/src/modules/proxy/proxy-job-store.service.ts) · [Resolver](backend/src/modules/proxy/proxy-resolver.service.ts) · [Session lifecycle](backend/src/modules/session/session-engine-lifecycle.service.ts) · [Recovery integration tests](backend/src/modules/proxy/session-runtime-attempt.integration.spec.ts)

Run from the workspace root in PowerShell. These checks do not mount live session data.

```powershell
git status --short
docker run --rm --network none openwa-eligibility:local node --test scripts/proxy-evidence-producer.test.cjs
# Local Python image used for the independent observer. The runner also supports python:3.12-alpine.
& ./backend/scripts/proxy-observed-smoke.ps1 -ObserverImage spark:4.1.2-java21-python3
# Separate unresolved checks. Run each independently.
& ./backend/scripts/proxy-observed-smoke.ps1 -ObserverImage spark:4.1.2-java21-python3 -Browsers brave -Ice
& ./backend/scripts/proxy-observed-smoke.ps1 -ObserverImage spark:4.1.2-java21-python3 -Browsers chromium -Ice
$spec = (Resolve-Path backend/src/modules/proxy/session-runtime-attempt.integration.spec.ts).Path
docker run --rm --init --network none --mount "type=bind,source=$spec,target=/app/src/modules/proxy/session-runtime-attempt.integration.spec.ts,readonly" --mount "type=bind,source=$((Resolve-Path docker-compose.yml).Path),target=/docker-compose.yml,readonly" --mount "type=bind,source=$((Resolve-Path docker-compose.dev.yml).Path),target=/docker-compose.dev.yml,readonly" openwa-eligibility:local node_modules/.bin/jest --runInBand --silent src/config/env.validation.spec.ts src/config/feature-flags.spec.ts src/modules/proxy src/engine/network browser-completion-network browser-p5-runtime-coordinator browser-switch-network baileys.adapter.spec wwebjs-i5e-managed-lifecycle session-ownership.service.spec src/modules/metrics/metrics.service.spec.ts
$script = (Resolve-Path backend/scripts/proxy-transport-smoke.cjs).Path
docker run --rm --init --network none --user node -e HOME=/tmp --mount "type=bind,source=$script,target=/app/scripts/proxy-transport-smoke.cjs,readonly" --entrypoint node openwa-al-hakim-api scripts/proxy-transport-smoke.cjs
docker run --rm --init --network none --user node -e HOME=/tmp --mount "type=bind,source=$script,target=/app/scripts/proxy-transport-smoke.cjs,readonly" --entrypoint node openwa-chromium-check:local scripts/proxy-transport-smoke.cjs chromium
```

## Suggested prompt for the next chat

> Read STATUS.md, backend/docs/proxy-system/eligibility-and-workflow.md and backend/docs/proxy-system/restart-and-routing-plan.md. Preserve the uncommitted changes. Read backend/docs/proxy-system/release-checklist.md. Continue point 2 with authorized staging, controlled remote proxies and an independent observer. Verify WebRTC separately before any browser release. Point 1 still needs authentication continuity and safe handling of unresolved jobs. Keep unknown histories quarantined, live sessions untouched and production gates disabled.
