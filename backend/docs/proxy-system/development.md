# Development handoff and acceptance tests

[Overview](README.md) · [Buttons and API](buttons-and-api.md) · [Runtime and persistence](runtime.md)

The proposed work below is a development plan. Public session mutations remain disabled. No flags, permissions or runtime settings were changed for this audit.

## Single-session acceptance case

Use a disposable environment with a known engine build, an authorized test account, one controlled proxy and an independent exit observer. The first milestone is one existing stopped session with preserve, followed by explicit start. This separates a successful database change from a successful network transition.

1. An authorized admin adds proxy A. Confirm SAVED, assignedCount 0, no test history, credential fields absent from responses, cache and logs.
2. Test A. Confirm the expected exit IP and timestamp. Break credentials or availability deliberately in the test environment. Verify a safe diagnostic and no assignment. Restore the configuration and retest.
3. Deploy A with capacity one. Confirm DEPLOYED and freeCount 1. Prove deploy alone opened no WhatsApp connection.
4. Request assignment to stopped session S with preserve. In today's build assert the disabled control and API rejection. In the future admitted test lane expect an operation ID, one job, binding A, freeCount 0 and no start. Repeat the same command with the same key. Assert one operation, one job and one consumed slot.
5. After verified completion start S. Correlate the session ID, generation, route version, runtime attempt and observer results. Verify only expected proxied traffic, including media and reconnect. Preserve the existing session identity and authentication.
6. Stop A's availability. Verify the managed session fails safely without a direct connection. Restore A and verify recovery under the original assignment. A proxy outage must not silently become unassignment.
7. Reassign running S to verified proxy B. Require proof the prior attempt retired, one current replacement and observed B traffic. Check A and B capacity separately. Verify deliberate unassignment and STOP-only deletion as distinct actions.

**Exit condition:** An admin can distinguish saved configuration, successful probe, desired binding, applied route and failed or pending reconciliation. A changed badge or HTTP 202 alone is insufficient.

## Original audit findings

See [22 December implementation notes](eligibility-and-workflow.md) for the current behavior. The following table records the original gaps.

| Priority | Finding and impact | Recommended change and proof |
|---|---|---|
| P0 | Three independent barriers block assignment. Startup rejects feature flags, the public gate always denies mutations and verified runtime evidence is unavailable in the normal release | Keep the public path closed until engine-specific network and retirement tests pass. Drive capability reporting and command admission from the same reviewed policy. Test both denied and admitted paths |
| P0 | The desired Add → Test → Assign sequence is advisory today. Empty Deploy and internal assignment do not read lastTestStatus as a prerequisite | Decide whether a recent successful test is mandatory. Recommended for new bindings. Define freshness and enforce it against the current revision under the transaction lock for bulk, single, deploy-with-selection and auto-allocation. Keep runtime evidence separate. Test expired, edited and never-tested proxies |
| P0 | A working tunnel can still be unsupported by the selected engine. The current evidence identity excludes DNS names, IPv6 and SOCKS. Managed CDP explicitly rejects managed routing | Report eligibility per proxy and selected runtime, with reason and checked time. Define a supported engine/protocol matrix before exposing Assign. Do not infer eligibility from a green Test |
| P0 | Existing disconnected sessions may have unknown history. A worker cannot safely infer retirement from status or matching node ID. Restart paths require runtime attempts | Establish a tested migration and recovery policy for pre-ledger sessions. Exercise process death, ambiguous previous owner, stale attempts and loss of a lease. Block uncertain starts and surface a recovery reason |
| P1 | Combined deploy and assign uses PROXY_DEPLOY. Bound route update uses PROXY_UPDATE. Standalone assignment uses PROXY_ASSIGN | Review whether combined commands must also require ASSIGN before adding role delegation. Verify unscoped admin, scoped key and denied roles with the controller guard tests |
| P1 | UI Retry requires mutations. Server permits eligible existing retries with registry and ASSIGN even when new mutations are off | Make recovery permission explicit, for example a separate retry capability plus per-job eligibility. Test stale expectedAttempts and requeued false. Keep new operations disabled |
| P1 | Registry-only users can add records but cannot delete even an unused SAVED proxy | Decide whether to support a narrowly scoped unused-record cleanup command. Check bindings, outstanding work and concurrent deployment under the same lock. Otherwise explain the restriction before creation |
| P1 | Picker estimates net slots without preventing over-capacity submission. Unassign lists all sessions. Credentials can pass client checks and fail HTTP username or SOCKS5 byte checks | Show projected usage and actionable validation. Distinguish direct, managed, legacy and unavailable binding data. Confirm direct egress on unassignment. Keep authoritative backend checks |
| P1 | Session badges reflect desired state immediately. A failed job can leave the desired binding committed. UI recovery depends on a known operation ID | Add last operation, applied version and pending/failed indication to the admin session view. Provide recovery lookup by session and proxy. Link back to operation tracking without exposing credentials |
| P2 | Dialog replay keys survive only the last payload while mounted. API and UI error allowlists differ. Probe limits are per process | Retain a safe operation reference across navigation, add contract fixtures for safe codes, and test aggregate limits before any multi-node deployment |

## Implementation order

### 1. Establish the product contract

- Decide whether the operator must deploy explicitly or whether Assign on a saved proxy offers capacity plus selected sessions in one confirmation. The existing combined API is atomic. Avoid implementing two independent writes with misleading success.
- Set a clear policy for no eligible proxy, missing credentials after restore, test freshness, unassignment to direct, and which session states accept explicit start. Distinguish deliberate direct routing from fallback on failure.
- Extend [frontend types](../../../frontend/src/types/proxy.ts) and [backend response DTOs](../../src/modules/proxy/dto/proxy-response.dto.ts) together. Provide safe reasons such as disabled, missing test, unsupported engine, missing evidence, full capacity or retirement pending. Include translations and accessibility tests for disabled controls.

### 2. Prove one engine and deployment topology

- **Baileys** is closest to the current evidence reader. In isolated Linux staging, validate the exact runtime, agent and fetch dispatcher with a controlled HTTP(S) IPv4 endpoint. Verify WebSocket, media upload/download/retry, auxiliary requests, authentication failure, proxy unavailable, direct blocking and control observations. Exercise stale, replaced and invalid evidence. A reader alone is not an evidence producer.
- **WhatsApp Web.js with Chromium** needs its own observed proof covering launch, browser authentication, networking, media, reconnect and shutdown. Include Brave and Chromium separately if supported. Explicitly reject authenticated SOCKS where unsupported. A Baileys result cannot certify a browser.
- **Managed CDP and clusters** remain separate work. Define provider network capability, private credential delivery, deployment-wide maintenance exclusion and ownership handoff before promising support. Do not repurpose the local browser-switch lock for distributed coordination.

### 3. Prove transactional assignment and reconciliation

- Run isolated service tests first. Verify duplicate IDs, missing sessions, same-target preserve, explicit start, edits on assigned routes, existing legacy state, full capacity, replay conflicts and row-version races.
- Exercise SQLite and PostgreSQL with two writers competing for one slot. Exactly one succeeds. The other must leave no partial operation or changed session. Test capacity reduction and deployment racing with assignment.
- Crash before commit, after commit, during predecessor retirement, after replacement admission and before final job completion. Restart the worker and verify no duplicate active runtime, no unverified success and no loss of session auth. Test failed retry ceilings and STOP-only delete finalization.
- Review [gate tests](../../src/modules/proxy/proxy-http-security.spec.ts), [environment validation](../../src/config/env.validation.ts) and [Compose checks](../../../acceptance/check-compose.mjs) as one release change. Keep defaults off. Manual assignment can be a separate release from automatic allocation.

### 4. Connect the operator workflow

- Reuse [ProxyDialog](../../../frontend/src/pages/Proxies.tsx) and [createProxyClient](../../../frontend/src/services/proxyClient.ts). Add contextual assignment from [Sessions](../../../frontend/src/pages/Sessions.tsx) by reusing the selection and tracking flow. Preserve the unscoped admin boundary. Do not introduce a second raw proxy URL workflow.
- On acceptance retain the operation ID. Show per-session pending, completed, failed and superseded outcomes. Disable duplicate submission while unresolved. Distinguish a failed read from a failed command. Retest both desktop and embedded layouts.
- Before general availability, rehearse backup and restore with missing keys, a changed endpoint, pending work and a stale owner. Verify the session cannot start directly after an unresolved managed restore. Check [observability](../proxy-operations-metrics.md).

### 5. Rollout and rollback

Limit the first release to the proven runtime and one controlled session. Compare observer records with operation status and ledger identity before increasing capacity. Stop rollout on unexpected direct traffic, double starts, unverified retirement, incorrect assignment counts or credentials in logs. Suspend new commands, preserve the operation IDs and durable records, and review outstanding jobs before changing runtime settings. The worker can continue processing existing jobs. Disabling a flag does not reverse committed bindings. Never delete ledger rows or clear managed IDs as a recovery shortcut.

## Verification record

**Executed in this audit** — the three frontend suites below passed 17 tests, zero failures. They use fixtures and simulated responses. Checked the running API container's five non-secret proxy flags, reviewed source and mapped controller paths to the client. No live creation, credential submission, network probe or assignment was performed.

```powershell
Set-Location frontend
node --experimental-strip-types --test src/pages/Proxies.test.ts src/utils/proxyPolicy.test.ts src/i18n/proxy-locales.test.ts
```

**Backend suites to run** — backend dependencies were absent in this checkout. These commands are for a prepared development environment with project dependencies and a disposable test database. Start from the repository root. Do not point integration tests at the live deployment.

```powershell
Set-Location backend
npm.cmd test -- --runInBand src/modules/proxy
npm.cmd test -- --runInBand src/database/managed-proxy-foundation.spec.ts src/database/proxy-schema-audit.spec.ts src/modules/infra/proxy-backup-v2.integration.spec.ts
```

| Existing test sources | Review focus |
|---|---|
| [Page](../../../frontend/src/pages/Proxies.test.ts), [policy](../../../frontend/src/utils/proxyPolicy.test.ts), [locale](../../../frontend/src/i18n/proxy-locales.test.ts) | Disabled states, paths, redaction, polling, badge, retry visibility and translations |
| [Registry](../../src/modules/proxy/proxy-registry.integration.spec.ts), [deployment](../../src/modules/proxy/proxy-deployment.service.spec.ts) | Credential persistence, probe revision races and empty deployment |
| [Allocation](../../src/modules/proxy/proxy-allocation.integration.spec.ts), [reconfiguration](../../src/modules/proxy/proxy-reconfiguration.integration.spec.ts), [deletion](../../src/modules/proxy/proxy-deletion.integration.spec.ts) | Capacity, atomic assignment, replay and safe retirement |
| [Resolver](../../src/modules/proxy/proxy-resolver.service.spec.ts), [ledger](../../src/modules/proxy/session-runtime-attempt.integration.spec.ts), [worker](../../src/modules/proxy/proxy-reconciler.service.spec.ts) | Launch checks, attempt identity, recovery and owner restrictions |
| [Evidence](../../src/modules/proxy/proxy-network-evidence.spec.ts), [PostgreSQL foundation](../../src/database/migrations/__tests__/managed-proxy-foundation.pg.spec.ts), [restore](../../src/modules/infra/proxy-backup-v2.pg.spec.ts) | Evidence validation and database-specific coverage. Inspect environment prerequisites and confirm tests actually execute |

**Add a cross-layer regression suite.** Cover successful Add → Test → empty Deploy in registry mode, failed test with HTTP 200, a stale result after edit, combined deploy and assign, lost response and replay, and assignment accepted then failed by the worker. Use actual controller responses for client fixtures. A mocked `mutationsEnabled:true` verifies interaction design only. Release acceptance needs independent engine traffic observation.
