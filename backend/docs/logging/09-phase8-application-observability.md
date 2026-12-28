> **Current delivery behavior (27 December 2026).** `GET /api/infra/logs/status` now reports transport mode, acknowledgement delay, pending records and bytes, reconnect count and recovery state under `hotStorage.stream`. Transport errors avoid the application logger to prevent recursion. See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

# Phase 8 — Application-wide observability contract

## Boundaries and evidence

| Producer | Event | Interpretation |
|---|---|---|
| HttpAccess | http.request.completed / http.request.aborted | Express response finish or close; no status for abort before headers |
| Queue producers | job.enqueue.returned / job.enqueue.failed / job.enqueue.followup_failed | add returned, or queue path rejected; no exactly-once guarantee |
| Queue workers | job.attempt.started / job.attempt.returned / job.attempt.failed | processor execution, separate from queue acknowledgement |
| Worker events | job.stalled / job.stall.exhausted | BullMQ emitted stall or existing terminal webhook stall sentinel |
| Webhook delivery | webhook.http.succeeded / webhook.http.failed | shared network delivery helper returned/rejected |
| Direct webhook retry | webhook.retry.scheduled | existing retry delay selected |
| BrowserInstallJobs | browser.install.state_changed | persisted install state transition; no raw package/URL or progress spam |
| BrowserCompatibility | browser.verification.started / returned / failed | managed-CDP compatibility call observation; returned may be ineligible |
| BrowserActivationJournal | browser.activation.state_changed | persisted journal stage, distinct from installation |
| InfraReadiness / Redis clients | infra.dependency.state_changed | existing probe/client state observed, not global availability guarantee |
| InfraResources | infra.resource.sample / infra.resource.pressure_changed | periodic process counters, pressure/loss observed |

HTTP callback registration captures both ALS stores; restores them on finish/close, including late actor metadata, without borrowing unrelated request scope. Request context is installed before parser and inflight-budget middleware. Existing RED metrics remain independent. Use existing safe request ID and correlation ID to join events.

Worker invocation has its existing queue context (Phase 3); each attempt gets a new operation ID. A worker stalled event may know only the job ID. A failed attempt can have a remaining configured retry budget without an actual scheduled retry. Network exchange outcome is emitted before success bookkeeping. No change to hook execution, retries, locks or fallback decisions.

Installation stage changes are observed after journal persistence and before external observers; an installation workflow background task has detached context, preserving the intake correlation. No progress event on unchanged stage. Activation journal stage is recorded after write and its switch ID is stable across restarts. Verification has a separate verification ID and optional test run ID. Phase 9 should correlate using these stable identifiers and explicit lifecycle evidence, not merely time proximity.

Dependency state events are fixed-cardinality and deduplicated per observer, no new active probes. Close/error events during shutdown may represent expected teardown. Resource sampler uses a single unref'ed timer, event-loop-delay histogram and delta CPU/ELU measurements, and inexpensive writer counters. It does not call getStatus() (which scans the spool). Resource samples are emitted at INFO, pressure at WARN and recovery at INFO, with writer loss counters. The existing metrics endpoint exposes latest samples when available, omitted before first sample. Histograms/timer are stopped on module destroy. No guarantee of sampling during a process crash.

## Verification

The standalone tests exercise the real logger, context, middleware with simulated request/response objects, network/job helper promises, dependency transition deduplication, installation stage helper and process sampler. They do not run real Nest, Express, Redis, browser or webhook server integration. Core strict TypeScript check with minimal framework declarations is separate from changed-file transpilation. All events (all levels `fatal` through `trace` by default) are ingested from the 24-hour local spool into the shared `data` database (`log_events` / `log_incident_*`). See the README and `06-phase5-hot-storage.md` for full integration steps and limitations.
