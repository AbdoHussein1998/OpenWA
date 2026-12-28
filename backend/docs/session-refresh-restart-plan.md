# Session status checks and controlled restart

Proposal for review, 27 December 2026. No live changes. Paths below are relative to the repository root. S is `backend/src/modules/session`, P is `backend/src/modules/proxy`, E is `backend/src/engine` and F is `frontend/src`.

## Findings

The two supplied requests at 14:19:46 and 14:19:47 UTC were conditional GETs of the session list. [HTTP 304](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/304) permits reuse of the cached representation. It says nothing about WhatsApp connectivity. The card calls fetchSessions and sessionApi.list. Refresh in SessionRecoveryDialog instead requests a new read-only recovery review. Neither command launches or stops anything.

A read-only production snapshot showed one stored ready session with RUN intent, an expired lease, an open ACTIVE chromium-direct attempt, no matching runtime binding and no unfinished proxy job. No Chromium or Brave process was visible in the current API container. These observations do not establish the previous execution's exit. See the [recovery runbook](session-recovery-runbook.md) and [runtime ownership architecture](runtime-network/architecture.md).

The API session UUID identifies the account record. SessionEngineLifecycle passes session.name as the browser profile key. WwebjsLifecycle acquires a lease on that path and BrowserRuntimeCoordinator passes it as userDataDir. Changing that key could open a fresh profile, leave credentials behind or defeat locking. The installed Puppeteer ChromeLauncher requests an automatically assigned debugging port by default. [Puppeteer launch options](https://pptr.dev/api/puppeteer.launchoptions) also support a pipe. Neither the API listener nor a proxy port identifies a session browser. Never close a process selected by port.

## Proposed decisions

Keep Refresh status read-only. Add a separate scoped Admin restart with confirmation for connected sessions, one active operation and a 60-second per-session cooldown. Keep recovery Admin-only. Treat the port as optional Admin diagnostic information. These are proposed UI and policy defaults, subject to operator selection.

| Observed state | UI action | Server behavior |
| --- | --- | --- |
| Local owned engine, responds | Connected, checked time, confirmed restart if authorized | Keep running unless explicitly restarted |
| Local owned engine, probe fails | Unresponsive, offer restart | Retire the exact owned attempt before replacement |
| Unclaimed and safe to start | Reconnect | Existing scoped Start with normal admission and pairing rules |
| Starting, retiring, maintenance or job pending | Show progress or reason | Reject competing operations |
| Live foreign owner | Show owned elsewhere | Never terminate it from this node |
| Unknown prior closure | Recovery required, Review recovery for Admin | No new launch without verified closure |
| Intentionally stopped | Manual Start if authorized | No automatic restart |

## Phase 1. Diagnose and handle the existing incident

- [ ] Capture the scoped review and match the original owner incarnation, attempt, generation, profile lease and timestamps with retained deployment records. Preserve both databases and the auth volume. Recheck the snapshot immediately before intervention.
- [ ] Use the existing recovery flow only for an eligible review. If the original owner is reachable, use its supported tracked retirement path. A missing pre-launch binding cannot be backfilled from a port. The current external verifier cannot reconcile this historical attempt. If no supported proof exists, keep it blocked and prepare a separately reviewed incident procedure. Never clear the database row or remove auth as a side effect of Refresh.
- [ ] Extend existing `backend/docs/session-recovery-runbook.md` with escalation and decision criteria. No new runtime files in this phase.
- [ ] Validate with a synthetic copy of the incident state. Expect no launch, no profile changes and a specific explanation even when the list returns cached ready.

## Phase 2. Make the status check useful

- [ ] Modify S/session.controller.ts and S/session.service.ts. Add scoped GET /api/sessions/:sessionId/runtime-status with the existing session-read policy, private no-store response and a server checkedAt timestamp. Return stored status, observed state, reason, engineLoaded, supported actions and optional last successful probe time. Keep list polling cheap.
- [ ] Extract the bounded read-only part of S/session-liveness-watchdog.service.ts into new S/session-liveness-probe.ts. Coalesce probes per engine. Reuse probeLiveness and its 15-second watchdog deadline, discard late results after engine or ownership changes, and return unknown when unsupported. Never increment watchdog failure counts, start an engine, or turn a probe timeout into proof of shutdown. Do not overlap a still-running timed-out probe.
- [ ] Modify F/services/api.ts, F/pages/Sessions.tsx, F/pages/Sessions.css, F/components/SessionRecoveryDialog.tsx and F/i18n/locales/*.json. Show Checking, a last-checked time even when unchanged, and a reason on failure. Use no-store for explicit checks. Keep the modal action labeled Review again. Prevent older list responses from overwriting a newer observation. Fall back to the existing list if the older API lacks the endpoint.
- [ ] Add S/session-liveness-probe.spec.ts. Extend S/session.controller.spec.ts and F/pages/Sessions.test.ts. Cover list 304, missing engine, changed generation, timeouts, scope denial, no side effects and two independent cards.

## Phase 3. Serialize one restart per session

- [ ] Modify `backend/src/modules/auth/capabilities/api-capability.ts` and `backend/src/modules/access-control/policies/role-capability.policy{,.spec}.ts` for an explicit SESSION_RESTART permission. Recheck scope server-side. Existing shutdown access is broader than Admin.
- [ ] Add POST /api/sessions/:sessionId/restart and GET /api/sessions/:sessionId/restarts/:operationId to S/session.controller.ts. Accept a request UUID and short-lived status revision bound to actor, session and current generation. Reject PID, port, path, force and proxy arguments. Return 202 and an operation ID. Replay identical requests, reject changed input with 409 and return 429 with Retry-After during cooldown.
- [ ] Create S/session-restart.service.ts, S/entities/session-restart-operation.entity.ts and a new timestamped data migration in `backend/src/database/migrations/`. Wire S/session.module.ts. Store session, actor, request ID, revision, predecessor, expected generation, state, reason, timestamps and replacement ID. Use a unique active operation per session and unique request ID. Admit atomically under the existing allocation lock. Start cooldown on admission. Keep network calls outside transactions.
- [ ] Modify S/session.service.ts, S/session-engine-lifecycle.service.ts and S/session-start-origin.ts. Serialize against start, stop, recovery, deletion and proxy commands without nesting the same local command lock. Cancel pending reconnects. Check current lease, intent, route, deployment drain and generation before stopping and again before launching. Respect a newer Stop. Never implement restart as two independent client calls. Current force-kill follows USER_STOP semantics and can persist STOP.
- [ ] Reuse tracked retirement and P/session-runtime-attempt.service.ts. Retire only the captured engine using its adapter. For Chromium require verified browser exit and lease release. Allow existing targeted escalation only with verified identity. Never bypass the unique open-attempt index. A timeout, changed owner or incomplete cleanup blocks replacement. Treat interrupted operations as requiring reconciliation before retry.
- [ ] Start one replacement via normal admission on the same profile and proxy. Preserve credentials. Track stopping, verifying, starting, connected, pairing required, failed and blocked. Do not claim success on 202. Reconnect after a lost HTTP response by querying the operation. Add sanitized audit outcomes via `backend/src/modules/audit/entities/audit-log.entity.ts`.
- [ ] Test in new S/session-restart.service.spec.ts and `backend/test/session-restart.e2e-spec.ts` plus P/session-runtime-attempt.integration.spec.ts on disposable SQLite and PostgreSQL. Race two workers, Stop during restart, process loss at each transition, stale review, changed route, duplicate request, timeout and lease loss. Require at most one live attempt and no impact on a second session.

## Phase 4. Dashboard and optional browser diagnostics

- [ ] Extend F/services/api.ts, F/pages/Sessions.tsx, F/pages/Sessions.css, F/i18n/locales/*.json and F/pages/Sessions.test.ts. Add confirmation, progress, reason, cooldown and resume after reload. Show a QR only for an actual pairing stage. No extra client Start after confirmation.
- [ ] If port display is selected, modify E/adapters/wwebjs-lifecycle.ts, E/adapters/whatsapp-web-js.adapter.ts and E/interfaces/whatsapp-engine.interface.ts. Get the numeric local debugging port only from the currently owned browser handle. Clear on retirement and update on verified attachment. Show unavailable for pipe, remote or unsupported providers. Never publish a new debug listener, endpoint URL, session token or PID.
- [ ] If a file is requested, use a separate, access-restricted metadata directory keyed by session UUID. Publish an atomic snapshot with browser instance ID, generation, observed port and timestamp. Match generation before removal. Treat stale files as diagnostics only. A display suffix can change without renaming a directory. The OS may reuse the same number on the next launch.
- [ ] Validate unchanged profile path, replacement browser identity, port reuse, missing port, role visibility, restart failure and translated progress. Verify no QR or secrets in logs.

## Phase 5. Release and rollback

- [ ] Rehearse with two disposable sessions and a simulated browser first. Verify fresh and upgraded schemas, check role restrictions, then canary one controlled account. No production fault injection.
- [ ] Deploy read-only status independently. Apply the additive data migration before enabling restart. Release API before dashboard. Keep existing recovery evidence requirements and production configuration. Record validation and actual deployment IDs in STATUS.md after each phase.
- [ ] Disable new restart admission on a regression, settle or block in-flight commands, and preserve ledger, audit and profile data. Do not roll back to a worker that ignores outstanding restart operations.
