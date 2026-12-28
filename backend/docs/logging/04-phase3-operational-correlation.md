> **Current delivery behavior (27 December 2026).** Replay preserves event, boot, sequence, operation and correlation fields. Socket request IDs are local delivery identifiers and confer no application identity. See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

# Phase 3 — Operational context and correlation

## Scope and identity

| Field | Lifetime |
|---|---|
| correlationId | HTTP request or detached logical workflow; server-generated independently of client-supplied requestId |
| operationId | Each scoped operation/callback/job attempt |
| parentOperationId | Parent scope when known |
| sessionId | Database UUID in SessionService/lifecycle scopes, legacy session name in standalone browser adapter calls if no DB ID is supplied |
| engineGenerationId | Each lifecycle engine initialization (new engine instance, including retry) |
| connectionAttemptId | Lifecycle engine attempt; internal Baileys socket retries use separate operation IDs, not a new lifecycle attempt ID |
| browserInstanceId | Each direct or managed browser launch attempt, including navigation retry; a failed pre-launch attempt may have no PID |
| jobId | BullMQ job ID |

Request audit context remains separate. Detached operational callbacks/jobs suppress request and actor attribution in the logger, retaining causal correlation instead. This does not change AuditService semantics or its separate ALS store. A validated scoped ID wins over per-log metadata, intentionally normalizing the legacy adapter's session name to the DB UUID. Unscoped legacy calls still use explicit metadata. Independent higher-level domain callbacks receive fresh correlations; lifecycle callbacks retain the engine's initialization correlation. Reconnect timers snapshot the scheduling context. New generation scopes clear retired attempt/browser identities. Weak references avoid retaining engines merely for watchdog diagnostics.

## Usage

```ts
return runWithLogOperation({ sessionId: id }, () => service.execute(id));
```

The scope helper returns the callback's original value or promise, without adding an async wrapper. For delayed external callbacks, use `bindOperationalCallback` at registration, not invocation. It preserves arguments, `this`, synchronous exceptions and returned promise identity. The engine callback table may inherit a more precise browser scope only if session and engine generation match; native browser listeners are bound to their registration scope. Do not use a long-lived callback scope to attribute an actor. The context is frozen and contains only validated operational IDs, not credentials or payloads.

`LoggerService.withOperation` creates a child scope and logs its existing start/success/failure events with shared operation ID. Request scope generates an internal correlation even if the client repeats X-Request-ID. Root operations outside the selected boundaries are not automatically assigned arbitrary correlations.

## Queue contract

Only `{ correlationId, parentOperationId? }` is serialized under the optional `logContext` field. No request actor, session profile or credentials are serialized. The consumer validates the carrier and gets session identity from existing job data, not from the carrier. Retries share a correlation and have distinct operations. Jobs created without a producer scope and old persisted jobs use SHA-256 of queue namespace + job ID (when valid); no previous request link can be reconstructed. This carrier is telemetry, never authorization. The existing Redis trust boundary still applies. Direct ingress fallback stays under the caller's context; durable replay/redrive from records without a carrier may start a new correlation. No change to ordering, retry, deduplication or job result logic.

## Example (illustrative)

```
HTTP:            request=R1 correlation=C1
Session start:   session=S1 correlation=C1 operation=O1
Engine init:     session=S1 correlation=C1 operation=O2 parent=O1 generation=E1 attempt=A1
Browser launch:  session=S1 correlation=C1 operation=O3 parent=O2 generation=E1 browser=B1
Browser death:   session=S1 correlation=C1 generation=E1 browser=B1 (detached)
Reconnect:       session=S1 correlation=C1 generation=E1 (scheduled)
Replacement:     session=S1 correlation=C1 generation=E2 attempt=A2 browser=B2
```

## Remaining boundaries / deliberate limitations

- This phase establishes context infrastructure and selected operational entrypoints, not complete instrumentation of every application call. Browser domain event registrars before the engine callback, auxiliary reconciliation/teardown paths, plugin sandbox worker-thread protocol and native child-process output are not universally bound. Full worker-side carrier propagation requires a reviewed protocol change. Keep those in the Phase 7/8 instrumentation backlog; do not infer missing IDs from the current live engine.
- Browser initialization attempt ID is captured on launch and its lifecycle/process listeners, not every later teardown call. Baileys internal reconnect operations retain the lifecycle attempt ID; protocol frames remain excluded.
- Phase 7/8 standardize operation outcomes, proxy/installation IDs, resource monitoring and remaining coverage. Incident identity is derived deterministically into the shared `data` database (`log_incidents*`). Operational logs are now queried from the shared `data` database across up to 6 months (`LOG_RETENTION_DAYS=180`), with `range=24h` as the default Explorer view.
- Full dependency typechecking, Jest suite, Redis/browser integration and production benchmarks need the complete backend repository. The source-only patch was checked using standalone regression tests, core strict TS checking with a minimal Nest type stub, and changed-file syntax transpilation.
