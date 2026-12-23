# Runtime architecture and persistence

[Overview](README.md) · [HTTP](buttons-and-api.md) · [Acceptance plan](development.md)

## Class responsibilities

[AppModule](../../src/app.module.ts) imports [ProxyAdministrationModule](../../src/modules/proxy/proxy-administration.module.ts). That module imports [ProxyCoreModule](../../src/modules/proxy/proxy-core.module.ts), SessionModule and AuditModule. Core registers TypeORM repositories on the named `data` connection and exports reusable services. Administration owns the controller, gate, test service, audit and reconciler. Keep session lifecycle dependencies on that side of the boundary.

| Implementation | Responsibility and important boundary |
|---|---|
| [ProxyController](../../src/modules/proxy/proxy.controller.ts) and [ProxyFeatureGate](../../src/modules/proxy/proxy-feature-gate.ts) | Authorize the command, enforce release state, choose synchronous result or operation receipt, initiate audit and worker wake-up |
| [ProxyRegistryService](../../src/modules/proxy/proxy-registry.service.ts) | List, count bindings, create, plan edits, materialize network config only internally. Route-changing edits with bindings require reconciliation |
| [ProxySecretService](../../src/modules/proxy/proxy-secret.service.ts) | Parse active keyring, encrypt/decrypt credentials bound to proxy identity and re-encrypt for rotation. Never include secrets in public DTOs |
| [ProxyProbeLimiter and ProxyTestService](../../src/modules/proxy/proxy-test.service.ts) | Limit concurrent work, take revision snapshot, call transport and persist diagnostic conditionally |
| [ProxyDeploymentService](../../src/modules/proxy/proxy-deployment.service.ts) | Validate local configuration and count capacity. Empty deployment cannot start sessions |
| [ProxyAssignmentService](../../src/modules/proxy/proxy-assignment.service.ts) | Automatic allocation during creation only. Manual assignments use the reconfiguration service |
| [ProxyAllocationContextService](../../src/modules/proxy/proxy-allocation-context.service.ts) | Reserve maintenance access, capture actual engine choice, evaluate eligibility and recheck evidence |
| [ProxyReconfigurationService](../../src/modules/proxy/proxy-reconfiguration.service.ts) | Assign, edit a bound route or delete. Atomically write desired binding, operation and jobs. No browser I/O inside the transaction |
| [ProxyOperationService and refreshProxyOperation](../../src/modules/proxy/proxy-operation.service.ts) | Read projected job details, aggregate outcomes, guard unfinished deletes and finalize tombstones |
| [ProxyReconcilerService](../../src/modules/proxy/proxy-reconciler.service.ts) | Poll due work, coordinate local runtime retirement and restricted replacement, trigger retry and completion audit |
| [ProxyJobStoreService](../../src/modules/proxy/proxy-job-store.service.ts) | Claim and renew leases, verify ownership, bind exact predecessor, persist completion, recovery and retry |
| [ProxyResolverService](../../src/modules/proxy/proxy-resolver.service.ts) | Resolve managed, legacy or direct intent. Revalidate versions, retirement, ownership, secret and runtime support before launch |
| [SessionRuntimeAttemptService](../../src/modules/proxy/session-runtime-attempt.service.ts) | Reserve, activate and retire runtime attempts. Keep durable history across process changes |
| [SessionService](../../src/modules/session/session.service.ts), [SessionEngineLifecycle](../../src/modules/session/session-engine-lifecycle.service.ts) and [SessionOwnershipService](../../src/modules/session/session-ownership.service.ts) | Coordinate create/start/stop/reconnect, local handles, ownership and replacement launch. Follow captureProxyStop and reconcileProxyRestart |
| [ProxyAuditService](../../src/modules/proxy/proxy-audit.service.ts) | Record actor and object IDs, operation events and bounded error codes. Correlate with [metrics](../../src/common/metrics/proxy-metrics.ts) |

## Persistent state

```mermaid
erDiagram
  PROXY o|--o{ SESSION : "desired assignedProxyId"
  PROXY_OPERATION ||--o{ PROXY_RECONFIGURATION_JOB : operationId
  SESSION ||--o{ PROXY_RECONFIGURATION_JOB : sessionId
  SESSION ||--o{ SESSION_RUNTIME_ATTEMPT : sessionId
```

Logical relationships only. Operation history can outlive the target proxy. Inspect [entities](../../src/modules/proxy/entities), [session fields](../../src/modules/session/entities/session.entity.ts) and [foundation migration](../../src/database/migrations/1789614000000-AddManagedProxyFoundation.ts) before changing constraints.

| Record | Invariant |
|---|---|
| Proxy / proxies | SAVED → DEPLOYED → DELETING → removed. Deletion can also start from SAVED. configRevision identifies endpoint/credential revisions. Probe history belongs to one revision |
| Session | assignedProxyId is nullable. proxyConfigVersion identifies the session's route version. lifecycleGeneration orders lifecycle commands. lifecycleIntent is RUN, STOP or UNSPECIFIED. everStarted null means unknown history, not evidence of a never-started session |
| ProxyOperation / proxy_operations | One command with actor, endpointScope, optional idempotencyKey and payloadHash. Unique actor/scope/key. A zero-change operation can complete with zero jobs |
| ProxyReconfigurationJob / proxy_reconfiguration_jobs | Unique operationId/sessionId. Desired versions, action, retry count, lease, retirement identity and proof. FAILED alone does not prove teardown |
| SessionRuntimeAttempt / session_runtime_attempts | At most one row with retiredAt null per session. Process incarnation and attempt identity distinguish a replacement from a stale owner |
| ProxyBackupHistory / proxy_backup_history | Restore history. See [migration](../../src/database/migrations/1789621200000-AddProxyBackupHistory.ts), [backup v2](../../src/modules/infra/proxy-backup-v2.ts) and [restore policy](../../src/modules/infra/proxy-restore-fresh.policy.ts) before changing persistence |

[withProxyMutationTransaction](../../src/modules/proxy/proxy-allocation-lock.ts) serializes capacity decisions. PostgreSQL takes a transaction advisory lock. better-sqlite3 queues per data source and writes the singleton proxy_allocation_lock row before reads. Acquire maintenance admission first where applicable, then the allocation lock and records in stable order. An inventory count read by the browser cannot reserve a slot.

## Probe workflow

1. Load the saved record with its protected fields. Reject DELETING. The per-process limiter allows four simultaneous probes, one active per proxy, five per actor per minute and a three-second interval between starts for the same proxy. Multiple API replicas need independent edge limits.
2. Validate settings using [configuration policy](../../src/modules/proxy/proxy-configuration.policy.ts). [probeProxy](../../src/modules/proxy/proxy-probe.transport.ts) validates resolved proxy and destination addresses up front, pins the TCP hop to the resolved proxy IP, sends the destination hostname on HTTP(S) `CONNECT` (matching `curl` and runtime agents/browsers; SOCKS continues to send the resolved destination IP), verifies TLS against the hostname and reads a plain IP. The main probe defaults to 30 seconds. Set `PROXY_TEST_TIMEOUT_MS` to an integer from 1000 through 60000 and recreate the API container to override it. After an anonymous HTTP or HTTPS tunnel failure, a separate HTTP diagnostic can add up to four seconds. A TCP connection alone cannot validate CONNECT support. `CONNECT` and exit-IP header limits are 8192 bytes, `HEAD` destination probes allow up to 32768 bytes (because `web.whatsapp.com` sends >8 KiB of CSP/reporting headers), and the exit-IP body limit is 4096 bytes. No database transaction spans DNS and socket I/O.
3. Store a bounded status code for the failed stage. CONNECT 403 or SOCKS5 policy rejection gives RESTRICTED. A 403 from the HTTPS exit check gives EGRESS_DENIED. Both display Restricted. A TCP refusal gives OFFLINE. A proxy authentication challenge gives AUTH. Certificate validation failures are distinct from general TLS errors. CONNECT_TIMEOUT, PROXY_TLS_TIMEOUT, TUNNEL_TIMEOUT, TLS_TIMEOUT and EGRESS_TIMEOUT identify the last attempted stage. Internally, `ProxyTestService` logs a safe bounded failure `reason` (e.g. `ECONNRESET`, `EOF`, `HTTP_502`, `INVALID_REPLY`, `HPE_HEADER_OVERFLOW`, `INVALID_IP`, `INVALID_ENCODING`, `BODY_TOO_LARGE`, `ABORTED`) without credentials, headers or bodies, and strips `reason` before caching or returning the public response. Only SUCCEEDED establishes verified exit IP freshness. A separate connectionCurrent flag allows offline assignment and capacity deployment after a TCP connection, including when a subsequent stage fails. The dashboard derives the stage summary from this code and marks inconclusive stages unverified. Write lastTestStatus, lastTestAt, lastLatencyMs and exit IP conditionally by ID, configRevision and non-deleting status. A concurrent route edit discards stale results with PROXY_TEST_STALE.
4. Set PROXY_TEST_DESTINATIONS_ENABLED=true to send parallel HEAD requests through the proxy to google.com and web.whatsapp.com with the same timeout, address checks and TLS verification. No redirects are followed. Results are cached for up to 512 proxy IDs in the API process and displayed only for a matching primary test timestamp. Restarting clears these observations. They do not grant runtime eligibility.
5. The observation covers this probe only. A changed exit IP is possible. Engine traffic, reconnect, media and DNS behavior require separate evidence.

## Manual assignment after admission

This sequence describes the implemented internal path. The normal release stops at the gate.

```mermaid
sequenceDiagram
  participant UI as ProxyDialog
  participant API as ProxyController
  participant R as Reconfiguration
  participant DB as Data connection
  participant W as Reconciler
  participant S as Session lifecycle
  UI->>API: Target, session IDs, policy, replay key
  alt Current release
    API-->>UI: 503 when mutation requested
  else Admitted implementation
    API->>R: assign(command)
    R->>DB: Serialize, check replay, bindings, capacity and support
    R->>DB: Commit desired state, operation and jobs
    R-->>API: Projected operation
    API-->>UI: 202 with operation ID
    W->>DB: Find due work and establish ownership
    W->>S: Retire exact old attempt when required
    opt Authorized replacement
      W->>S: Resolve current route and start tracked attempt
    end
    W->>DB: Verify completion and aggregate jobs
    UI->>API: Poll operation detail
    API-->>UI: Counts and per-session results
  end
```

**Selection and transaction.** Canonicalize UUIDs, validate actor, optional key and policy, reserve the runtime context and check replay under lock. Require all sessions, reject deletion reservations or outstanding retirement. Validate target deployment and capacity. Deploy with a selection can promote a saved record in the same transaction. Reject unsupported or unknown eligibility. Recheck context before commit. Any failure before commit rolls back the whole selection.

**Capacity example.** A has capacity 3 and two persisted bindings, including one stopped session. Selecting one of those two plus one new session consumes one additional slot. Selecting two new sessions fails with PROXY_FULL. An already bound selection with preserve can be a no-op. Explicit start can still create work for the same ID. Avoid counting only connected engines.

**Intent.** Assignment clears legacy URL/type and missing-secret marker, writes the target and increments route version when the route changes. Jobs advance lifecycle generation. A bound credential change forces a route-version change even if the proxy ID stays constant. Preserve identity, authentication material and session profiles.

| Input | Job action | Expected result |
|---|---|---|
| Durable RUN, including temporary disconnect | RESTART_IF_RUNNING | Retire previous attempt and reconcile the requested route |
| Other intent, explicit start | START_IF_AUTHORIZED | Start only after ownership and admission proof |
| Other intent, preserve | KEEP_STOPPED | Persist STOP and verify retirement without starting |
| Delete proxy | STOP_ONLY | Clear binding, persist STOP and prove retirement. No automatic direct restart |

Unassign is a single-session request targeting null and follows the ordinary start policy. It can lead to direct routing. Deletion has intentionally different STOP semantics. Repeating delete returns the existing operation. Finalization removes the DELETING proxy only after successful completion. Failed retirement remains a blocker.

## Worker, recovery and runtime eligibility

- The worker ticks at bootstrap, every five seconds and after accepted work. It can process existing jobs even with new public mutations disabled. It skips busy lifecycle work and can complete a proven idle stop. A matching node ID by itself is insufficient for live ownership.
- Due queries default to 25. A claim uses a 60-second lease and token. [Renewal](../../src/modules/proxy/proxy-job-renewal.ts) protects long operations. [Restart admission](../../src/modules/proxy/proxy-restart-admission.ts) checks predecessor and replacement lineage. A lost lease, changed generation or uncertain retirement must prevent a stale completion.
- Job states are PENDING, RUNNING, SUCCEEDED, FAILED and SUPERSEDED. Automatic claim budget is five attempts, total ceiling eight including eligible manual retries. Retry compares expectedAttempts. An operation with pending jobs can remain PROCESSING despite another failed job. A failure after commit does not undo the desired binding.
- Restart requires runtime attempts. The ledger recognizes historical participants or enabled enrollment of never-started rows. Do not infer safe ownership from DISCONNECTED or erase attempt history to unblock retries.
- [EngineFactory](../../src/engine/engine.factory.ts) and [BrowserSwitchGate](../../src/engine/browser/browser-switch-gate.ts) supply the actual runtime context and local maintenance exclusion. Known cluster configurations are deferred or rejected. This local gate cannot coordinate multiple nodes.
- [Evidence identity](../../src/modules/proxy/proxy-network-evidence.ts) currently accepts only public IPv4 literals using HTTP or HTTPS. It binds protocol, address, port and authentication mode. It excludes credential values. Hostnames, IPv6 and SOCKS can be registry inputs without qualifying for this evidence path. Evidence must match the runtime and deployment, pass signature and observation checks and remain current.
- [Baileys lifecycle](../../src/engine/adapters/baileys-lifecycle.ts) and [fetch dispatcher](../../src/engine/network/baileys-fetch-dispatcher.ts) cover distinct network paths. [WhatsApp Web.js proxy setup](../../src/engine/adapters/wwebjs-proxy.ts) separates Chromium's proxy server argument from HTTP authentication. Authenticated SOCKS is unsupported in Chromium. Managed CDP remains direct-only. Check [effective network config](../../src/engine/network/effective-network-config.ts) and the resolver before changing adapters.
- Managed intent with missing secrets, invalid mixed legacy state, missing or non-deployed reference, or unknown evidence must fail closed unless the explicit single-node `PROXY_ALLOW_UNVERIFIED_LOCAL=true` override admits `chromium-direct` or `baileys` (never `managed-cdp`, authenticated SOCKS on Chromium, or `socks4` on Baileys). With that override enabled, `ProxyDeploymentService` and offline `ProxyReconfigurationService.assign` bypass `requireRecentProxyTest`, ownerless stopped/created/disconnected/failed pre-ledger sessions may be assigned (checking `hasSafeCrashLineage` when attempt history exists), `ProxyResolverService.resolveNetwork` admits any assigned session without `PROXY_TRIAL_SESSION_ID` or `recentProxyConnection`, and `ProxyResolverService.prepareUserStart`/`admitRuntime` enroll legacy stopped sessions into `session_runtime_attempts`. The [safe projection](../../src/modules/proxy/domain/session-proxy-projection.ts) reports assigned and source (managed, legacy or direct), not verified traffic or endpoint credentials.

## Automatic creation is a separate path

With allocation enabled in a future release, SessionService rejects legacy create inputs and calls ProxyAssignmentService.createNewSession. [Selection policy](../../src/modules/proxy/domain/proxy-policy.ts) skips full and unsupported candidates, rejects unknown eligibility for an available candidate and ranks verified candidates by lowest used/capacity, then lowest usage, oldest deployment, then ID. If none qualify, the implementation can return null. Decide whether a deployment requires proxy-only creation before enabling that behavior. Boot, read and reconnect must not silently reallocate an existing session.
