# Plan 01 — WhatsApp engine architecture refactoring

Owner: Agent 1 | Branch: `feature/engine-architecture` | Gate: G1 contracts, then G3 implementation. Read [master](00_MASTER_PLAN.md) first.

## Objective and baseline

`EngineFactory` currently constructs `WhatsAppWebJsPlugin` and `BaileysPlugin`, controls selection/registration and implements auth purge and allocation runtime identity. `SessionEngineLifecycle` already coordinates lifecycle but branches on concrete adapters for retirement. `EngineRegistry` already protects live identity and retains quarantined handles. `IWhatsAppEngine` is composed of engine-neutral capability contracts. Extend these rather than invent another runtime framework. One global `ENGINE_TYPE` remains; do not introduce session-level engine IDs or an engine switching UI. Existing sessions and API behavior must survive refactoring. Preserve compatibility with the feature plugin loader and V3 browser subsystem.

## File scope

All paths relative to repo root; existing paths below unless marked proposed. Tests near files belong to scope. Exact ownership in master overrides these paths.

| Path | Intended change |
|---|---|
| `backend/src/engine/interfaces/whatsapp-engine.interface.ts` | Preserve neutral operations; narrow lifecycle/provider contracts |
| `backend/src/engine/interfaces/engine-provider.interface.ts` (new proposed), `engine-runtime.interface.ts`, `engine-auth-storage.interface.ts` | Provider, retirement, recovery, storage and network admission interfaces |
| `backend/src/engine/builtin/whatsapp-web-js/index.ts`, `backend/src/engine/builtin/baileys/index.ts` and manifests | Concrete providers; wrap/adapt existing plugin classes, no duplicate adapters |
| `backend/src/engine/engine.factory.ts`, `engine.module.ts`, `engine-capability-matrix.ts`, `engine-registry.service.ts`, `index.ts` | Catalog via DI, selection, narrow factory, capability projection, registry identity |
| `backend/src/engine/engine-provider-catalog.service.ts` (new proposed) | Validate unique IDs, expose explicit registration |
| `backend/src/engine/adapters/whatsapp-web-js.adapter.ts`, `baileys.adapter.ts` | Provider-facing lifecycle hooks only; hand off to Agent 2 at G1 |
| `backend/src/core/plugins/plugin.interfaces.ts`, `plugin-loader.service.ts` | Only built-in registration bridge if required; no sandbox changes |
| `backend/src/modules/session/session-engine-lifecycle.service.ts`, `session-engine-controls.ts`, `session-engine-event-wiring.ts`, `session-engine-leaf-events.ts`, `session.module.ts`, `session.service.ts`, `session-ownership.service.ts`, `strict-session-lease.ts` | Single lifecycle owner; delegate provider-specific operations; preserve durable fences |
| `backend/src/engine/engine.factory.spec.ts`, `engine-registry.service.spec.ts`, `engine-parity.spec.ts`, `engine-inventory-parity.spec.ts`, `backend/src/modules/session/*spec.ts` | Regression and mock third provider contract tests |
| `backend/src/config/{env.validation,configuration}.ts`, `backend/src/modules/proxy/proxy-allocation-context.service.ts` | Shared: request patches from Agents 0/2, do not independently edit |
| `docs/engine/{architecture,workflow,classes}.md` | Required final source-aligned docs |

Out of scope: runtime OS implementation, media transport, DB migrations, auth backup content, proxy policy changes, SDKs and frontend redesign. No mass directory move. Keep existing exported names where downstream consumers depend on them.

## 1.1 — Contracts and baseline

Inventory actual adapter operations, events, feature matrix and all factory/registry/lifecycle consumers. Trace startup, explicit Start, QR, reconnect, Stop, Logout, delete and browser switch. Record current API error shapes and neutral IDs. Design provider interface with stable ID, create, capabilities, runtime descriptor, retirement/recovery and auth storage ports. Define exact `EffectiveNetworkConfig` input and reservation ownership. Use discriminated outcomes (verified/not verified/unsupported); unsupported operations fail explicitly. No fake verification. TypeScript interfaces erase at runtime; validate provider IDs/required capabilities in catalog and at bootstrap. Freeze contract revision and representative tests with Agents 2/3. Preserve default engine if intentionally configured; invalid explicit selection must fail closed, not silently fall back.

## 1.2 — Providers and adapters

Adapt `WhatsAppWebJsPlugin` and `BaileysPlugin` into DI-registered provider classes (or typed wrappers if plugin loader compatibility requires). Keep engine-specific message/group/contact/event helpers. Move engine library identity and browser selection to provider; do not launch during capability or identity reads. Expose typed lifecycle and storage ports; unimplemented recovery returns unverified. Document plugin lifecycle and engine adapter lifecycle as separate. Add mock third provider with minimal capabilities and no real network. Tests: registration, unsupported operation, provider-specific config validation and duplicate IDs.

## 1.3 — Catalog and factory

Nest provider array/token registered explicitly in composition root. Catalog lookup by global ID; factory constructs using selected provider only. Separate credential cleanup from creation; move to storage delegation across registered/historical namespaces. Preserve existing compatibility facade until all callers migrate. Route allocation identity via provider descriptor; keep current evidence admission unchanged pending Plan 02. Startup validates selected provider before sessions run. Ensure list/capability endpoint returns safe metadata only. Tests: adding mock provider needs registration, not core changes; invalid ID refuses, no fallback, no credential leakage.

## 1.4 — One orchestrator

Evolve `SessionEngineLifecycle` into orchestrator (rename only after dependency review; existing name acceptable). It coordinates DB intent/lease, route resolve, attempt reserve, create, event wiring, initialization, registry publish and state projection. Keep `SessionService` business façade. Preserve `EngineRegistry` singleton, local serialization, generations, claim token and quarantine; no distributed consensus. Stop cancels reconnect and stale callbacks, retires exact handle, records proof before release. A launch error may leave resources: retain attempt until proof. Register initializing state before awaits. Bounded shutdown and exclusive single-instance startup. Tests: simultaneous start, start/stop/delete race, timeouts, stale callbacks, init failure, logout, repeated stop, replacement lineage and retained quarantined handles.

## 1.5 — Provider-specific lifecycle/network/storage ports

Replace adapter `instanceof` retirement branching by provider/instance runtime handle methods. Explicit `retire`, `recover` and proof results bind attempt ID, generation, provider and containment identity. Storage port resolves canonical roots, locks, enumerates snapshots, restores and purges; Plan 03 implements durable procedures, Plan 02 supplies runtime retirement and network policy. No proof from local registry absence. Do not erase stored namespace history on global engine switch. G1 requires real interfaces, integration seams and consumer contract tests; concrete runtime/network/storage acceptance belongs to later plans.

## 1.6 — Remove hardcoded dependencies and verified dead code

Search imports, DI tokens, runtime registration, feature checks, env defaults, manifests, dynamic loading and test fixtures. Replace engine-specific core branching with capability/descriptor checks; do not remove intentional engine-specific internals. Preserve browser V3 readiness and general plugin interfaces. Delete only after references and tests confirm redundancy; list removed symbols and replacement. No behavior changes hidden under cleanup.

## 1.7 — Regression and G1/G3 delivery

Run engine/session/proxy regressions, engine inventory parity and contract tests under real Nest DI. Compile backend. Test both global selections independently and mock third engine. Reconcile all downstream callers, including infra/browser switch, network evidence and auth cleanup. Verify existing HTTP DTO/event shapes and no per-session selection. Update docs triplet with actual symbols. Freeze G1 before agents consume contracts; if full integration deferred, clearly identify scaffolding/unsupported outcomes. At G3 no duplicate orchestrator, no factory concrete provider imports except composition root, no core `instanceof` engine branches for lifecycle. Submit changed-files manifest, test commands/results, dependency requests and reviewed commit.

Docs are in [architecture](../backend/docs/engine/architecture.md), [workflow](../backend/docs/engine/workflow.md), and [classes](../backend/docs/engine/classes.md).
