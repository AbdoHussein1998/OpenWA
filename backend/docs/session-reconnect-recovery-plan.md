# Solution B — Reliable session reconnect after deployment or process loss

**Planning document only · 27 December 2026**  
Scope is the permanent fix for stored sessions. No live repair, session start, credential change, application edit, database migration or deployment is authorized by this document. The incident-specific repair is Solution A. Phase completion belongs in `STATUS.md` when the work actually passes its gates.

## What the investigation establishes

| Evidence | Meaning |
| --- | --- |
| The pasted logs show `POST /api/sessions/:sessionId/start` returning HTTP 409 at 13:56:35 Cairo time in about 16 ms. The same request logged `session.command.start.failed` with `COMMAND_REJECTED`. | The click reached the API. The generic log does not identify the exact branch that rejected the command. |
| PostgreSQL showed `ready`, desired intent `RUN`, a previous owner with an expired lease, one `ACTIVE` direct Chromium attempt without retirement, and no proxy reconfiguration job. The replacement API container had no Chromium process at inspection. | The recorded state blocks safe ownership acquisition under strict tracking. This explains the symptoms. It does not establish how the previous process exited or whether it still exists elsewhere. |
| The runtime-attempt feature was enabled. `SessionCrashRecovery.recover()` requires verifiable retired history. `StrictSessionLease.claim()` refuses an outstanding claim and unsafe attempt history. | Recovery should report the reason and keep the session protected until verifiable evidence is available. Expiry alone never permits a second browser. |
| The Sessions page refreshes the list after a failed Start and suppresses its error when the stored status is ready. The card uses engineLoaded to choose actions but renders the stored status pill. | A user can see Ready, click Reconnect, get a rejection, and receive no explanation. Fix this independently of the recovery mechanism. |

## Release strategy

1. **Release A, phases 1–3.** Explain rejected starts and display trustworthy state, without granting any new authority to start a runtime. This is the first deployable milestone.
2. **Release B, phase 4.** Make planned shutdown verifiable. Ship after staging proves that a clean replacement reopens a paired session exactly once when auto-start is enabled.
3. **Release C, phases 5–6.** Add evidence-based crash reconciliation for supported deployments and an Admin review action. Start in observation mode. Enable mutation only after phase 7 rehearsals. A deployment without a trusted verifier still receives the first two releases.
4. **Phase 7** gates every applicable release. Do not combine a schema migration, a fleet replacement and first-time automatic recovery in one uncontrolled deployment.

### Invariants and defaults

- One session can have at most one open attempt. Preserve `UQ_runtime_attempt_open`, strict ownership, session scope, existing routing restrictions and all proxy retirement fences.
- A stored status, missing local process, absent registry entry, expired lease, empty job list, new container name, administrative confirmation or failed network probe cannot prove that another browser has stopped.
- Keep credentials and profile data intact. Never use logout, unlink, session deletion, profile deletion, a fabricated retirement reference or an unconditional SQL ownership reset as recovery.
- Keep intent separate from observed state. A deployment drain preserves RUN. A user STOP remains STOP. The existing explicit user-start transition remains the only way to override a deliberate stop. Recovery cannot override STOP, proxy routing or a deletion reservation.
- Resolve the affected session independently. A stuck session must not block other sessions or trigger a fleet-wide logout. No automatic retries against WhatsApp while ownership is uncertain.
- Initial crash-proof support is limited to direct Chromium in a verified, isolated container. Managed CDP and Baileys continue their existing normal retirement paths. Unknown providers and legacy attempts lacking trustworthy records remain blocked after unverified termination.
- Existing sessions, API status values and start endpoint remain compatible. New response fields are optional. Current role permissions for Start and Reconnect remain unchanged. Recovery execution requires a separate Admin-only capability.

### How to read the file lists

Paths are repository-relative. In the phase inventories, **S** means `backend/src/modules/session/`, **P** means `backend/src/modules/proxy/`, **B** means `backend/src/` and **F** means `frontend/src/`. Braced names expand to the individually listed files. Each phase separates existing files from proposed new files. Recheck the migration timestamp against the branch at implementation time.

## Phase 1 — Return and record the real cause of a rejected start

**Objective** Make the next incident diagnosable from one request ID while retaining the existing ownership protections.

**Dependencies** Capture current start responses and tests in an isolated environment. Reproduce the incident with a synthetic session, expired foreign owner, RUN intent, stored ready, no local engine and one active attempt.

**Implementation checklist**

- [ ] Introduce a typed result for a detailed claim attempt. Preserve the boolean claim API for existing callers. Carry forward the actual result of crash recovery instead of discarding it before the strict claim. Distinguish a live foreign owner, an expired unverified attempt, a pending job, lost local ownership, contention and an indeterminate failure. Never label every failure as another live node.
- [ ] Resolve the reason from the guarded read/claim operation. A later observation can enrich diagnostics but cannot retroactively authorize a start. Keep the existing not-found and tenant checks. Do not expose a reason about another tenant's session.
- [ ] Preserve existing specific error codes, especially SESSION_NAME_TEARDOWN_PENDING, LIFECYCLE_BUSY and PROXY_RETIREMENT_PENDING. Map known recovery results to stable HTTP responses using the table below. Use a safe generic message for unknown failures. Do not invent an exact retry time.
- [ ] Extend observeLifecycle to inspect both synchronous throws and rejected promises. Preserve the original exception, return value, promise identity and stack. Extract only allowlisted codes and status, with COMMAND_REJECTED as fallback. Include the existing request, operation, correlation and session identifiers. Never log arbitrary exception bodies, credentials, phone numbers, proxy URLs, browser arguments or raw provider traces.
- [ ] Record compact reason counts for periodic recovery scans, suppress repeated identical warnings and emit a transition event on successful recovery. Keep high-cardinality IDs out of metric labels.
- [ ] Document the HTTP error shape and verify the actual response after Nest exception handling and any owner forwarding.

| Condition | Proposed response | Dashboard action |
| --- | --- | --- |
| Another owner has a valid lease | 409 SESSION_OWNED_ELSEWHERE if normal routing cannot complete the request | Refresh or route to the owner. Do not offer takeover |
| Expired owner and unverified runtime | 409 RUNTIME_ATTEMPT_UNVERIFIED | Explain that recovery is required |
| Active proxy retirement or pinned job | 409 PROXY_RETIREMENT_PENDING | Show the outstanding operation, without launching a browser |
| Concurrent start/stop or teardown | 409 with the existing specific code | Show progress or a temporary conflict |
| Stale review data | 409 RECOVERY_STATE_CHANGED | Discard the review and reload |
| Shutdown in progress | 503 SESSION_DRAINING | Wait for the replacement API |
| Ownership store unavailable | 503 SESSION_OWNERSHIP_UNAVAILABLE | State unknown. Do not start |
| Already started or starting | Preserve existing status and add a machine-readable code | Refresh and verify actual state before displaying success |
| Unauthorized or out of scope | Existing guard response | Do not reveal session diagnostics |

Example response for the incident fixture:

```json
{
  "statusCode": 409,
  "code": "RUNTIME_ATTEMPT_UNVERIFIED",
  "message": "The previous browser has not been confirmed closed.",
  "recoveryRequired": true,
  "retryable": false
}
```

**Existing files to modify**

- `B/common/services/logging/log-lifecycle.ts` — safe rejection classification.
- `S/session-ownership.service.ts`, `S/strict-session-lease.ts`, `S/session-crash-recovery.ts` — typed decision path and scan outcomes.
- `S/session.service.ts`, `S/session-engine-controls.ts`, `S/session-proxy.interceptor.ts`, `S/session.controller.ts` — consistent start errors and OpenAPI examples.
- `S/session-ownership.service.spec.ts`, `S/session.service.spec.ts`, `S/session.controller.spec.ts`, `S/session-proxy.interceptor.spec.ts` — compatibility and forwarding assertions.

**New files**

- `S/session-start-decision.ts` — typed reasons and mapping to safe public errors.
- `B/common/services/logging/log-lifecycle.spec.ts` — promise behavior, fallback and redaction.
- `S/session-crash-recovery.spec.ts` — synthetic failure matrix, including the incident.

**Validation and exit criteria**

- [ ] Reproduce the incident on SQLite and PostgreSQL. Require one 409 with a matching structured reason and correlation ID, zero engine creations, zero credential writes and no unauthorized session changes.
- [ ] Verify a valid active owner, expired owner with complete proof, concurrent request and missing or scoped-out session all produce distinct correct behavior. Simulate an exception containing a secret and confirm logs and responses exclude it.
- [ ] Record test results and exceptions in STATUS.md.

**Deliverable** A reliable diagnostic contract that can ship independently of the recovery implementation.

## Phase 2 — Make Reconnect visibly succeed, wait or fail

**Objective** Eliminate silent clicks immediately, including when an older API only supplies a generic 409.

**Dependencies** Phase 1 defines the preferred errors. Client fallback can be developed against fixtures in parallel with backend testing.

**Implementation checklist**

- [ ] Track pending actions by session ID and disable duplicate clicks for that session. Release the busy state in a finally block. Leave other sessions usable.
- [ ] In handleStart, display a rejected command even when refreshed status is ready. Remove the condition that suppresses the failure. Do not wait for a potentially failed list reload before displaying the error. Treat explicit recovery and permission errors as authoritative.
- [ ] For a genuine duplicate-start race, report “Already connected” only after fresh, positive evidence of a ready engine. For older APIs with ambiguous data show the original safe error. Never infer success from a stored ready value.
- [ ] Show QR only when a fresh active connection reports the appropriate pairing stage and the role can pair. Avoid opening QR on every successful start or stale initializing record. Close stale QR state for this session without disturbing another.
- [ ] Display a persistent inline explanation on the affected card, a short toast on the click, and an accessible live region. Keep recovery-required text until an authoritative refresh changes the condition. Provide a status refresh action that reads state and never sends a second start.
- [ ] Apply the shared error classifier to the assigned-session Agent view without expanding Agent permissions. Preserve the existing teardown-specific guidance. Add translated text for all shipped locales, including Arabic RTL.

**Existing files to modify**

- `F/pages/Sessions.tsx`, `F/pages/Agent.tsx` — start handlers, pending state, QR rules and scoped refresh.
- `F/components/SessionCard.tsx`, `F/components/SessionCard.css`, `F/pages/Sessions.css` — action progress, persistent feedback and responsive layout.
- `F/services/api.ts`, `F/utils/sessionActions.ts` — typed error mapping and compatibility fallback.
- `F/i18n/locales/{ar,de,en,es,fr,he,it,ko,pt-BR,te,tr,zh-CN,zh-HK}.json` — all localized reasons and actions. Reuse this same set in phases 3 and 6.
- `F/utils/sessionActions.test.ts`, `F/pages/Sessions.test.ts` — unit and interaction tests.

**New files**

- `F/pages/AgentSessionStart.test.ts` — assigned-session denial, duplicate start and QR behavior.

**Validation and exit criteria**

- [ ] Simulate 409 followed by a list that still reports ready and engineLoaded false. Verify visible failure, no QR and one POST. Repeat with the list refresh offline, an unstructured 409 and network failure.
- [ ] Double-click and switch sessions while the request is pending. Verify one request, no cross-card state leak and no persistent spinner. Verify keyboard and screen-reader behavior.
- [ ] Record frontend tests, typecheck and translation parity in STATUS.md.

**Deliverable** Every action produces an immediate and understandable result, even before crash recovery exists.

## Phase 3 — Separate stored status from observed connection state

**Objective** Prevent false Ready indicators without writing to the database on reads or treating absence on this node as proof of failure.

**Dependencies** Phases 1–2. Confirm which deployments route session requests to other nodes. Preserve the current status enum and engineLoaded semantics for existing clients.

**Implementation checklist**

- [ ] Add an optional read-only runtime summary to list and detail responses. Include a state, safe reason code, observedAt and whether Start is currently appropriate. Use the scoped session set first, batch open attempts and unresolved jobs, and consult the existing engine registry and ownership service. Avoid per-row engine probes, profile access, network calls and N+1 queries.
- [ ] Apply the decision table below. Read the current engine status for local engines. A quarantined or replaced handle cannot justify Ready. Track known local reconnect backoff and initialization separately. Never let a stale snapshot authorize a mutation.
- [ ] Use one shared presentation helper for card badges, summary counts, filters, pairing and action eligibility. Preserve the persisted status for diagnosis. A local engine absence with a valid remote owner is a remote state, not a failed session.
- [ ] Reconcile status events with fresh snapshots on WebSocket reconnect, visibility return and action completion. Prevent a delayed list result from overwriting a newer event. Poll only while the page is visible and a transition is unresolved, using the existing refresh cadence and deduplication.
- [ ] Keep status inspection side-effect free. Do not call claim, recover or start during GET. Do not leak node URLs, process identifiers or retirement references to ordinary users.

| Observed condition | Display | Start behavior |
| --- | --- | --- |
| Local authorized engine reports ready | Connected | No duplicate Start |
| Current engine initializing, pairing or reconnecting | Matching progress | Existing stage-specific action |
| Valid remote owner | Managed on another node | Use existing routing, never take over |
| Expired or absent owner with an open unverified attempt | Recovery required | No automatic launch. Show Admin review when available |
| Unresolved retirement or lifecycle transition | Waiting for operation | Refresh status |
| No runtime, no unresolved work and verified safe history | Disconnected or Created | Normal Start subject to permission and server checks |
| Missing or conflicting evidence | State unavailable | Refresh or escalate. No guessed readiness |

**Existing files to modify**

- `S/dto/session-response.dto.ts`, `S/session.controller.ts`, `S/session.service.ts`, `S/session.module.ts` — response projection and dependency registration.
- `F/services/api.ts`, `F/utils/sessionActions.ts`, `F/utils/sessionForm.ts`, `F/pages/Sessions.tsx`, `F/pages/Agent.tsx`, `F/components/SessionCard.tsx` — display, filtering and role-aware actions.
- Phase 2 locale set, `F/utils/sessionForm.test.ts`, `F/utils/sessionActions.test.ts`, `F/pages/Sessions.test.ts`, `S/session.controller.spec.ts` — translated state names and regressions.

**New files**

- `S/session-runtime-summary.service.ts`, `S/session-runtime-summary.service.spec.ts` — read-only projection and query-budget tests.

**Validation and exit criteria**

- [ ] Cover every decision-table row, old API payloads, stale WebSocket delivery and a healthy remote owner. Verify GETs trigger no writes or engine launches. Compare query counts for 1 and 100 sessions.
- [ ] Reproduce the exact incident on the dashboard. The card must show Recovery required, the count of connected sessions must exclude it and no unauthorized control should appear.
- [ ] Record Release A evidence in STATUS.md. This release improves truthfulness and diagnosis only.

**Deliverable** A consistent dashboard that distinguishes stored credentials, ownership and live connection status.

## Phase 4 — Make clean deployments retire the runtime before releasing ownership

**Objective** Prevent routine container replacement from leaving an unverified open attempt. This addresses a credible failure mode. The incident logs do not establish whether the previous shutdown was forced, timed out, or failed at a particular step.

**Dependencies** Release A. Inventory the actual orchestration stop deadline, effective heartbeat, lease TTL, browser teardown time and database/log shutdown order for each supported deployment.

**Observed code path**

- `B/main.ts` routes SIGTERM and SIGINT through ShutdownService. Readiness flips before app.close. A second signal can force exit. The normal drain delay defaults to three seconds outside development and test. The Compose API currently allows 45 seconds before forced termination.
- SessionService.onModuleDestroy stops the watchdog **and ownership heartbeat** before awaiting the auto-start run and engine shutdown. Verified tracked retirement requires a valid owner through finishRetirement. Under a slow drain that authority can expire.
- SessionEngineControls.shutdown uses Promise.allSettled, but does not inspect the per-engine settled results. That can hide a failed tracked retirement while shutdown progresses. The existing release guard and open-attempt protections must remain intact.

**Implementation checklist**

- [ ] Introduce one idempotent drain coordinator. Mark draining synchronously on signal, reject new starts including retries, auto-restore and proxy replacements, cancel reconnect timers and stop new watchdog work. Allow already admitted work to settle under a common deadline. Preserve existing readiness, admin restart and second-signal semantics.
- [ ] Run the coordinator explicitly before app.close while the data connection and logger are available. Reuse the same promise from module destruction for non-signal shutdown. Ensure failure still leads to bounded application cleanup and a non-success drain result.
- [ ] Keep lease renewals for exact retained sessions while draining. Suppress crash scans and new claims in this mode. Account for quarantined handles during retirement so the ordinary liveness predicate does not release their leases early. Stop renewal only after verified release or when the absolute drain budget is exhausted.
- [ ] Preserve the tracked sequence: capture exact handle and ownership token, await launch settlement, bind the adapter reference via beginRetirement, verify provider exit, drain pending teardown and status writes, recheck authority, finishRetirement, remove the exact engine, then release that exact claim. Preserve session authentication throughout. Never substitute untracked force-destroy success for tracked retirement proof.
- [ ] Collect a per-session result from every settled teardown. Record verified, timed out, authority lost, browser unverified, persistence failed and still initializing separately. Release successful sessions individually. Keep unresolved attempts protected and return a failed drain summary even if other sessions succeeded.
- [ ] Persist disconnected for the same verified attempt with conditional ownership and generation checks. Avoid stale ready writes after teardown. Keep RUN unchanged, preserve deliberate STOP, and keep untracked behavior compatible. If the process dies between retirement and release, phase 5 must consume existing retirement proof safely.
- [ ] Establish an absolute deadline across drain, browser cleanup, DB writes, logger flush and process exit. Start with the current 45-second deployment grace in staging. Measure p95/p99 for one and many sessions, then size the external grace above the internal budget with explicit headroom. Increasing timeouts alone is insufficient. The deployment procedure must preserve supporting services and volumes until the application finishes draining.

**Existing files to modify**

- `B/main.ts`, `B/common/services/shutdown.service.ts`, `B/common/services/shutdown.service.spec.ts` — pre-close drain, deadline and signal tests.
- `S/session.service.ts`, `S/session-engine-controls.ts`, `S/session-engine-lifecycle.service.ts` — shutdown ordering, exact handle tracking and per-session outcomes.
- `S/session-ownership.service.ts`, `S/strict-session-lease.ts`, `S/session.module.ts` — drain-mode lease renewal, conditional release and provider wiring.
- `S/session.service.spec.ts`, `S/session-ownership.service.spec.ts`, `S/session-ownership-status-fence.spec.ts`, `B/engine/adapters/wwebjs-shutdown.spec.ts` — ordering and failure regressions.
- `docker-compose.yml` — align the grace period with measurements if required. Retain current value if the verified budget fits.

**New files**

- `S/session-drain.service.ts`, `S/session-drain.service.spec.ts` — shared drain deadline, progress, ownership and partial-failure tests. Avoid a circular dependency by passing lifecycle callbacks from SessionService to the coordinator.
- `backend/test/session-deployment-drain.e2e-spec.ts` — application close test with delayed and failing fake engines.

**Validation and exit criteria**

- [ ] SIGTERM during ready, browser startup, QR wait, reconnect backoff and in-flight send. Verify no new launch during drain, no auth purge, and the database is still available at the final retirement write.
- [ ] Delay shutdown beyond the original lease deadline while renewal works. Repeat with renewal failing. Only the verified owner may complete retirement. Simulate late callbacks, a second shutdown signal and a stuck provider.
- [ ] Drain multiple sessions with one failure. Confirm the good sessions are retired and claimable, the failed one remains protected, and the process exits within budget. Compare retained credentials and profile paths across replacement without logging their contents.
- [ ] Record Release B evidence and selected timeout budget in STATUS.md.

**Deliverable** Planned replacements can release verified sessions without user intervention. Failed shutdown has an observable, durable outcome.

## Phase 5 — Reconcile crashes and restore eligible sessions exactly once

**Objective** Recover sessions whose previous runtime can be proven closed, including sessions that become eligible after the initial boot sweep.

**Dependencies** Phases 1, 3 and 4. Split this phase into two reviewable changes. Ship 5A without waiting for 5B. Do not enable 5B mutation until deployment-specific evidence is trusted and rehearsed.

### 5A. Recover from proof already in the database

- [ ] Reuse SessionCrashRecovery and hasSafeCrashLineage. Keep the existing bounded 64-row keyset scan, owner lease checks, unfinished job checks and conditional updates. Add a result carrying recovered session IDs and safe reason totals. Never run a second unbounded full-table startup sweep.
- [ ] On startup the current strict path scans once. Later scans run on lease renewal. A later scan can make a session disconnected after the original auto-start sweep has finished. Hand newly recovered IDs to a bounded, deduplicated candidate queue outside the transaction. Keep scanning independent of browser launch duration.
- [ ] Before dispatch, re-read the session, owner, current attempts, desired route, lifecycle generation, deletion state, capacity, browser-switch restore selection and drain state. Respect existing AUTO_START_SESSIONS and the separate browser-switch journal rules. Normal automatic restoration requires previous authentication and appropriate disconnected state. Never create an interactive pairing session in the background for a never-paired record.
- [ ] Use the existing session start path and existing start origins. Do not invoke the adapter directly. If auto-start is off, show Disconnected and allow an authorized manual Start. If capacity is full, defer with bounded backoff. For a failed browser start use the existing reconnect policy rather than creating a second retry loop.
- [ ] Use the strict claim and unique open-attempt constraint as cross-node arbitration. A local queue key should include session ID and recovered generation or attempt identity. Revalidate on dequeue and discard a stale candidate after STOP, deletion, handoff or a successful competing start. A later restart must still find an eligible disconnected session if the process dies after the recovery commit.

### 5B. Add verifiable external termination evidence for direct Chromium

**Why a new mechanism is needed** The current attempt row records the runtime owner, process incarnation, route generation and provider fingerprint. The browser reference is derived from browserInstanceId in wwebjs-lifecycle. That ID is generated for an initialization attempt and is distinct from the session UUID, database attempt UUID and process incarnation. The local retirement handle might no longer exist after a hard kill. Substituting any of those other IDs would manufacture proof.

- [ ] Implement a read-only evidence provider with three outcomes: verified terminated, still running, and unknown. Default to unknown when unsupported, stale, unreachable or incomplete. Initially run in observation mode. Do not grant the API raw Docker socket access or broaden the existing Docker management allowlist.
- [ ] Use a trusted deployment-side observer with read-only platform access. At startup associate a process incarnation with the full immutable container identity, host/daemon identity and specific execution or start generation using independent platform metadata. Container names, short hostnames and current process lists alone are insufficient. A restarted container can reuse its ID. Scope evidence to the exact execution.
- [ ] Persist a launch binding **before** each browser is allowed to spawn. Tie together session, owner, incarnation, runtime-attempt ID, browser instance ID, provider fingerprint, lifecycle generation, proxy config version, execution ID and start time. Track all initialization retries within the reservation. When the deployment cannot prove that every child stays inside that execution boundary, do not enable automatic crash recovery there.
- [ ] Require trusted evidence that the exact bound execution was terminated, all relevant children were contained and terminated, no newer matching execution is unresolved, and no managed remote browser can survive independently. A missing container record or expired TTL is unknown. Preserve evidence through replacement. If any launch cannot be accounted for, leave the attempt open.
- [ ] Persist observation identity, source, reported execution, observed exit time, evidence freshness and outcome. Use a deployment-controlled, authenticated channel inaccessible to ordinary dashboard clients. The observer must be independent of the failed API process. Reject replay across attempts, provider changes, stale evidence and conflicting reports. Avoid storing browser credentials or raw platform inspection payloads.
- [ ] Collect external facts outside the database lock. Under withProxyMutationTransaction re-read session, owner, claim times, all open attempts, generation, route version, jobs, deletion state and matching immutable evidence. Reject a live owner, changed snapshot, unresolved job or unverifiable history. Match an existing RETIRING reference exactly. For an ACTIVE or RESERVED attempt bind only a proven launch identity. If no exact binding exists, leave it unresolved.
- [ ] Add a distinct evidence-backed completion method for an expired foreign owner. The normal beginRetirement and finishRetirement operations still require the live local owner. Do not weaken those methods. Use conditional writes against the old owner and exact attempt, check affected counts, record verified retirement and evidence consumption, and reconcile ownership and disconnected state atomically. Factor the existing recovery logic to accept the same transaction manager, avoiding a nested transaction. Preserve historical rows and RUN/STOP intent.
- [ ] After commit pass eligible IDs through 5A. On database failure roll back the whole transition and retain the evidence for a safe retry. On missing proof emit a stable reason and stop. A prior attempt with no launch binding, including the current incident if no independent proof exists, must remain a manual investigation.

### Proposed storage and deployment decisions

| Addition | Purpose and constraints |
| --- | --- |
| session_runtime_bindings | One row per browser launch under an attempt. Unique attempt plus browser instance, indexed by execution identity. Immutable once bound. No cascading deletion of unresolved evidence |
| session_runtime_exit_evidence | Append-only trusted observations with unique source event identity, exact execution and observed termination details. Record consumption per binding, not a global one-use flag for a container hosting multiple sessions |
| session_recovery_operations | Durable operation ID, unique scoped idempotency key, reviewed snapshot revision, initiator or system, result, safe reason and timestamps. Used by the Admin action and recovery audit |
| Recovery mode | Proposed off, observe and verified modes. Default off for external recovery. Existing verified database recovery remains available. Invalid configuration fails closed. No change to existing strict-mode or proxy safety settings |

Use one additive **data** migration for both SQLite and PostgreSQL. Add no mandatory columns to old attempt rows. Preserve the original partial unique index. Keep pending evidence until resolved. Define retention and access for completed records before release. Confirm deployment-side observer design and operator ownership before implementing that component. Do not assume existing Docker orchestration can prove historic browser death.

**Existing files to modify**

- `S/session-crash-recovery.ts`, `S/session-ownership.service.ts`, `S/session.service.ts`, `S/session.module.ts` — transaction-aware reconciliation and delayed candidate dispatch.
- `S/session-engine-lifecycle.service.ts`, `B/engine/interfaces/engine-provider.interface.ts`, `B/engine/engine.factory.ts`, `B/engine/browser/runtime/wwebjs-browser-preparation.ts`, `B/engine/adapters/whatsapp-web-js.adapter.ts`, `B/engine/adapters/wwebjs-lifecycle.ts` — provide a pre-launch binding callback through engine configuration, preserving adapter compatibility. Follow the existing assertRouteCurrent plumbing in EngineCreateOptions. Bind the browser instance generated for each initialization before any provider launch.
- `P/session-runtime-attempt.service.ts`, `P/proxy-core.module.ts`, `P/session-runtime-attempt.integration.spec.ts` — evidence binding, conditional completion and integration tests. Keep the proxy core independent of SessionModule.
- `B/config/env.validation.ts`, `B/config/env.validation.spec.ts`, `B/config/env-precedence.ts`, `.env.example`, `backend/.env.example`, `docker-compose.yml` — validated mode and read-only evidence source configuration. No bearer tokens in examples.
- `backend/docs/05-database-design.md`, `backend/docs/proxy-system/runtime.md` — evidence schema, provider limits and recovery policy.

**New files**

- `S/session-restore-queue.service.ts`, `S/session-restore-queue.service.spec.ts` — bounded eligibility queue and restore policy tests.
- `P/entities/runtime-binding.entity.ts`, `P/entities/runtime-exit-evidence.entity.ts`, `P/entities/session-recovery-operation.entity.ts` — data entities for the proposed tables.
- `B/database/migrations/1798047200000-AddSessionRecoveryEvidence.ts` — proposed timestamp. Recheck uniqueness at implementation. Include reversible schema changes and explicit downgrade warnings.
- `P/runtime-evidence.service.ts`, `P/runtime-evidence.service.spec.ts` — trusted evidence reader, freshness checks and provider support.
- `S/session-reconciliation.service.ts`, `S/session-reconciliation.integration.spec.ts` — command validation, atomic conditional transitions and concurrency tests.
- `backend/docs/proxy-system/runtime-exit-evidence.md` — observer contract, trust boundary and deployment qualification.
- Proposed deployment-side files `ops/session-observer/observer.mjs`, `ops/session-observer/observer.test.mjs` and `ops/session-observer/README.md` — only if the deployment team selects an in-repository observer. Otherwise map the same contract to its managed service and record that decision. This infrastructure dependency is a gate for 5B, not for phases 1–4 or 5A.

**Validation and exit criteria**

- [ ] Test an initial sweep before lease expiry followed by a later successful scan, more than 64 rows, duplicate notifications and two workers competing for the same session. Require at most one new engine launch and exactly one open replacement attempt.
- [ ] On isolated SQLite and PostgreSQL, exercise crashes after reserve, spawn, activation, retirement start, provider exit, retirement commit, claim release and recovery commit. Repeat with missing evidence, stale evidence, reused container name, mismatched start generation, multiple browser retries and a still-running remote provider.
- [ ] Prove observation mode does not retire an attempt, release a claim or launch a browser from external evidence. Verify other jobs and failed provider checks remain protected. Compare recovery decisions against independently observed container lifecycles.
- [ ] Record 5A and 5B separately in STATUS.md, including any unsupported deployment. Do not mark external recovery complete on fixture tests alone.

**Deliverable** Existing verified history can recover after startup. Direct Chromium crash reconciliation becomes available only where verified deployment evidence exists.

## Phase 6 — Admin review and controlled recovery

**Objective** Give an authorized administrator a way to inspect and reconcile a specific blocked session without bypassing ownership, job, provider or credential protections.

**Dependencies** Phases 1–5. The review view can ship read-only before 5B. Action availability must come from the backend. A disabled or unsupported verifier cannot be overridden by a checkbox.

**Proposed HTTP contract**

| Endpoint | Behavior |
| --- | --- |
| GET /api/sessions/:sessionId/recovery | Admin-only scoped review. Return safe reason, lease state, runtime kind, last observation time, whether evidence is sufficient, permitted next action and an opaque review revision. Read-only. No secrets, node URLs or raw evidence |
| POST /api/sessions/:sessionId/recovery | Accept only reviewRevision and requestId. Revalidate all state. Reconcile the exact reviewed attempt if eligible. Return operationId and resulting state. No force flag, custom owner ID, retirement proof supplied by the user or credential mutation |
| Existing POST /api/sessions/:sessionId/start | Remains the normal authorized start command. Recovery success and WhatsApp connection success are distinct outcomes |

**Implementation checklist**

- [ ] Add SESSION_RECOVER to the explicit capability policy for Admin only. Use ordinary live-session tenant checks. Keep existing Start rights unchanged for all roles. A scoped Admin cannot inspect other sessions. Keep the review operation distinct from general session-management privileges.
- [ ] Bind the review revision to the session, actor, current owner, exact attempt, claim timestamps, generation, proxy version, job state, evidence snapshot and short expiry. Verify it against a fresh read on POST. Use a unique requestId for idempotency. A replay of the same request returns the recorded result. Reuse with different input returns a conflict. Expose no client-provided authorization facts.
- [ ] Show “Review recovery” for affected eligible Admins. Explain what is blocked, last successful connection, lease age and the evidence verdict. Provide Refresh status and, only for verified cases, “Recover session.” State that recovery preserves stored authentication but cannot guarantee WhatsApp still accepts it. Provide “Contact an administrator” to authorized non-Admins without exposing privileged diagnostics.
- [ ] For insufficient evidence show “Previous browser closure could not be verified.” Keep recovery disabled, offer a copyable correlation reference and link to the restricted runbook. Never offer Force unlock, logout or profile removal as a default remedy.
- [ ] Route both automated and Admin reconciliation through the same service. A live owner, an active STOP job, a pending deletion, changed evidence or a newer start invalidates review. After successful recovery refresh session list, details and status. Route normal auto-start through 5A only when policy permits. Otherwise offer the existing manual Start. The dialog must not make a second automatic start request.
- [ ] Write a durable result in the data transaction. Publish a sanitized audit entry through the existing audit facility after commit. Preserve failed-audit delivery for retry without repeating recovery, since main and data are separate connections. Include actor ID, session ID, operation ID, time, reason and outcome. No QR data or authentication material.

**Existing files to modify**

- `B/modules/auth/capabilities/api-capability.ts`, `B/modules/access-control/policies/role-capability.policy.ts`, `B/modules/access-control/policies/role-capability.policy.spec.ts` — Admin-only permission and five-role test matrix.
- `S/session.module.ts`, `B/modules/audit/entities/audit-log.entity.ts` — controller wiring and audit action definitions.
- `F/services/api.ts`, `F/pages/Sessions.tsx`, `F/components/SessionCard.tsx`, `F/pages/Sessions.css`, `F/pages/Sessions.test.ts` and the phase 2 locale set — typed requests, review flow and guards.

**New files**

- `S/session-recovery.controller.ts`, `S/dto/session-recovery.dto.ts` — scoped review and mutation contract with validation and OpenAPI metadata.
- `S/session-recovery-audit.service.ts` — delivery and retry of committed audit results.
- `F/components/SessionRecoveryDialog.tsx`, `F/components/SessionRecoveryDialog.test.ts` — accessible review and confirmation using the existing Modal.
- `backend/test/session-recovery.e2e-spec.ts` — real HTTP role, scope, idempotency and concurrency tests.

**Validation and exit criteria**

- [ ] Exercise all roles, scoped keys, stale review, unsupported provider, double-click, browser refresh, dropped response, simultaneous automatic recovery and two Admins. Require at most one committed recovery and one authorized launch.
- [ ] Simulate loss of audit delivery after commit. Confirm the recovery is not replayed and the audit is delivered when service returns. Verify no credentials, container control or raw evidence are exposed.
- [ ] Confirm a user STOP during review invalidates any pending automatic restart. Record results in STATUS.md.

**Deliverable** An auditable review tool that cannot authorize a second unverified connection.

## Phase 7 — Production qualification, deployment and rollback

**Objective** Prove the system under normal releases and process loss without using production accounts as fault-injection targets.

**Dependencies** Apply the relevant checks before each release. Full external recovery depends on the qualified observer, supported deployment topology and approval of the evidence policy.

**Implementation checklist**

- [ ] Create isolated SQLite and PostgreSQL fixtures, mock the WhatsApp adapter, and run two independent workers against the same data database. Use temporary volumes, a dedicated Compose project and disposable test credentials. Do not copy production auth into a concurrently running staging system.
- [ ] Rehearse the previous-release to new-release upgrade. Back up both databases and persistent authentication/profile volumes consistently. Verify restoration in an isolated, network-disabled environment. Review every pending migration before applying the additive data migration once. Do not enable TypeORM synchronization.
- [ ] Instrument start rejection reasons, shutdown duration and outcomes, unresolved attempts by runtime kind, recovery queue age, evidence verdicts, verified restorations and duplicate-start prevention. Use bounded labels. Alert immediately on a second open runtime or a recovery without trusted proof. Group recurring blocked-session alerts by operation in restricted logs.
- [ ] Run the matrix below. Save version IDs, timestamps, durable state transitions, start/retire counts, redacted logs and relevant screenshots. Confirm the actual replacement timeline against configured timeouts.
- [ ] Deploy the API compatibility changes before dashboard changes. Test the first rollout on one controlled, noncritical session. Deploy the observer and new schema in advance of evidence collection. Leave external recovery in observation mode through at least one clean replacement and one controlled staging crash. Compare each proposed decision with independent platform observations before activating verified mode.
- [ ] Prevent mixed-version workers from admitting the same session during rollout. Keep the old service's database, network and credential volumes available until shutdown is captured. Stop rollout if ownership cannot be verified, a proxy route changes unexpectedly, credentials are removed, repeated pairing occurs or a session is reported ready without a live owner.
- [ ] Record each phase in STATUS.md with date, commit, completed tasks, actual test counts, outstanding production gates, rollback target and sign-off. No successful phase record for an unperformed staging or production test.

### Acceptance matrix

| Scenario | Required behavior |
| --- | --- |
| Original incident with no external evidence | Visible Recovery required, explicit reason, no browser launch, preserved profile |
| Stored ready plus failed POST and failed refresh | Persistent error and released spinner |
| Normal SIGTERM with auto-start enabled | Prior attempt retired and claim released. One replacement launch for an eligible paired RUN session |
| Auto-start disabled | Safe disconnected state, zero automatic launches, normal manual Start available |
| Deliberate STOP, pending deletion or proxy job | No unintended start and no ownership reset |
| Replacement starts before lease expiry | Respect owner until verified. Reassess on later scan. Resume once if eligible |
| Crash after verified retirement before lease release | Existing committed proof is consumed after the safety checks |
| Hard kill with complete trusted execution evidence | One conditional recovery and at most one replacement startup |
| Hard kill with missing, mismatched or partial evidence | No takeover. Clear explanation and escalation |
| Two API workers, concurrent Admin requests or retried POST | One winning transition. No duplicate browser or duplicate audit mutation |
| Slow DB, lost heartbeat or provider failure during drain | Failed drain reported. Unverified attempt protected. Other sessions unaffected |
| More than 64 candidates, first page blocked | Later pages progress, bounded concurrency and no repeated starts |
| Managed CDP, Baileys, legacy and untracked sessions | Existing provider behavior preserved. No direct-Chromium evidence applied across providers |
| Valid credentials versus expired WhatsApp authentication | Reuse valid credentials. Request pairing only when the engine actually requires it |

### Verification commands for future execution

Run only against isolated environments. Confirm suite discovery and test counts, since some repository gates are excluded from the default Jest lane.

| Directory | Command |
| --- | --- |
| backend | `npm run build` |
| backend | `npm test -- --runInBand log-lifecycle session-crash-recovery session-ownership session.service session.controller session-proxy.interceptor session-drain session-restore-queue session-reconciliation runtime-evidence session-runtime-attempt wwebjs-shutdown shutdown.service role-capability` |
| backend | `npm run test:e2e -- --runInBand session-deployment-drain session-recovery session-scope` |
| backend | `npm test -- --runInBand migration-drift global-route-fence-coverage --testPathIgnorePatterns=/node_modules/` |
| frontend | `npm run typecheck`, `npm run i18n:check`, `npm test`, `npm run build` |

Keep existing readiness and security gates intact. Earlier project work reported unrelated schema drift and route-coverage failures. Establish a baseline, report regressions separately and resolve outstanding release blockers through their owners. Never update snapshots solely to obtain a passing result.

**Existing files to modify**

- `STATUS.md` — cumulative phase and release records.
- `backend/README.md`, `frontend/README.md`, `backend/docs/production-acceptance/workflow.md` — behavior, prerequisites, recovery limitations and release instructions.
- `B/common/metrics/session-reconnect-metrics.ts`, `B/common/metrics/session-reconnect-metrics.spec.ts` — bounded counters and timing tests.

**New files**

- `backend/docs/session-recovery-runbook.md` — incident triage, ownership evidence, escalation, backup and rollback.
- `backend/test/session-recovery-multiworker.e2e-spec.ts` — multiworker database and kill-point tests.
- `backend/scripts/session-recovery/rehearse.mjs`, `backend/scripts/session-recovery/compose.test.yml` — isolated deployment rehearsal with mock runtime and explicit refusal of production project names, mounts or database endpoints.

**Rollback and exit criteria**

- [ ] Disable external mutation first. Stop new recovery dispatch, drain in-flight work and reconcile by operation ID. Do not delete evidence, clear node ownership, disable strict tracking or downgrade a worker while it owns a live runtime.
- [ ] Restore the previous compatible UI and then the API after clean drain. Preserve additive tables, existing credentials and all evidence. A database rollback requires a separately approved, rehearsed restore with every writer stopped. Never run two versions against the same browser profile.
- [ ] Exercise rollback in staging and demonstrate that no pending operation is replayed. Release only after the supported matrix passes on both databases, a controlled deployment succeeds and all remaining limitations are documented.

**Deliverable** A tested release package, operations runbook and auditable phase history.

## Decision record before implementation

| Topic | Recommended decision |
| --- | --- |
| Initial priority | Ship the reason codes and dashboard feedback first, then harden planned shutdown |
| Existing stuck session | Keep Solution A separate. Missing historic proof means future automation may still require independent investigation for this session |
| Automatic recovery | Consume already verified ledger records. Enable new external proof only after qualifying the deployment and testing the failure cases |
| Admin authority | Review and authorize an eligible transition. Never waive evidence or override another active owner |
| Reconnection policy | Respect the current environment and user intent. Recovery does not silently enable automatic starts |
| Unsupported environments | Keep diagnostic and clean-shutdown improvements available. Show why automatic crash recovery is unavailable |
