# Production acceptance workflow

## Local verification

Use Node 22.22.3 and the checked-in lockfiles. Run `npm ci` with lifecycle scripts enabled in both packages. From `backend` run `npm run deps:check`, `npm run build`, `npm test -- --runInBand`, `npm run test:e2e`, `npm run test:scripts` and `npm run test:docs`. Run `npm run test:pg-smoke` after the build with `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USERNAME`, `DATABASE_PASSWORD` and `DATABASE_NAME` for a fresh disposable PostgreSQL database. From `frontend` run `npm run typecheck`, `npm run build`, `npm test` and `npm run i18n:check`.

Run `node acceptance/check-compose.mjs` from the repository root. It renders both Compose variants with synthetic inputs, then validates default flags, single ownership, stop grace, capabilities, the persistent data mount and the optional read-only evidence mount. The optional staging overlay is `acceptance/compose.evidence.yml`, composed after the base file. Set `PROXY_NETWORK_EVIDENCE_HOST_FILE` to the existing staging evidence file when using the overlay. Inject deployment secrets through the operator's secret manager and keep rendered environments out of logs and reports.

After building the dashboard, set `OPENWA_ACCEPTANCE_CHROME` to a local Chrome or Chromium executable and run `node acceptance/check-dashboard.mjs` from the root. Set `OPENWA_ACCEPTANCE_SCREENSHOTS` to an existing directory to retain desktop and mobile screenshots. This check serves synthetic responses on loopback and verifies viewport width, keyboard focus, mutation controls and viewer navigation.

## Staging

1. Build and boot the exact images on the intended Linux host with one backend replica. Verify health, mounted paths and permissions, PID 1 reaping, graceful shutdown, and trust requirements for the supervisor and network observer.
2. Test each global engine independently against authorized test accounts. Exercise direct and managed traffic, rejected proxy routes, deterministic allocation, reassignment, deletion, explicit direct restart, and required messaging and group operations. Use independent observations to confirm routing and teardown. Confirm dashboard role and tenant isolation and record sanitized desktop and mobile results.
3. After the operator schedules recovery testing, use copied databases and volumes. Record runtime ownership and storage identity before each crash or restore. Verify fences, quarantines and persistence, then rehearse rollback against the isolated copy.
4. Record host resources, workload and SLOs before ramping each engine from idle through 34, 68, 102 and 136 connected sessions. Simulate 300 application users at agreed request and webhook rates. Measure CPU, cgroup memory and OOM, FD and process count, event-loop lag, DB pressure, queue depth, reconnects, p50/p95/p99 latency, errors and storage. Include an agreed soak and failure scenarios. Stop the ramp on routing or ownership violations, data loss, OOM or exceeded SLOs.

Track pending attempts, operation failures and exhausted pools with the [proxy operations metrics](../proxy-operations-metrics.md). Record the tested image digest, host versions, evidence IDs, results and operator decisions with secrets removed.

## Canary and rollback

After reviewing the applicable gate results, obtain deployment approval and canary a small set of sessions. Verify each feature's prerequisite before advancing from registry to runtime attempts, evidence, allocation and mutations. Expand under operator control only after observing the approved metrics and alerts.

To roll back, halt new starts and mutations first. Use the existing STOP path and verify retirement. Quarantine ambiguous attempts and keep their tracking in place. Preserve auth and application data. Restore the compatible known-good image and configuration. For incompatible database changes, restore a verified consistent backup along with the matching version. Verify health, fenced sessions, access scopes and correct routing before reopening starts.

## Logging acceptance

Run the [logging runbook](../logging/11-realtime-operations-runbook.md) on disposable SQLite and PostgreSQL deployments. Check transaction rollback and replay, duplicate IDs, database switching, normal and forced stops, 24-hour cleanup, archive downloads and rollback to polling. Record API overhead and p95 delivery under representative load. Proposed targets are under 5% API overhead, 250 ms for normal and 100 ms for critical events. Confirm no public socket port and verify shutdown fits the configured grace period.


## Stored session recovery

See the [session recovery runbook](../session-recovery-runbook.md) for stale connection status, Admin review, migration order and deployment checks. External recovery defaults to off.
