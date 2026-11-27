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
| Architecture | 1.1–1.7 | NOT STARTED | — | G0 |
| Runtime/network | 2.1–2.4 | NOT STARTED | — | G1 (implementation) |
| Data/recovery | 3.1–3.3 | NOT STARTED | — | G1/G2 for recovery |
| Production | 4.1–4.7 | NOT STARTED | — | G0 for early work; G3 final |

Per phase: record changed/new/deleted files, contract versions, migration IDs, commands and evidence, decisions, blockers, rollback impact, documentation updates and next action. Agent 0 maintains this ledger. Start by issuing Plan 01 to Agent 1, Plan 02 analysis-only to Agent 2, Plan 03 schema phase to Agent 3, and Plan 04 early build/frontend tasks to Agent 4.
