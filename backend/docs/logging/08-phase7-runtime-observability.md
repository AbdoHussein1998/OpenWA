> **Current delivery behavior (27 December 2026).** Check `hotStorage.stream` alongside writer pressure and session evidence. A delivery acknowledgement establishes checkpoint progress only. Engine readiness still requires lifecycle evidence. See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

# Phase 7: Session, engine, browser and proxy diagnostics

## Contract and event semantics

Use the Phase 5 API `/api/infra/logs?range=24h&sessionId=...` (or explicit `from`/`to` up to 6 months on the shared `data` database) with existing administrator credentials. Filter by `eventType`, `engineGenerationId`, `browserInstanceId` or `correlationId` as appropriate. Events emitted inside Phase 3 contexts use the session UUID and runtime identifiers; older unscoped standalone calls may still use their configured session name. `session.command.*.completed` only means that command's promise fulfilled, not that the engine is connected. Likewise `session.engine.initialize_returned` and `engine.baileys.connect_returned` are promise outcomes, not readiness assertions.

| Event | Evidence |
|---|---|
| `session.created` | Creation transaction committed, before post-create hooks |
| `session.command.{start,stop,logout,delete,force_kill}.{completed,failed}` | Command promise outcome and duration |
| `session.status.persisted` | Update returned with positive affected-row count |
| `session.status.write_no_match` | Update returned zero affected rows |
| `session.status.write_returned` | Update returned without known row count |
| `session.status.write_failed`, `session.status.write_skipped` | Rejected update, or fenced stale READY write |
| `session.engine.connection_stage` | De-duplicated observed native/reconciliation stage |
| `session.engine.initialize_started`, `initialize_returned`, `initialize_failed`, `initialize_skipped` (same prefix) | Initialization execution and guard/timeout outcomes |
| `session.engine.ready` | Observed READY after existing live-engine fence |
| `session.engine.teardown_started`, `teardown_returned`, `teardown_incomplete` (same prefix) | Bounded teardown promise outcome, not OS proof |
| `session.reconnect.scheduled`, `skipped`, `exhausted`, `attempt_started`, `attempt_failed`, `ready_observed` (same prefix) | Policy result, attempt, delay and observed recovery |
| `session.ownership.claimed`, `claim_refused`, `release_returned` (same prefix) | Conditional DB update; no-match is not proof of another owner |
| `engine.wwebjs.status.changed`, `engine.baileys.status.changed` | Actual in-memory engine status changes |
| `engine.browser.provider_selected`, `launch_plan_prepared`, `managed_open_returned` (same prefix) | Provider and launch preparation evidence |
| `engine.browser.process_exited` | Direct child process exit code/signal/PID, where observable |
| `engine.browser.teardown_started`, `teardown_succeeded`, `teardown_failed` (same prefix) | Direct or managed browser teardown; managed success requires verified stop and lease release |
| `engine.proxy.configuration_prepared`, `configuration_ignored`, `configuration_refused`, `not_configured`, `launch_options_prepared`, `failure_reported` (same prefix) | Local configuration/launch option or explicitly reported Chromium proxy error; never confirms network reachability |
| `engine.baileys.connect_skipped`, `connect_returned`, `connect_failed`, `reconnect.timer_scheduled`, `reconnect.ready_observed` (same prefix) | Baileys connect/reconnect outcomes |
| `session.routing.forward_started`, `forward_returned`, `forward_failed`, `forward_refused` (same prefix) | Inter-node HTTP forwarding, not WhatsApp egress proxy |

Existing profile lock acquisition, rejection, release and retained-lock events remain in BrowserProfileManager without changing its ownership policy. New event fields are stored in Phase 2 metadata (and legacy top-level fields when applicable): `previousBroadcastStatus`, `nextStatus`, `affectedRows`, `rowCountKnown`, `stage`, `stageSource`, `proxyScheme`, `proxyEnabled`, `authenticationConfigured`, `authenticationUnsupported`, `launchStrategy`, `exitCode`, `signal`, `attempt`, `delayMs`. `previousBroadcastStatus` is the last status broadcast by this instance, not an authoritative prior DB value; no extra DB read is introduced. An update returning zero rows still follows the existing fan-out behavior; Phase 7 records the discrepancy rather than changing it.

## Staging acceptance

1. Start two independent staging sessions. Query each UUID and confirm no cross-session correlation. Scan for QR data, cookies, credentials and raw proxy URLs in newly introduced events.
2. Pair a session. Compare `engine.*.status.changed`, `session.engine.connection_stage`, `session.engine.ready` and `session.status.persisted`. They may arrive separately. A duplicate callback must not create a spurious status transition; a skipped stale READY write must not touch the database.
3. Close an owned test browser unexpectedly. Verify the direct process exit observation includes PID and the original runtime ID when available. The existing disconnect/recovery logic must still run. Confirm the replacement has a different engine generation and browser instance ID.
4. Stop an active browser session from a new API request. Browser teardown must retain the original runtime identity while the command uses the new request correlation. Test verified direct and managed teardown as applicable; preserve incomplete teardown failures and profile locks.
5. Test an invalid or unsupported proxy setting in a controlled environment, following the existing routing policy. Verify only scheme and flags are logged, and that proxy error reports are not inferred from a generic timeout. A prepared proxy is not proof that traffic traversed it.
6. Trigger a Baileys transient disconnect and a terminal disconnect in a controlled test. Check observed state, scheduled retry, and ready events without changing its retry behavior. Verify its native logger threshold remains operator-controlled.
7. Test ownership conflict and optional multi-node HTTP forwarding. A 4xx/5xx upstream response may still be successfully relayed; inspect `statusCode` instead of confusing transport completion with application success.
8. Stop/logout/delete a test session and verify the original public results, persistence, auth/profile cleanup and ownership fences. Compare existing Jest race tests before/after.
9. Review `/api/infra/logs/status` for writer drops, index availability and coverage. INFO-level lifecycle events will increase storage consumption; measure representative traffic with the Phase 1 baseline tool before adjusting storage thresholds/budgets.

## Testing limitations

Full NestJS, TypeORM, browser, Baileys, Redis and real Windows/managed-CDP integration require the complete application environment. Standalone tests are not end-to-end browser tests. No new resource probes or root-cause assertions are added. Phase 8 will instrument plugin installation, HTTP access, queue, webhook and infrastructure outcomes. Phase 9 will correlate incidents rather than modifying retry policies.
