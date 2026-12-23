# Session restart and WhatsApp routing plan

[System audit](README.md) · [Runtime classes](runtime.md) · [Full development backlog](development.md)

## Implementation update · 20 December 2026

| Work | Verified scope | Remaining limit |
|---|---|---|
| A1 | Polls advance by job ID across batches of 25, then wrap. A 30-job SQLite test checks two pages. Worker tests cover a busy first page. [Counters](../proxy-operations-metrics.md) distinguish busy, ownership, claim and recovered-completion events | The cursor is process-local. After a process restart scanning starts again at the first ID |
| A2–A3 | SQLite and PostgreSQL 18 integration tests expire the worker lease after activation. Under a fresh lease the same process can finish the exact replacement with no second teardown or launch | No takeover of unknown history or foreign processes. Process-death and database-failover testing remain open |
| A4 | Local recovery rechecks the original route, job, owner claim timestamp, process incarnation, versions, live engine and active ledger entry. The terminal transaction independently checks evidence and provider identity | The integration fixture simulates the engine and evidence. Production WhatsApp READY and account continuity remain untested |
| B1–B3 | The loopback test below passed in an isolated Brave container. A separate Windows Chromium 160 check verified HTTP page load, upload, download and outage using the proxy switches | These checks do not authorize real traffic or generate signed evidence. They cannot establish DNS, IPv6, UDP, WebRTC or WhatsApp-specific routing |

**Recovery boundary.** A weak reference associates the existing local engine with its original restart route after activation. A subsequent claim can complete that same job only while the original engine and session claim are still valid. The worker never reuses the expired lease to launch a session. If the process is gone, the handle is missing, the original route changed or the evidence is stale, completion remains blocked. Review the outstanding operation before any manual recovery.

**Test record.** The focused backend run passed 614 tests across 22 suites including metrics. The PostgreSQL run passed 11 tests across the foundation and session runtime attempt suites. Nest compiled. A wider run found seven message-event webhook failures in SessionService. The same seven failures reproduced in the original test image. Track them separately from proxy acceptance.

To repeat PostgreSQL checks, use a disposable database with `DATABASE_TYPE=postgres` and set DATABASE_HOST, DATABASE_PORT, DATABASE_NAME, DATABASE_USERNAME and DATABASE_PASSWORD for that test instance. Each suite creates and drops a unique schema. From the backend directory run `npm.cmd test -- --runInBand --testPathIgnorePatterns=/node_modules/ --runTestsByPath src/database/migrations/__tests__/managed-proxy-foundation.pg.spec.ts src/modules/proxy/session-runtime-attempt.integration.spec.ts`.

### Reproduce the transport check

Run from the project root with a disposable local API image containing the compiled backend, browser and application dependencies. This command does not mount live data, connect an account or publish ports.

```powershell
$script = (Resolve-Path backend/scripts/proxy-transport-smoke.cjs).Path
docker run --rm --init --network none --user node -e HOME=/tmp --mount "type=bind,source=$script,target=/app/scripts/proxy-transport-smoke.cjs,readonly" --entrypoint node openwa-al-hakim-api scripts/proxy-transport-smoke.cjs
```

For a test image with the Linux Chromium driver executable installed, substitute that image and append `chromium`. The [test script](../../scripts/proxy-transport-smoke.cjs) refuses external network interfaces. It uses a fresh profile with sandboxing disabled inside the isolated test container only. The two local proxies forward exclusively to fixture origins. WSS and HTTPS Node clients trust an ephemeral certificate. The test exercises the Baileys agent, Fetch dispatcher and browser launch coordinator. It covers repeated WebSocket opens, a manual retry after HTTP 503, auxiliary traffic, rejected Node credentials, browser profile reuse on proxy change and outage.

### Independent loopback checks

Run [proxy-observed-smoke.ps1](../../scripts/proxy-observed-smoke.ps1) from the repository root with Docker and PowerShell. The client images need compiled OpenWA transports and the corresponding browser. Override `-BraveImage`, `-ChromiumImage` and `-ObserverImage` for local builds. The observer requires Linux and Python 3 with IPv6 loopback support.

```powershell
& ./backend/scripts/proxy-observed-smoke.ps1
& ./backend/scripts/proxy-observed-smoke.ps1 -Browsers brave -Ice
& ./backend/scripts/proxy-observed-smoke.ps1 -Browsers chromium -Ice
```

The [observer](../../scripts/proxy-loopback-observer.py) owns a network namespace with only loopback and uses NET_RAW for header counters. The unprivileged client shares that namespace. The observer calibrates with synthetic UDP, DNS and IPv6 packets before starting the client. Keep the origin ports 18080 and 18443, proxy ports 18101 and 18102, and source addresses 127.0.0.1 through 127.0.0.3 aligned between scripts. One direct TCP control and connections from both proxies are required. TCP connection counts can differ from HTTP request counts. Any unexpected connection, UDP, IPv6 or packet loss fails the run.

The default run skips WebRTC. The separate `-Ice` runs require host-only gathering to finish and all traffic checks to pass. Both browsers currently fail that check. The fixture cannot detect traffic attempted outside the namespace or demonstrate real WhatsApp routing, remote DNS handling, authentication continuity or successful application-level assignment. Never use these counters as production evidence.

## First fixes · 20 December 2026

- The job store now excludes restart work before applying the batch limit when the attempt ledger is unavailable. The worker checks again before claim. STOP_ONLY and KEEP_STOPPED still run. Disabled restart work stays outstanding and does not spend the retry budget.
- The resolver now rereads every route inside the launch transaction. If direct or legacy configuration changed between initial resolution and admission, it rejects the stale attempt before updating everStarted. Existing managed evidence checks remain in force.
- Fixed two test assumptions. Strict ownership must reject sessions with unknown history. A valid container hostname can include the PID's digits.
- Five new regression cases failed against the previous implementation and passed with the fixes. An additional migrated SQLite scenario executes deployment with selection, binding the previous attempt, retirement, reservation, activation, evidence withdrawal and completion after evidence returns. It calls internal services with simulated runtime support. It does not authorize a production route.

**Verification** — Nest build passed. The focused backend run passed 598 tests in 21 suites using an isolated Node 22 Docker environment with networking disabled. Reproduce with backend dependencies installed, from the backend directory.

```powershell
npm.cmd run build
npm.cmd test -- --runInBand src/modules/proxy src/engine/network browser-completion-network browser-p5-runtime-coordinator browser-switch-network baileys.adapter.spec wwebjs-i5e-managed-lifecycle session-ownership.service.spec
```

No live account, browser process, external proxy, production database or PostgreSQL failover was exercised. No live API deployment or release flag changes were made.

## Workstream A · restart and reconciliation

| Order | Implementation | Acceptance evidence |
|---|---|---|
| A1 | Add explicit deferred reasons and counts to job diagnostics. Track disabled ledger, missing owner, stale evidence, busy lifecycle and unverified retirement. Exercise more than 25 busy or deferred jobs in front of eligible work | Healthy STOP work progresses under load. Deferred work is visible and cannot burn retries. No endpoint or credential appears in diagnostics |
| A2 | Build a recovery matrix around ProxyJobStoreService, SessionRuntimeAttemptService, StrictSessionLease and SessionCrashRecovery. Inject failure after claim, predecessor shutdown, durable retirement, replacement reservation, activation and before final commit | Run SQLite and PostgreSQL. Exactly one open attempt per session. A stale owner cannot commit. Unknown history stays quarantined. Recovered completion requires exact job, generation, route version, owner, provider and active replacement |
| A3 | Define the procedure for an active replacement whose lease expired or evidence was lost. Revalidate the same live handle under ownership, or retire it with proof before an explicit new operation. Keep ordinary retry restricted to proven pre-admission work | No duplicate socket, no automatic direct fallback, no inferred success from a database status alone. Preserve session identity, authentication and profile |
| A4 | Test the actual SessionService and engine lifecycle with controlled adapters, including preserve, explicit start, unassign, delete, reconnect, concurrent stop and a change during launch | Each selected session has a terminal outcome or an actionable deferred reason. Verify STOP persists across reboot. Distinguish runtime activation from WhatsApp READY |

## Workstream B · verified WhatsApp routing

| Order | Implementation | Acceptance evidence |
|---|---|---|
| B1 | Build an isolated observer with an authorized test account, a controlled proxy and a network policy denying direct WhatsApp egress. Record only safe counters and runtime identity. Establish an isolated direct control separately | Observer distinguishes proxied requests from direct traffic, DNS and IPv6. Deliberately unavailable proxy, rejected credentials and expired evidence cannot yield a pass |
| B2 | Exercise built-in Baileys on single-node Linux with the current supported evidence format, public IPv4 and HTTP(S). Verify the WebSocket agent, upload agent and Fetch dispatcher independently | Test connection, reconnect, upload, download, retry and auxiliary traffic. Identify blocked media paths explicitly. Do not certify a path that was skipped or refused. Validate exact build, route, evidence signature and expiry |
| B3 | Add a separate evidence adapter for native WhatsApp Web.js. Run Brave and Chromium independently. Bind observations to the executable, provider, launch configuration, platform, protocol and authentication mode | Browser startup, authenticated traffic, media, reconnect and shutdown show the intended route. No unexpected direct, DNS, IPv6 or UDP egress. A browser update invalidates prior approval. Managed CDP remains excluded pending separate proof |
| B4 | Recheck evidence before assignment, launch and restart completion. Specify active-session behavior on revocation or expiry. Expose runtime eligibility independently of the generic Test result | An unsupported engine or expired observation blocks new work with a safe reason. Test success alone never changes eligibility. Verify a provider switch while work is pending |

## Release sequence

1. Complete A1–A4 and B1 in parallel development tracks. Use isolated fixtures until live testing has an authorized account, observer and controlled egress.
2. Admit only an engine that passes B2 or B3 and B4. Review the environment validator, mutation gate and capability response together. Keep unsupported paths and automatic allocation disabled.
3. Canary one stopped session with preserve. Start explicitly, verify observed traffic, reassign while running and repeat after a process restart. Require matching operation, ledger and observer evidence before expanding.
4. If direct egress, duplicate runtime, unresolved ownership or evidence drift occurs, suspend new assignments. Preserve operation records and audit data, isolate the affected runtime, verify retirement and recover under the last proven configuration. Deactivating a flag alone cannot reverse committed bindings.
