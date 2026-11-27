# Runtime ownership and proxy routing

Baseline commit `98121281`. Implementation revision `runtime-network-v2`.

The session lifecycle owns admission and durable retirement. The adapter owns the local runtime. Its retirement result feeds the existing attempt ledger, which binds the proof to the current lease and generation. If Baileys throws during socket creation before returning a handle, that adapter retains an unverified obligation. A subsequent retry with the same adapter cannot launch a replacement or report verified retirement.

For legacy managed Chromium, the process inspector identifies a process by Linux boot ID, PID namespace, and start ticks. The supervisor reserves its generation before awaiting launch attestation. The managed probe checks the original OS session for remaining workers before releasing scratch or confirming retirement, including workers in a different process group within that session. This check can fence cleanup. The launch still needs kernel containment for proof against workers that leave the OS session or survive a crash.

V3 native launch reservations already carry an artifact, manifest, executable, profile, and launch attempt binding. The existing native fixtures exercise scoped containment and private CDP transport. A trusted production launcher and attempt-bound cross-process proof are still required. Database crash recovery consumes committed retirement lineage. An expired lease, an empty process snapshot, or a missing in-memory handle is insufficient to recover an open attempt.

The runtime paths use distinct transport contracts.

| Path | Routing |
| --- | --- |
| Chromium via Puppeteer | The coordinator assembles credential-free proxy switches and removes inherited proxy environment variables for the explicit route. Switches that conflict with the selected proxy policy are refused. Host egress isolation still requires deployment verification. |
| Installed managed CDP | The managed handoff accepts direct routing. A proxied request reaches the existing refusal before launch. |
| Baileys WebSocket and upload | Each connection owns a Node HTTPS-compatible proxy agent. SOCKS5 target name resolution runs through the proxy. |
| Baileys history, app state and library Fetch | The same route creates a distinct Undici dispatcher. The dispatcher compatibility wrapper bridges Node 22/24 Fetch to Undici 8. Socket retirement waits for dispatcher destruction. |
| Standalone inbound media | The proxy fence retains the omitted-media path until full download/retry behavior and bounds have been observed. |
| Application URL media and generated link previews | Proxied Baileys blocks the application-side URL fetch, including media used for a profile or status. File bytes and custom preview metadata can still be passed without fetching a public URL. Direct sessions retain their existing bounded loaders. |

The signed evidence reader binds the observation to a deployment, independent observer, runtime, and exact HTTP or HTTPS route on Linux Baileys. It checks measured traffic counts and expected failure scenarios and refuses expired reports. The report digest and Ed25519 key are operator-pinned. The registry probe remains a separate connectivity check. Managed admission stays gated pending live acceptance.
