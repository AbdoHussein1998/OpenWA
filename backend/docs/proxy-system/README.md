# Managed session proxies · engineering audit

**22 December** · [Eligibility, offline signing and dashboard workflow](eligibility-and-workflow.md) supersedes the original audit for points 3 and 4.

**Follow-up** — [Restart fixes, backend test results and WhatsApp routing plan](restart-and-routing-plan.md). This supersedes the original audit's backend test status.

20 December 2026 · OpenWA working tree at `8cc9dc94` · [Button and API reference](buttons-and-api.md) · [Runtime and data model](runtime.md) · [Development plan and tests](development.md)

**Can an admin add a proxy, test it and route a WhatsApp session through it today?** The registry supports adding, probing and declaring capacity. The public API blocks session assignment. A green test and a deployed record can coexist with zero routed sessions. There is no supported environment setting that completes this workflow in this revision.

Scope covers outbound session traffic. The Docker socket proxy, Nginx reverse proxy, request forwarding between session owners and per-session legacy URL input solve different problems. None enable managed assignment.

## What works and where the path stops

| Action | Current release | Evidence to look for |
|---|---|---|
| Open Proxies | Admin dashboard with an unscoped key and required API capabilities | Capabilities read succeeds, then inventory loads if registry enabled |
| Add | Implemented with registry enabled | HTTP 201, new `SAVED` record, no capacity or test history |
| Test | Implemented with registry enabled | HTTP 200 plus `ok:true`, observed IP, latency and timestamp. Inspect the body even on 200 |
| Deploy without sessions | Requires a successful test within 24 hours | `DEPLOYED` and capacity. No session writes or engine launch |
| Change capacity or rename | Implemented subject to validation | Capacity cannot drop below persisted usage |
| Assign existing sessions or deploy with selected sessions | UI and transaction code present, public entry closed | No picker in registry-only mode. Direct mutation requests encounter the server gate |
| New session auto-allocation | Separate implementation, boot flag blocked | Normal session creation does not consume managed capacity |
| Unassign, delete, edit a bound route | Session-changing actions remain closed | Unused proxy cleanup checks bindings and related jobs under the mutation lock |
| Inspect prior work | Registry-gated reads exist | Operation ID and per-session results. Retry uses registry access, ASSIGN permission and job eligibility |

These are code findings. The local API container reported registry true, runtime attempts false, evidence false, allocation false and mutations false. The Compose defaults for all five are false. The audit did not create proxy records, contact a real proxy, change a session or establish production network support. See [test scope](development.md#verification-record).

## Architecture

```mermaid
flowchart TD
  UI["Proxies and ProxyDialog"] --> Client["proxyApi / createProxyClient"]
  Client --> Controller["ProxyController · unscoped key + capabilities"]
  Controller --> Gate["ProxyFeatureGate"]
  Gate -->|registry| Registry["ProxyRegistryService"]
  Gate -->|registry| Test["ProxyTestService"]
  Gate -->|empty deploy| Deploy["ProxyDeploymentService"]
  Test --> Registry
  Test --> Probe["probeProxy → configured HTTPS observer"]
  Registry --> Secrets["ProxySecretService"]
  Registry --> DB[("TypeORM data connection")]
  Deploy --> DB
  Gate -. "public mutations blocked" .-> Change["ProxyReconfigurationService"]
  Change --> DB
  Create["SessionService.create path"] -. "allocation blocked" .-> Alloc["ProxyAssignmentService"]
  Alloc --> DB
  Change --> Context["ProxyAllocationContextService"]
  Alloc --> Context
  Context --> Evidence["EngineFactory + BrowserSwitchGate + evidence reader"]
  Worker["ProxyReconcilerService"] --> Store["ProxyJobStoreService"]
  Store --> DB
  Worker --> Sessions["SessionService / SessionEngineLifecycle"]
  Sessions --> Resolver["ProxyResolverService"]
  Resolver --> Context
  Resolver --> Registry
  Sessions --> Ledger["SessionRuntimeAttemptService"]
  Ledger --> DB
  Sessions --> Engines["Baileys or WhatsApp Web.js"]
  Controller --> Ops["ProxyOperationService"]
  Ops --> DB
```

Solid arrows show dependencies, not a guarantee a request is admitted. The probe runs in the API process. The WhatsApp connection runs through an engine with its own networking behavior. A successful probe cannot certify the engine.

## Why Assign remains unavailable

1. [Frontend policy](../../../frontend/src/utils/proxyPolicy.ts) requires both booleans. [ProxyFeatureGate](../../src/modules/proxy/proxy-feature-gate.ts) always reports `mutationsEnabled: false`. Its `requireMutations()` also rejects requests directly with 503, normally `PROXY_FEATURE_DISABLED`, or `PROXY_PHASE_NOT_READY` if the flag is set outside normal validation.
2. [Environment validation](../../src/config/env.validation.ts) rejects true for `PROXY_ALLOCATION_ENABLED`, `PROXY_MUTATIONS_ENABLED` and `PROXY_NETWORK_EVIDENCE_ENABLED`. Additional evidence checks do not override that rejection. `PROXY_RUNTIME_ATTEMPTS_ENABLED` is restricted to isolated staging and cannot enable assignment by itself. An explicit single-node local override, `PROXY_ALLOW_UNVERIFIED_LOCAL=true` (requiring `PROXY_REGISTRY_ENABLED`, `PROXY_OFFLINE_ASSIGNMENT_ENABLED` and `PROXY_RUNTIME_ATTEMPTS_ENABLED`, and rejected with `NODE_URL` or `BROWSER_PACKAGE_CLUSTER_MODE=true`), lets admins deploy/assign untested proxies offline and start assigned `chromium-direct` or `baileys` sessions without signed network evidence. Hard-unsupported combinations (`managed-cdp`, authenticated SOCKS on Chromium, `socks4` on Baileys) remain rejected.
3. [Runtime context](../../src/modules/proxy/proxy-allocation-context.service.ts) requires verified support for the exact route. The evidence reader is restricted to isolated Linux Baileys staging. A managed CDP browser is explicitly unsupported. Native Chromium has no verified evidence path here. The UI's selected browser and a successful Test do not satisfy this check.
4. [Reconciliation](../../src/modules/proxy/proxy-reconciler.service.ts) needs ownership and provable retirement of the previous runtime. Automatic restart additionally requires the attempt ledger. Turning a button on cannot supply these guarantees.

## Configuration and operations

- [Production Compose](../../../docker-compose.yml) and [development Compose](../../../docker-compose.dev.yml) forward the API flags. [Feature flags](../../src/config/feature-flags.ts) use exact lowercase `true` in the boot snapshot. Inspect deployed settings separately from defaults. Keep keys out of tickets, screenshots and logs.
- Registry requires a valid `PROXY_SECRET_ACTIVE_KEY_ID` and `PROXY_SECRET_KEYS_JSON` keyring, TLS verification, database logging off and valid probe settings. Retain old keys while ciphertext still references them. The internal rotation method is not an admin endpoint.
- `PROXY_TEST_EGRESS_URL` must be a valid HTTPS hostname URL without credentials, query, fragment or nondefault port. Use a trusted endpoint returning one plain IP. The local configuration points to api.ipify.org. A test exposes the observed exit IP to that service. No probe was made in this audit.
- `PROXY_TEST_ALLOWED_INTERNAL_IPS` and `PROXY_TEST_ALLOWED_PORTS` control probe admission. Use `PROXY_TEST_ALLOWED_PORTS=public` to test any port from 1 through 65535 on public addresses only. This mode ignores internal address exceptions. An explicit comma-separated port list retains the restricted policy and any approved internal IPs. The default ports are 80, 443, 1080, 3128, 8080 and 8443 when undefined. The parser rejects an empty string. Check the actual value after Compose interpolation and environment normalization. A valid saved port may still be denied for testing.
- [Metrics](../proxy-operations-metrics.md) describe capacity, assignment and error signals. Inspect operation and job state alongside metrics. Zero pending work can also mean a request was rejected before an operation existed.

For the next implementation, start with [the single-session acceptance case](development.md). Keep manual assignment, automatic allocation, and browser support as separate release decisions.


## Proxy protocol test

Choose the protocol spoken by the proxy listener. An HTTP proxy can carry HTTPS via CONNECT. Choose HTTPS only when the proxy listener itself requires TLS. HTTP and HTTPS support anonymous or Basic authentication. SOCKS5 supports anonymous or username/password. SOCKS4 uses anonymous IPv4. One click tests the selected endpoint and protocol. Admin permissions, pre-flight address validation, rate limits, proxy-hop DNS pinning and certificate verification still apply. For HTTP(S) `CONNECT`, the probe sends the destination hostname (matching runtime clients and `curl`) rather than an IP literal so proxies that reject direct-IP `CONNECT` succeed, while still rejecting non-public resolved destination IPs before connecting. SOCKS4 and SOCKS5 probes continue to send the resolved destination IP literal.

On probe failure, the API logs a safe, secret-free reason (such as `ECONNRESET`, `EOF`, `INVALID_REPLY` or `HTTP_502`) along with `proxyId`, `scheme`, `port`, target and latency, while keeping credentials, headers and bodies out of logs and leaving the public API error code unchanged.

For an anonymous HTTP or HTTPS proxy that fails CONNECT, the tester also tries one plain HTTP request for the root path via the same pinned proxy and egress IP. This diagnostic adds at most four seconds. No credentials are forwarded. It can miss a working HTTP proxy if the egress service rejects plain HTTP or returns a redirect. HTTP-only results never satisfy the deployment requirement.

| Result | Meaning |
|---|---|
| SUCCEEDED | The proxy carried the verified HTTPS request and the egress service returned an IP |
| HTTP_ONLY | The diagnostic returned an IP over HTTP but the HTTPS tunnel failed |
| PORT_BLOCKED | The server's explicit test port policy excluded this port |
| TUNNEL_TIMEOUT | The proxy connection opened but the CONNECT exchange timed out |
| TUNNEL_REFUSED | CONNECT was refused, closed early or returned an invalid reply |
| AUTH | The proxy rejected or requested authentication |
| TIMEOUT | The request timed out outside the HTTP CONNECT exchange |

Run the isolated [protocol smoke test](../../scripts/proxy-protocol-smoke.cjs) from the workspace root after building the API image.

```powershell
$script=(Resolve-Path backend/scripts/proxy-protocol-smoke.cjs).Path
docker run --rm --network none --no-healthcheck --user node --mount "type=bind,source=$script,target=/app/scripts/proxy-protocol-smoke.cjs,readonly" --entrypoint sh openwa-al-hakim-api -c 'openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=fixture.example -addext subjectAltName=DNS:fixture.example,IP:127.0.0.1 -keyout /tmp/fixture.key -out /tmp/fixture.crt && NODE_EXTRA_CA_CERTS=/tmp/fixture.crt node scripts/proxy-protocol-smoke.cjs'
```
