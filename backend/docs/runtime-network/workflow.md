# Runtime and network verification workflow

Baseline commit `98121281`. Implementation revision `runtime-network-v2`.

1. Resolve a single effective network route and reserve the existing runtime attempt when applicable. Build Baileys transport components before opening the socket or loading auth state. A route that lacks a Fetch transport fails before socket creation. SOCKS4 currently fails at this boundary.
2. Open the WebSocket with the Node proxy agent. Pass the same agent to the Node upload implementation and the wrapped dispatcher through Baileys `options`. Reconnect rebuilds both from the persisted route. Direct sessions continue through the existing direct setup.
3. On Stop, fence reconnect and retain the exact socket until its end handler and WebSocket closure agree. Destroy the owned transports before the adapter reports retirement. A failed or ambiguous start stays fenced until an authorized recovery flow supplies proof.
4. On managed Chromium teardown, verify the current lease and process birth identities. Inspect the original OS session for retained workers before profile cleanup. Keep the profile lease on uncertainty.
5. During proxy deletion or reassignment, the existing reconciler retains the session record and auth. A replacement must be admitted against the current route after the previous attempt is retired.

The verified path for a tracked connection is shown below.

```mermaid
flowchart LR
  A[Resolve route and reserve attempt] --> B[Create route transport]
  B --> C[Open and track socket]
  C --> D[Fence reconnect and stop]
  D --> E[Verify close and destroy transport]
  E --> F[Commit retirement]
  B --> G[Retain ambiguous start]
  E --> H[Retain unverified retirement]
```

### Staging acceptance

Run the existing [native host preflight](../../src/engine/browser/platform/native-supervisor/README.md) on a dedicated Linux host. Protect the artifact and profile roots, provision an empty delegated cgroup and a dedicated runtime identity, and verify that the API process has no host-wide network or cgroup privileges. Use the same protected profile mount and native handoff planned for deployment.

Exercise both engines in separate deployments with authorized test accounts. Observe proxy and origin traffic independently. Include authenticated success, proxy down, incorrect credentials, direct controls, DNS and IPv6 observations, text, image, video, audio, document, expired-media retries, reconnect, and proxy reassignment. Retain host policy identity, timestamps, exact library and browser artifact versions, redacted packet or origin counters, and the outcome for each route. Profiles and credentials should remain available for the next authorized Start. Compare forced-exit results for crashes before launch, during initialization, after activation, and during retirement.

Only the authorized observer may attest to actual measured results. Sign the report using the operator-controlled Ed25519 trust root. Pin the report, deployment, and observer digests independently and mount the report read-only. A local fixture cannot support a live signoff. The current gate blocks production admission.
