# OpenWA / AlHakim — Master implementation and agent coordination plan

**Owner:** Agent 0 (architect and integrator)  
**Status:** Planned; no code changes or production certification delivered by this package.  
**Entry point:** This file. Read it before opening any agent plan.

## 1. Baseline and decisions

Baseline: the latest `backend.zip`, `frontend.zip`, `OpenWA.zip` supplied in this conversation. These were inspected for paths, manifests, existing engine factory, registry, adapter lifecycle, runtime, proxy admission and restore policies. They precede the separate `OpenWA_Production_Readiness_Patch.zip` on disk: Agent 0 must verify and apply its `patch/` changes if absent, without overwriting newer user changes. Freeze the actual working repository commit before branching. Do not reconstruct a baseline by blindly applying every historical ZIP. Archive SHA-256 values are recorded in `BASELINE_SHA256.txt`.

| Decision | Requirement |
|---|---|
| Deployment | Single backend instance, Linux Docker, one lifecycle owner |
| Users / sessions | Up to 300 application users; 136 simultaneous WhatsApp sessions |
| Engine selection | Global `ENGINE_TYPE`; exactly one active WhatsApp engine type per application, both built-in choices supported and tested separately |
| Extension | New engine via typed provider, adapter and explicit registration; no generic core branches for each new engine |
| Browser | Keep V3 browser package architecture; browser provider is distinct from WhatsApp engine provider |
| Authentication | Preserve profiles/keys on normal restart, Stop, proxy changes and restore where credentials remain valid |
| Exclusions | Distributed architecture and SDK development/testing; do not delete unrelated SDK functionality or general plugin infrastructure |
| Proxy | Least-used eligible deployed proxy for NEW sessions only; existing bindings remain sticky; no automatic fallback; deleting used proxy disconnects sessions, never deletes them |
| Database | Existing SQLite main database; data database choice unconfirmed (PostgreSQL candidate); test SQLite and PostgreSQL supported paths |
| Storage / proxy protocols | Local persistent volume and HTTP/HTTPS initial certification proposed; verify actual effective auth roots and required protocols before release |
| Still needed | Host CPU/RAM, storage capacity, production DB choice, proxy protocols, fresh vs upgrade deployment, allowable backup downtime |

Engine switch is an application maintenance action, not per-session selection or silent fallback. Existing auth formats are not interchangeable; retain previous namespaces, require explicit operator action and pairing when necessary. No engine download/install UI or additional engine is required in this release. The mock third engine is a test fixture only.

## 2. Plans and execution waves

| Agent | Plan | Branch | Start |
|---|---|---|---|
| 0 | This master plan | `integration/production` | Immediately |
| 1 | [01_ENGINE_ARCHITECTURE.md](01_ENGINE_ARCHITECTURE.md) | `feature/engine-architecture` | Immediately |
| 2 | [02_RUNTIME_AND_NETWORK.md](02_RUNTIME_AND_NETWORK.md) | `feature/runtime-network` | Analysis and fixtures immediately; production implementation after G1 |
| 3 | [03_DATA_AND_RECOVERY.md](03_DATA_AND_RECOVERY.md) | `feature/data-recovery` | Schema work immediately; auth/deletion after G1/G2 |
| 4 | [04_PRODUCTION_ACCEPTANCE.md](04_PRODUCTION_ACCEPTANCE.md) | `feature/production-acceptance` | Build/test infrastructure and frontend immediately |

```mermaid
flowchart TD
    B[Freeze baseline G0] --> E[Agent 1: contracts and engine architecture]
    B --> S[Agent 3: schema analysis]
    B --> Q[Agent 4: build, CSS, staging fixtures]
    B --> R[Agent 2: runtime/network analysis]
    E --> C[G1: contracts reviewed and committed]
    C --> N[Agent 2: supervision and network]
    C --> A[Agent 3: storage contracts and backup]
    S --> A
    N --> T[G2: verified retirement and network enforcement]
    T --> D[Agent 3: interrupted deletion and restore recovery]
    A --> I[G3: integrated implementation]
    D --> I
    Q --> I
    I --> P[Agent 4: live tests and load tests]
    P --> F[G4: release decision by Agent 0]
```

Four workstreams contain 21 phases (7 + 4 + 3 + 7). This fifth plan coordinates them; it does not add redundant implementation phases. Parallelism is conditional: a producer must merge the agreed contract or test fixture before its consumer imports it. Plans 2 and 3 can implement separate internals concurrently after G1; do not assume G2 until real retirement proof exists. All final acceptance follows G3. Agent 4 can run builds on intermediate integration commits early.

## 3. File ownership (exclusive by default)

Paths are relative to the complete project root. `/**` means descendants, not blanket authority to rewrite everything. Exact shared-file ownership below overrides all broader paths. Tests adjacent to owned files follow their owner. Agent 0 can delegate a narrowly bounded patch in writing, but the owner integrates it. New files must be registered in the scope ledger before creation.

| Scope | Primary writer | Rule |
|---|---|---|
| `backend/src/engine/interfaces/**`, `engine/builtin/**`, factory, module, registry, capability matrix, new provider catalog | 1 | Agent 2/3 propose contract changes; agent 1 integrates |
| `backend/src/engine/adapters/**` | 2 for network/runtime internals; 1 for adapter public shape and lifecycle delegation | Freeze exact edit hunks; Agent 1 finishes public adapter edits at G1 then hands off affected files to 2; Agent 3 requests auth-store changes through 2 during overlap |
| `backend/src/modules/session/session-engine-lifecycle.service.ts`, `session-engine-controls.ts`, `session-engine-event-wiring.ts`, `session.module.ts`, `session.service.ts`, `session-ownership.service.ts`, `strict-session-lease.ts` | 1 | 2 and 3 submit integration requests; lifecycle remains one owner |
| `backend/src/engine/browser/**`, `engine/network/**`, `modules/proxy/**` except entities/schema and explicit gate files below | 2 | Retain V3 install/switch/security behavior; no broad plugin rewrite |
| `backend/src/modules/session/session-crash-recovery.ts` | 2 | 1 integrates startup invocation; 3 consumes proof |
| `backend/src/modules/session/durable-session-deletion.ts`, `session-deletion-reservation.ts`, `modules/infra/proxy-backup*`, `modules/infra/proxy-restore*`, `database/**`, session/proxy entities | 3 | All migration timestamps and schemas assigned here; 2 requests runtime columns |
| `backend/src/modules/infra/infra-data.*`, `export-tables.ts`, `table-importers.ts`, `migration-tables.types.ts` | 3 | Preserve existing online gates and import behavior unless approved |
| `backend/src/core/plugins/**` | 1 only engine registration integration | General feature plugin sandbox/loader semantics out of scope |
| `frontend/**`, root compose/config, backend Dockerfile, entrypoint, deployment charts, acceptance tooling | 4 | 2/3 provide exact containment/storage requirements |
| `backend/src/config/env.validation.ts`, `feature-flags.ts`, `configuration.ts`, `backend/.env.example`, root env templates, `backend/src/modules/proxy/proxy-feature-gate.ts` | 0 | 4 integrates deployment mapping through 0; no independent release gate edits |
| Backend package manifests/lockfile, migration ledger changes, API contract changes | 0 approval; designated owner executes | No unapproved dependency/version bumps |
| `docs/implementation-coordination/**`, plan files, progress ledger | 0 | Each agent owns its matching documentation folder; do not overwrite `backend/docs/logging/` |

Agent 0 owns conflict resolution. If a change crosses boundaries, write a change request with path, symbols, reason, contract impact, test and owner. Do not open a second competing orchestrator, factory or runtime ledger. A shared contract change invalidates dependent tests until re-run.

## 4. Git/worktree protocol

Freeze and hash baseline, commit accepted readiness corrections, and create one integration branch. Example from the clean project root (adjust paths for your Git layout):

```bash
git status --short
git switch -c integration/production
git worktree add -b feature/engine-architecture ../openwa-engine HEAD
git worktree add -b feature/runtime-network ../openwa-network HEAD
git worktree add -b feature/data-recovery ../openwa-data HEAD
git worktree add -b feature/production-acceptance ../openwa-quality HEAD
```

If backend/frontend are separate repos, use the same branch naming in each repo and record their commit pair; never assume they share a .git root. Commit coherent phases; no force-push or destructive reset; no checking in tokens, auth storage, databases, runtime logs or real credentials. Merge via reviewed PRs or controlled cherry-picks, then rebase consumers on approved integration commits. Keep a clean working tree before applying patches.

## 5. Gates and definition of done

| Gate | Evidence | Approver |
|---|---|---|
| G0 Baseline | commit IDs, archive/patch coverage, package lock, test environment, ownership list, unresolved decisions | 0 |
| G1 Contracts | typed provider/catalog, global selection, lifecycle/network/storage contracts and mock provider contract tests; shared paths handed off | 0 + 1 + 2 + 3 |
| G2 Runtime | trusted containment and retirement incl crash cases; network enforcement and measured per-engine/protocol results; no unverified direct fallback | 0 + 2 |
| G3 Integration | schema chain, restore and delete recovery, provider integration, frontend/build fixes, regression suite green except explicitly approved exclusions | 0 + all agents |
| G4 Release | actual Docker builds, real engine canaries, recovery and load tests, deploy/rollback evidence; release flags authorized | 0 + operator |

Current gates are **not passed**. Existing source harness results are useful but cannot substitute for TypeORM, native dependency, live WhatsApp or OS-network tests. Current proxy boot validation hard-rejects true allocation, mutation and evidence flags; `ProxyFeatureGate.requireMutations()` unconditionally rejects. Agent 0 must replace temporary refusal with proven prerequisites only at release, not merely flip env values. Keep all five `PROXY_*_ENABLED` flags false in production until corresponding gates are accepted. Use an explicit staging-only admission path for real canaries, reviewed before use. Never sign fabricated evidence. Keep database synchronization false for both DBs and SQL logging off for managed secrets.

No complete test result may be claimed without commands, exit code, target commit, exact engine/artifact versions, environment and retained output. Record pass/fail/skipped/blocked independently. A mock, parser or transpilation test is not end-to-end proof. Missing dependency or infrastructure = blocked. SDK-only exclusions must be explicit; do not skip unrelated tests by broad wildcard.

## 6. Documentation contract (mandatory deliverable per agent)

Each of the five plans has a documentation triplet under `docs/` in this archive. The four technical triplets are initial baseline/target specifications, not claims that new classes exist. Merge into the project-level docs tree; if project policy uses `backend/docs`, Agent 0 selects the canonical location once and adjusts links. Do not create duplicate doc trees. In each completed PR update the three docs for touched modules:

- `architecture.md`: actual module boundaries, dependencies, invariants, design tradeoffs, data/storage contracts and extension points.
- `workflow.md`: sequence/state diagrams, API/worker entrypoints, transactions, normal/error/retry/recovery/shutdown flows and runbook.
- `classes.md`: actual file paths, classes/functions, methods, inputs/outputs, ownership, errors, lifetimes, tests and how to extend. Functions are documented even when not classes.

Replace proposed names with final source symbols. Remove obsolete references. Keep architecture diagrams consistent with code. Each file must state baseline commit and implementation commit/revision; document changed behavior and known limitations. No credentials in examples. The docs directory names are stable; use subheadings for submodules, and split to additional triplets only when approved. See [coordination architecture](docs/implementation-coordination/architecture.md), [workflow](docs/implementation-coordination/workflow.md), [roles](docs/implementation-coordination/classes.md).

## 7. Progress ledger (update on every merge)

| Workstream | Phases | Status | Commit / evidence | Blocking dependencies |
|---|---|---|---|---|
| Architecture | 1.1–1.7 | IMPLEMENTED, ACCEPTANCE OPEN | `170fa1cb32bf7848830906b7a644992003bc3e3d`, [Plan 01 evidence](#plan-01-evidence) | Missing readiness archive and current inventory fixture. Baseline regression failures. |
| Runtime/network | 2.1–2.4 | OPERATOR ACCEPTED, G2 UNVERIFIED | `fcacd5042fe7ddd2f84da1212b8aa9c6b33252dd`, [Plan 02 evidence](#plan-02-evidence) | Operator will run the full Linux tests. Cross-process retirement proof remains open. |
| Data/recovery | 3.1–3.3 | SCHEMA AND BACKUP PILOT DELIVERED, G3 OPEN | `92ff81155051e3f008602a586da3820166394f89`, [Plan 03 evidence](#plan-03-evidence) | Chromium auth restore, live reconnect, and G2-dependent deletion recovery. |
| Production | 4.1–4.7 | NOT STARTED | — | G0 for early work; G3 final |

Per phase: record changed/new/deleted files, contract versions, migration IDs, commands and evidence, decisions, blockers, rollback impact, documentation updates and next action. Agent 0 maintains this ledger. Start by issuing Plan 01 to Agent 1, Plan 02 analysis-only to Agent 2, Plan 03 schema phase to Agent 3, and Plan 04 early build/frontend tasks to Agent 4.

### Plan 01 evidence

The user requested sequential implementation with approval before each subsequent plan. Plan 01 is on `feature/engine-architecture`, based on `803f7f66865123f2622bab28750f212ef8adddef` from `new-style`. The implementation revision is `engine-provider-v1`. The file manifest is available with `git show --name-status --format= 170fa1cb`. No migrations were added.

| Phase | Result |
| --- | --- |
| 1.1 | Provider, route, retirement and auth reservation contracts added. The catalog validates registration and global selection at bootstrap. |
| 1.2 | Existing built-in plugins supply adapter creation, feature metadata and read-only runtime identity. A third provider is exercised through Nest DI. |
| 1.3 | The factory delegates through the catalog and exits on unavailable selection. Auth cleanup checks registered namespaces, including the inactive provider's persisted config and historical managed browser namespaces. |
| 1.4 | The existing lifecycle owner and registry retain ordering, quarantine and durable fences. The lifecycle verifies exact local retirement before committing or forgetting a tracked handle. |
| 1.5 | Both adapters expose the local retirement port. Cross-process recovery and OS-level exclusive ownership still require runtime containment evidence. |
| 1.6 | Removed the factory's concrete adapter fallback and the lifecycle's concrete retirement type checks. Kept the browser subsystem and plugin loader entry point. |
| 1.7 | Backend build, focused contracts and lifecycle tests passed. Broader acceptance remains open. Source documentation is under [backend/docs/engine](../backend/docs/engine/architecture.md). |

The tracked baseline and installed lockfile were used. The matching readiness patch, checksum ledger and standalone frontend archive were unavailable. The adjacent archive hashes were measured as follows.

| Archive | SHA-256 |
| --- | --- |
| `backend.zip` | `B7956B7F7572439093CC07DE9EE52F540D80152F128C1A0ACA4ED099EEFE7C99` |
| `OpenWA.zip` | `34A1AD96EF9A4E249EA734A21A2C5AD72C6384F87399686619D31B3541D1294E` |

The Windows test host used Node 24.21.0, npm 12.0.2, whatsapp-web.js 1.34.8, Baileys 7.0.0-rc14 and TypeORM 1.1.3. The installed SQLite native binding loaded. The Docker Linux daemon was unavailable. The broad Windows lane did not exercise a live WhatsApp account, installed browser artifact or external proxy.

Commands below run from `backend`. The Jest commands also used `--json --outputFile=<local result file>`. Detailed output lives under `%TEMP%\openwa-plan01-*.log` and `%TEMP%\openwa-plan01-*.json`.

| Command | Result |
| --- | --- |
| `npm run build` | Exit 0 on `170fa1cb`. Baseline exited 1 on a NodeNext import in the offline backup CLI. The implementation fixes the CLI's CommonJS module loading. |
| `node node_modules/jest/bin/jest.js --testPathIgnorePatterns='/node_modules/' --runTestsByPath src/engine/engine.factory.spec.ts src/engine/engine-registry.service.spec.ts src/engine/engine-parity.spec.ts src/engine/builtin/whatsapp-web-js/index.spec.ts src/engine/builtin/baileys/index.spec.ts src/config/env.validation.spec.ts src/modules/proxy/proxy-allocation.integration.spec.ts --runInBand --silent` | Exit 0 on `170fa1cb`. 219 passed in 7 suites. See `final` logs. |
| `node node_modules/jest/bin/jest.js --runTestsByPath src/modules/session/session.service.spec.ts --testNamePattern='captures and fences\|retire\|race\|logout\|delete\|start\|stale' --runInBand --silent` | Exit 0 on the Plan 01 lifecycle implementation. 139 passed, 203 filtered out. See `session-retirement` logs. |
| `node node_modules/jest/bin/jest.js --testPathIgnorePatterns='/node_modules/\|browser-v3-upload-spool\.spec\.ts$' --testPathPatterns='src/(engine\|modules/(session\|proxy\|infra)\|config/env.validation)' --runInBand --silent` | Exit 1 on both revisions. `170fa1cb` had 3,522 passing and 152 failing tests. Baseline `803f7f66` had 3,524 passing and 156 failing tests. All 152 implementation failures matched failing baseline test names and paths. The full initial run aborted on an unhandled stream error in `browser-v3-upload-spool.spec.ts`, so the comparison excluded that one file. See `baseline-matched` and `final-broad` logs. |

Inventory parity reported 9 failures because `backend/docs/29-engine-capability-matrix.md` is missing in both checkouts. The archived copy describes earlier library releases. The remaining broad failures include Windows symlink restrictions and existing browser, session, and infra regressions.

Rollback can use the prior deployed artifact and existing credential roots. Provider configuration and schema remain compatible. G1 acceptance awaits resolution or explicit disposition of the baseline failures and missing evidence. Plan 02 requires the user's approval to start.

### Plan 02 evidence

The user approved moving to Plan 02 after the Plan 01 implementation update. Work continued from `98121281` on `feature/runtime-network`, using the Plan 01 provider and retirement ports. The implementation revision is `runtime-network-v2`. The file manifest is available with `git show --name-status --format= fcacd504`. There are no schema migrations. See the [runtime and network documentation](../backend/docs/runtime-network/architecture.md).

| Phase | Shipped | Open for acceptance |
| --- | --- | --- |
| 2.1 | Single in-flight supervisor registration, boot and PID namespace in Linux process identity, remaining OS-session worker check, and a retirement fence for ambiguous Baileys socket construction. | Dedicated native V3 containment and a trusted attempt-bound proof consumed by DB crash recovery. The host preflight blocked execution of the privileged fixtures. |
| 2.2 | Explicit Chromium routes remove ambient proxy variables from the child environment and reserve relevant routing switches. Installed managed CDP still refuses proxied launch. | Verified per-session network enforcement for Chromium and V3. Chromium flags alone cannot provide egress isolation. |
| 2.3 | Baileys builds a Node proxy agent and a separate Fetch dispatcher from one route. The dispatcher closes with its socket. Proxied standalone inbound media remains gated, URL media ingestion is refused, and generated previews are skipped. | Live text and full media/retry coverage with real WhatsApp traffic. SOCKS4 has no supported Fetch transport and now refuses socket creation. |
| 2.4 | Signed v2 evidence requires a pinned observer, checked route traffic counters, checked negative controls, and exact deployment/runtime/route matching. The release gate stays disabled. | An independent staging observer and authenticated host canaries for both engines. HTTP and HTTPS are the only evidence candidates in this revision. |

The Windows lane used Node 24.21.0. WSL Ubuntu used the checksum-verified Linux Node 22.22.3 release on kernel 6.18.58.1. Both used Baileys 7.0.0-rc14, whatsapp-web.js 1.34.8, and Undici 8.12.4 from the checkout's installed dependencies. Native Linux tests used the existing source fixtures. No real browser artifact or WhatsApp credentials were used in any run.

Jest ran from `backend` with `node node_modules/jest/bin/jest.js --runInBand --silent --runTestsByPath` and the paths below. Logs are retained as `%TEMP%\openwa-plan02-*.log`.

| Check | Paths or command | Result |
| --- | --- | --- |
| Windows build | `npm run build` | Exit 0. |
| Windows focused | `src/engine/network/baileys-fetch-dispatcher.spec.ts`, `src/engine/network/effective-network-config.spec.ts`, `src/engine/browser/browser-p4-runtime-supervisor.spec.ts`, `src/engine/browser/browser-p5-runtime-coordinator.spec.ts`, `src/engine/browser/runtime/browser-i3-managed-runtime.spec.ts`, `src/engine/adapters/baileys.adapter.spec.ts`, `src/modules/proxy/proxy-network-evidence.spec.ts`, `src/modules/proxy/proxy-allocation.integration.spec.ts`, `src/config/env.validation.spec.ts` | Exit 0. 470 passed, 1 Linux-only check skipped. |
| WSL focused | The two engine network specs, P4 and P5 browser specs, I3 managed runtime spec, and proxy network evidence spec from the Windows list. | Exit 0. 57 passed, including real Linux process and CDP fixture checks and authenticated loopback CONNECT. |
| WSL native contracts | `src/engine/browser/runtime/browser-native-v3-launch-lifecycle.spec.ts`, `src/engine/browser/runtime/browser-native-v3-attempt.spec.ts`, `src/engine/browser/runtime/browser-native-private-cdp-transport.spec.ts` | Exit 0. 19 passed. This covers contract and private transport fixtures. |
| Windows proxy transitions | `src/modules/proxy/proxy-deletion.integration.spec.ts`, `src/modules/proxy/proxy-reconfiguration.integration.spec.ts`, `src/modules/proxy/proxy-registry.integration.spec.ts` | Exit 0. 24 passed. |
| Linux host preflight | `bash phase4-host-preflight.sh --inspect` from `src/engine/browser/platform/native-supervisor` | Exit 1. Missing dedicated cgroup parent, supervisor identity, child UID/GID, and Go. Docker Desktop's Linux daemon was unavailable. |

Rollback can use the prior deployment and its credential roots. Evidence signed for v1 cannot approve the v2 transport. Keep all production proxy flags disabled until the applicable gates pass. The operator accepted Plan 02 as a workstream and authorized Plan 03 while retaining the full Linux tests. Retirement-dependent work still requires G2 proof.

### Plan 03 evidence

Plan 03 is on `feature/data-recovery` from `e47922de`. The implementation revision is `data-recovery-v3`. The file manifest is available with `git show --name-status --format= 92ff8115`. No existing migration or drift fixture was edited and no migration ID was added. See the [data recovery workflow](../backend/docs/data-recovery/workflow.md).

| Phase | Result |
| --- | --- |
| 3.1 | Main SQLite defaults to migrations, and production rejects synchronization. Both SQLite chains and the PostgreSQL boot chain ran with real drivers. Fixture upgrades retained existing records and constraint checks. The PostgreSQL v2 backup now reads the catalog and leaves the generated search column to PostgreSQL. |
| 3.2 | Linux Baileys and SQLite/SQLite detached restore pilot. A versioned encrypted capsule binds the account, provider version, migration ledgers, and auth file checksums. Separate sealed proxy credentials bind their exact route and revision and can be reprovisioned under a new keyring. Full Chromium auth, authenticated PostgreSQL capsules, and live pairing-free reconnect remain open. |
| 3.3 | Existing permanent-deletion reservations and fail-closed foreign-runtime fences passed focused tests. Automatic adoption of interrupted deletion awaits trusted retirement and storage identity. |

The historical SQLite dry-run snapshots reported two failures both before and after the implementation. Observed differences include legacy date declarations, boolean default representation, and anonymous versus generated constraint names. The SQLite upgrade and proxy catalog checks exercised the physical constraints. The PostgreSQL baseline dry-run schema builder failed when it looked for TypeORM metadata for the migration-owned `body_ts` column. The backup now bypasses that dependency and the real PostgreSQL fixture confirms that imported text is indexed through the generated column.

The Windows lane used Node 24.21.0 and better-sqlite3 13.2.0. The Linux lanes used Node 22.22.3 in WSL with a disposable PostgreSQL 16.15 server bound to a private Unix socket. The PostgreSQL test binary archive's SHA-256 is `653ABC065C682B85D3DA50168FB95DC524BD85426CDEC9CE3695A550EF431DF2`. It was sourced from the [Zonky project](https://github.com/zonkyio/embedded-postgres-binaries). Logs are retained as `%TEMP%\openwa-plan03-*.log`.

| Check from `backend` | Result |
| --- | --- |
| `npm run build` | Exit 0. |
| `node node_modules/jest/bin/jest.js --runInBand --silent --runTestsByPath src/config/configuration.spec.ts src/config/env.validation.spec.ts src/database/authenticated-backup-file.spec.ts src/database/proxy-schema-audit.spec.ts src/database/sqlite-schema-upgrade.spec.ts src/database/baileys-auth-backup.integration.spec.ts src/modules/infra/proxy-backup-v2.integration.spec.ts` | Exit 0. 80 passed and 2 Linux-only checks skipped in Windows. Both SQLite upgrade cases also passed individually. |
| `node node_modules/jest/bin/jest.js --config test/jest-e2e.json --runInBand --silent --runTestsByPath test/sqlite-chain-boot.e2e-spec.ts` | Exit 0. 3 passed against fresh SQLite data and main files. |
| `node node_modules/jest/bin/jest.js --runInBand --silent --runTestsByPath src/database/migrations/__tests__/managed-proxy-foundation.pg.spec.ts src/database/migrations/__tests__/pg-boot-migrations.pg.spec.ts src/modules/infra/proxy-backup-v2.pg.spec.ts` | Exit 0. 3 passed against PostgreSQL 16.15. |
| `node node_modules/jest/bin/jest.js --runInBand --silent --runTestsByPath src/database/authenticated-backup-file.spec.ts src/engine/builtin/baileys/baileys-auth-snapshot.spec.ts src/database/baileys-auth-backup.integration.spec.ts` | Exit 0 across two Linux runs. 5 passed, including full detached main/data/auth staging and rejection of an incompatible manifest. |
| Linux compiled CLI smoke with synthetic SQLite data, auth files and proxy credentials | Exit 0 for the four documented commands in order. Verified restored STOP, byte-identical auth, and successful sealed proxy reprovisioning. See `cli-smoke` logs. |
| `node node_modules/jest/bin/jest.js --runInBand --silent --runTestsByPath src/modules/proxy/session-runtime-attempt.integration.spec.ts --testNamePattern='locally owned idle tracked deletion\|expired foreign owners'` | Exit 0. 2 passed and 7 filtered out. |
| `node node_modules/jest/bin/jest.js --testPathIgnorePatterns='/node_modules/' --runInBand --silent --runTestsByPath src/database/migrations/__tests__/migration-drift.spec.ts` | Exit 1. The two historical snapshot mismatches also reproduced on the baseline. |

Keep restored directories detached until reviewed storage and runtime activation. The original source remains the rollback point. The operator approved starting Plan 04 and deferred testing the remaining recovery case. G3 staging verification remains open.

### Plan 04 evidence

The local implementation is `ed1aacd2` and `c83efdb5` on `feature/production-acceptance`, based on `30d9795a`. File manifests are available with `git show --name-status --format= ed1aacd2 c83efdb5`. No dependency pins or migration IDs changed. See the [acceptance gates](../backend/docs/production-acceptance/architecture.md) and [operator workflow](../backend/docs/production-acceptance/workflow.md).

| Gate | Outcome |
| --- | --- |
| G4-BUILD | Partial. Both builds and focused database and backend checks passed. Clean backend installation on the pinned Windows Node version and broad backend lanes remain open. The operator retained the full Linux pass. |
| G4-UX | Local checks passed. Scoped eight stylesheets, named the upload and template controls, pinned existing exact English fallbacks, and added regressions for polling cancellation and read-only retries. The built bundle passed Chromium admin and viewer checks against a loopback fixture. Live staging tenant and API verification remains open. |
| G4-LIVE | Pending authorized accounts, staged endpoints, and trusted containment and network observation for both engines. |
| G4-RECOVERY | Operator deferred the outstanding recovery test. G3 staging evidence remains open. |
| G4-LOAD | Pending a measured staging host, signed-off workload and agreed SLOs. No capacity result for 136 connected sessions or 300 app users. |
| G4-DEPLOY | Both Compose renders passed with disabled feature flags, migrations and an optional read-only evidence mount. The local Docker Linux daemon was unavailable for image or container checks. |
| G4-RELEASE | Open pending verification, canary and operator approval. |

Frontend verification used Node 22.22.3 and backend verification used the installed Windows Node 24.21.0 and SQLite binding unless otherwise stated. The PostgreSQL smoke used Node 22.22.3 and PostgreSQL 16.15 in WSL on a private socket. Logs and local fixture screenshots are under `%TEMP%\openwa-plan04-*`. The evidence contains no live session or staging account data. SDK-specific acceptance was outside the plan scope.

| Command or lane | Observed result |
| --- | --- |
| Frontend `npm ci` in an isolated directory | Exit 0 with the checked-in lockfile and lifecycle enabled. |
| Frontend `npm run typecheck`, `npm run build`, `npm test` and `npm run i18n:check` | Exit 0. All 452 tests passed. Existing locale fallback warnings remain visible. |
| `node acceptance/check-dashboard.mjs` | Exit 0. Chrome passed admin checks at 1440 × 900 and 390 × 844, and viewer access at 390 × 844. See the temporary screenshots. |
| `node acceptance/check-compose.mjs` | Exit 0. Production and development Compose renders passed base and evidence overlay checks. |
| Backend isolated `npm ci` on Windows Node 22.22.3 | Exit 1. better-sqlite3 fell back to node-gyp and no compatible Visual Studio C++ build toolchain was available. |
| Backend `npm run postinstall`, `npm run deps:check`, `npm run build` and `npm run test:scripts` | Exit 0 on the installed Windows runtime. Postinstall restored the WhatsApp Web bridge patch and verified the Baileys patches. 139 script tests passed. |
| Backend focused Jest checks | Exit 0. 124 tests across Compose parity, env precedence, env validation, proxy registry and proxy allocation passed. |
| Backend SQLite e2e boot and `npm run test:pg-smoke` | Exit 0. Three SQLite migration chain checks passed. PostgreSQL applied all 42 data migrations, and all generated UUID primary keys had database defaults. The smoke command now uses the production migration loader and excludes the two additional intentionally app-supplied IDs. |
| Backend `npm test -- --runInBand --silent` | Exit 1. Multiple backend failures preceded the upload-spool unhandled client-abort error, so the lane did not produce a complete count. |
| Backend `npm run test:e2e -- --silent` | Exit 1. Migrated schema boot, suite-specific SQLite files, and current API key provisioning restored test execution. 16 suites passed and 7 failed. 168 tests passed, 13 failed and three were marked todo. Remaining failures cover queue module loading, webhook delivery and replay, session forwarding and teardown, scoped stats and infrastructure export. |
| Backend `npm run test:docs -- --runInBand` | Exit 1. 242 tests passed and 43 failed, including missing documentation and CI fixtures and historical migration drift. |

The source changes require no data conversion. Use the recorded rollback workflow for a staging or production rollback, and preserve tracking when retirement is unresolved.
