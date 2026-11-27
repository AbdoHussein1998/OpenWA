# Runtime and network classes

Baseline commit `98121281`. Implementation revision `runtime-network-v2`.

| Symbol | Source | Responsibility |
| --- | --- | --- |
| `BaileysLifecycle` | `src/engine/adapters/baileys-lifecycle.ts` | Constructs one Node agent and one Fetch dispatcher per proxied connection, waits for owned cleanup, and fences an ambiguous constructor failure. |
| `createBaileysFetchDispatcher` | `src/engine/network/baileys-fetch-dispatcher.ts` | Wraps an HTTP(S) or SOCKS5 proxy dispatcher for Node Fetch. Unsupported protocols fail during construction. |
| `allowsDirectEngineFetch` | `src/engine/network/effective-network-config.ts` | Distinguishes direct app-side URL fetch eligibility from the routed transport itself. Baileys uses it for URL media and generated previews. |
| `BrowserRuntimeCoordinator` | `src/engine/browser/browser-runtime-coordinator.ts` | Prepares the explicit Chromium route, removes inherited proxy variables from the child environment, and applies existing managed CDP admission. |
| `BrowserRuntimeSupervisor` | `src/engine/browser/browser-runtime-supervisor.ts` | Claims one managed generation, verifies runtime identity, and releases it after stop proof. |
| `BrowserLinuxProcessInspector` | `src/engine/browser/runtime/browser-linux-process-inspector.ts` | Reads Linux process birth and OS session membership. |
| `BrowserManagedCdpProbeHarness` | `src/engine/browser/runtime/browser-managed-cdp-probe-harness.ts` | Uses legacy managed Chromium process birth and session observations to fence teardown and profile cleanup. |
| `verifyNetworkEvidence`, `evidenceRuntimeIdentity`, `evidenceRouteIdentity` | `src/modules/proxy/proxy-network-evidence.ts` | Validate the bounded, signed v2 evidence envelope and scope current, measured results to the pinned observer, deployment, runtime, and route. |

The runtime proof contracts introduced in Plan 01 remain the integration boundary for later recovery work. Production recovery must bind any new authoritative proof to the exact attempt, session, owner, generation, provider, and exclusive containment identity before the ledger can accept it. Tests cover the source-level fences and live loopback transport, with additional kernel fixtures in the native supervisor.
