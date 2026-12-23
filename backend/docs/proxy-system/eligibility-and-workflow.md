# Proxy eligibility and dashboard workflow

22 December 2026 · Source changes for points 3 and 4. Public session mutations and evidence enablement remain gated until staging acceptance and release review.

## Engine evidence

The application verifies a pinned Ed25519 envelope. The [offline producer](../../scripts/proxy-evidence-producer.cjs) runs separately from the API. It consumes measurements from a trusted observer. It cannot tell whether an operator invented a report. Protect both the acquisition pipeline and the signing key. No signing key belongs in the OpenWA deployment.

- Linux x64 and arm64 only. The deployment digest must cover the immutable application, dependency versions, browser vendor arguments, host policy and network isolation. The observer digest identifies the independent measurement build.
- Baileys identity includes library version, Node, OpenSSL, Undici and relevant runtime settings. Brave and Chromium have distinct identities for built-in chromium-direct providers. The browser identity binds provider and version, revision, selected settings, headless mode, configured arguments, platform, architecture and a SHA-256 digest of the executable. Configure an explicit strict absolute path to the native executable. Shell wrappers, final symlinks, fallback discovery and group/world writable files are ineligible. Keep the executable and parents immutable. The verifier caches the last measured executable by file metadata.
- Managed CDP, distributed allocation and non-public or nonliteral IPv4 endpoints remain excluded. Only HTTP and HTTPS proxy endpoints qualify. Route identity includes protocol, host, port and authentication kind. Credentials are excluded.
- The fixture transport test and the generic Test button cannot authorize a route. Check live WebSocket, upload, download, retry, auxiliary traffic, failure controls, reconnect, restart, reassignment and engine-specific WebRTC policy. Reject missing coverage, dropped packets and unexpected direct, DNS, IPv6 or UDP traffic.

### Offline signing

Build the backend, then run these commands from the backend directory on the isolated signing host.

```sh
node --test scripts/proxy-evidence-producer.test.cjs
node scripts/proxy-evidence-producer.cjs observer-report.json /secure/observer-key.pem /secure/new-evidence.json
```

The producer accepts an observer report containing deploymentSha256, observerSha256, runtimeSha256 and entries. Derive the identity hashes with evidenceRuntimeIdentity and evidenceRouteIdentity from [the verifier](../../src/modules/proxy/proxy-network-evidence.ts) on the independently measured runtime. Each entry carries routeSha256, checkedAtMs, expiresAtMs, checks and observations. See the [synthetic contract tests](../../scripts/proxy-evidence-producer.test.cjs) for field names. Never submit test reports as real observations.

The tool creates a new owner-only file and prints the file pin after validation. Each report uses one runtime and at most 256 distinct routes. Validity is at most 24 hours, with an exclusive expiry. Version 3 adds mandatory checks, observation digest verification and packet-loss counters. Older reports require fresh measurements. Mount evidence read-only and supply the matching public key and pins only in an approved release. Withdrawing the file, replacing it without updating the pin or allowing it to expire prevents reuse on the next validation. An existing connection is not automatically terminated by file removal.

## Dashboard and API

1. Add and test the record. A TCP connection within the previous 24 hours sets connectionCurrent. This includes failures after connecting, such as tunnel timeouts, authentication challenges and certificate errors. Missing, future, stale or ambiguous results cannot authorize deployment. Editing connectivity clears the test.
2. Deploy capacity. With PROXY_OFFLINE_ASSIGNMENT_ENABLED=true, a reachable proxy can be assigned to a never-started idle session with preserve policy. An offline assignment does not confirm a working route. For single-node local testing on both `chromium-direct` and `baileys`, setting `PROXY_ALLOW_UNVERIFIED_LOCAL=true` (with `PROXY_REGISTRY_ENABLED`, `PROXY_OFFLINE_ASSIGNMENT_ENABLED` and `PROXY_RUNTIME_ATTEMPTS_ENABLED` all `true`, and `NODE_URL` unset / cluster mode off) bypasses the 24-hour probe requirement, `PROXY_TRIAL_SESSION_ID`, and signed evidence check for offline assignment and session start — while still rejecting `managed-cdp`, authenticated SOCKS on Chromium, `socks4` on Baileys, missing secrets, `DELETING` proxies, pending jobs, open attempts, and unassigning previously started sessions to direct. Live changes still require testCurrent (a fresh successful exit IP test) and verified engine support. The service rechecks capacity and eligibility under lock.
3. An admin can follow Assign / reassign on a session card. The Proxies dialog preselects that session when assignment is enabled. Confirm the selection, capacity and lifecycle policy. Preserve is the default. The link never submits a change.
4. Track the operation ID and per-session results. The desired binding is stored before reconciliation finishes. A matching active ledger entry requires the correct owner, valid lease, RUN intent, generation and proxy version. This does not prove network egress. Missing tracking remains unconfirmed.
5. Existing-job Retry follows registry access, ASSIGN permission and the expected attempt count. Unused deletion requires DELETE permission and checks related unfinished work under the same lock. Bound deletion still requires the mutation gate.

The dashboard test uses simulated HTTP responses. The backend integration test uses migrated SQLite, a simulated egress probe and a controlled compatibility context. They exercise the workflow separately. Live browser-to-WhatsApp acceptance belongs to point 2 and the release canary.
