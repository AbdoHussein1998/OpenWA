# Plan 04 — Quality, production testing and deployment

Owner: Agent 4 | Branch: `feature/production-acceptance` | Gate: G4. Read [master](00_MASTER_PLAN.md). Start 4.1/4.2/build infrastructure immediately; final live/load/release after G3.

## Scope and baseline

Archives include manifests, lockfiles, Docker Compose, scripts and test configs. Frontend pins Node ^22.22.3; root/backend `.nvmrc` is 22.22.3. Historical source-level harnesses passed but npm DNS, missing dependencies/Docker and Chromium startup prevented full acceptance. Eight existing CSS scope failures were reported. A separate readiness patch supplies env forwarding, fallback localization and accessibility corrections; Agent 0 verifies/merges it first. Production Compose currently declares 8g default backend memory; do not assume enough for 136 Chromium sessions. Benchmark 136 for each global engine selection separately, not mixed. No SDK test requirement, no distributed system. Live test accounts and proxy endpoints must be authorized.

## File scope

| Path (repo-relative) | Responsibility |
|---|---|
| `frontend/src/pages/{AdminAgents,AdminAgentsEnhancements,AdminTeamLeaders,Agent,AgentQrModal,Infrastructure,SessionsSummary,TeamLeader}.css` | Scope selectors based on actual DOM; no blanket rewrite |
| `frontend/src/pages/Proxies.tsx`, `Proxies.css`, `Proxies.test.ts`, `Sessions.tsx`, `Dashboard.tsx`, `TeamLeader.tsx`, `Agent.tsx`, `frontend/src/services/proxyClient.ts`, `frontend/src/components/**`, `frontend/src/i18n/**` | Verify management UX, badge/operation state, accessibility and locale parity; only justified fixes |
| `frontend/src/**/*.test.ts`, `frontend/scripts/**`, `frontend/package.json`, `tsconfig*.json` | Test/build configuration; dependency changes require Agent 0 approval |
| `backend/scripts/**`, `backend/test/**` | Acceptance runner and test fixtures, keep postinstall/native/patch tests; coordinate feature-specific tests with owners |
| `backend/Dockerfile`, `backend/docker-entrypoint.sh`, `backend/charts/**`, `docker-compose.yml`, `docker-compose.dev.yml`, `nginxconfig/**` | Correct build and deployment wiring, resource limits, stop policy and volume mapping; Agent 2/3 specify security requirements |
| `backend/package.json`, `backend/package-lock.json`, root package manifests, env templates | Request controlled modifications through Agent 0 |
| `acceptance/**` (new proposed), `docs/production-acceptance/{architecture,workflow,classes}.md` | Repeatable harnesses, reports, runbook |

Backend application defects go back to primary owner, not patched in parallel. No SDK-only files/tests required; explicitly identify skipped cases. Do not bypass failed security tests, postinstall scripts, browser admission or production feature gates. No secret-bearing reports.

## 4.1 — Build and backend verification

Provision disposable Linux Docker staging with Node 22.22.3 or compatible tested 22.x, npm registry, native dependencies and real SQLite/PostgreSQL. Confirm lockfile installs and postinstall patches (whatsapp-web.js and Baileys), `npm ci`, `npm run deps:check`, `npm run build`, `npm test -- --runInBand`, `npm run test:e2e`, `npm run test:pg-smoke` with configured test DB, script checks. Use exact existing package scripts; only isolate SDK-specific suites with explicit manifest and reasons. Run docs/test lanes; classify unrelated missing doc fixtures separately but fix release-critical checks. Store exit code, version, commit, logs, coverage/failures. Execute actual TypeORM tests from Plan 03. Do not treat transpile checks as semantic builds. Repeat after G3. If npm/Docker unavailable, mark blocked; no fabricated success.

## 4.2 — Frontend fixes and integration

Use locked `npm ci`, `npm run typecheck`, `npm run build`, `npm test`, `npm run i18n:check`. Fix 8 CSS scoping failures via page/portal root selectors and responsive visual tests. Confirm accessible labels and localization placeholders. Test Admin-only proxy navigation, capabilities fail closed, credential fields redacted, assignment capacity display, operation status polling/retry, stale response cancellation, session badges across roles, direct and managed status semantics. Confirm denied non-admin and tenant scopes. UI must not imply connected just because assigned; no raw proxy credentials. Use real staging API, desktop/mobile breakpoints, screenshots and keyboard interaction. Retain compact UI and browser plugin upload/install flow. No per-session engine selector.

## 4.3 — Live engine and proxy acceptance

For each global engine (`whatsapp-web.js`, `baileys`), run isolated deployment with actual supported V3 artifact/library. Test direct sessions, managed proxy success/invalid credentials/unavailable endpoint, reassignment, unassignment, explicit direct Start after proxy deletion, allocation least-used/capacity/tie/concurrency, no changes to existing sessions merely because proxy deployed, delete used proxy disconnects without losing auth, no fallback, retry behavior. Test text, media, contacts/group operations required by actual users and unsupported feature errors. Independently observe network and verify signed evidence binding; only certify tested protocols. Test role/API auth and credential redaction. Repeat Plan 02 negative DNS/bypass tests and real socket/browser teardown. No reliance on synthetic observer alone.

## 4.4 — Crash and backup recovery

Run destructive scenarios only on disposable staging accounts and copied databases/volumes. Kill backend/container at launch reservation/spawn/init/active/retirement, proxy reassignment, deletion reservation/purge/finalization and restore steps. Verify no duplicate runtime/profile access, no stale events, correct quarantines, STOP fences and retained capacity until proof. Test graceful shutdown, restart with existing valid auth, restoration into isolated target for both engine types and encrypted backup rollback. Compare DB counts and audit records. Validate migration upgrades from representative existing DB and rollback by tested consistent backup. Verify unknown identity fails closed. Record recovery times and manual intervention requirements.

## 4.5 — Capacity and load

Measure baseline idle and ramp 34/68/102/136 concurrent sessions for each global engine separately; simulate 300 app users with agreed workload (login/reads/messages/polling/webhooks, realistic rates), use authorized accounts and avoid unsolicited traffic. Synthetic workload is preliminary, not substitute for live connection count. Record CPU, RSS/peak/cgroup memory, OOM, FD/process counts, event loop lag, database pool/locks, queue depth, reconnect rate, latency p50/p95/p99, error rate and disk. Agree target SLOs and host spec before tests. Include warmup, sustained soak (proposed >=24h, operator may adjust), reconnect storm and proxy failure. No OOM, profile collision, incorrect routing or data loss allowed; performance thresholds documented before test. Stop on unsafe load. Benchmark direct/proxied mix within each engine. Report capacity recommendation from measurements, not generic browser RAM assumptions.

## 4.6 — Docker and operations

Validate `docker compose config` privately (redact secret values in artifacts), actual image builds/startup/health, lockfile versions, one backend replica and no shared auth root owner, persistent auth/data volumes and Postgres if selected, UID/permissions, PID 1 reaping, bounded shutdown, trusted containment/network policy. Apply minimal capabilities; never broad privileged mode just to make tests pass. Tune CPU/RAM/FD/shm/stop grace/concurrency based on load and Agent 2 requirements; ensure enough storage and backup capacity. Validate both main/data DB synchronization disabled and no TLS bypass. Verify proxy env forwarding, evidence mounts read-only, secret injection, log redaction, alerts for open attempts/failed jobs/pool pressure, rollback artifacts and runbook. Exclude distributed charts scaling from deployment; enforce one replica.

## 4.7 — Release decision and rollback

Prepare gate matrix with required test IDs and outcomes; all safety-critical tests pass, no unresolved severity-high defect, accepted documented limitations only. Agent 0 reviews gate code and enables registry/runtime/evidence/allocation/mutation in dependency order only after respective proofs; may use staging test profile first. Never enable via env alone if hard gates remain. Deploy canary limited sessions, observe metrics, then expand under operator control. Rollback: stop starts/mutations, retire/quarantine existing runtimes safely, preserve auth/data, restore known compatible image/config and consistent DB snapshot if schema incompatible. Do not simply disable tracking while unresolved attempts exist. Document emergency STOP and incident handling. Actual production change requires operator approval. Publish exact versions, test reports, acceptance signoff, known limits and docs triplet. No certification if staging blocked.

See [architecture](../backend/docs/production-acceptance/architecture.md), [workflow](../backend/docs/production-acceptance/workflow.md), [classes](../backend/docs/production-acceptance/classes.md).
