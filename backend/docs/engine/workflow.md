# WhatsApp engine workflow

Baseline commit `803f7f66865123f2622bab28750f212ef8adddef`. Implementation contract revision `engine-provider-v1`.

1. At boot, Nest builds the catalog and rejects unregistered engine selections. The factory initializes browser selection, registers providers, and enables the selected plugin. Session startup then follows the existing ownership and intent checks.
2. Explicit Start and reconnect resolve the route under the existing session owner and reserve the tracked runtime before creating the adapter where the ledger applies. The lifecycle publishes the initializing handle, wires events, and invokes adapter initialization. The adapter supplies QR, auth, ready, disconnect, and error events. Generation and ownership checks fence stale callbacks.
3. Stop and browser switch use the existing lifecycle control path. For a tracked runtime, the lifecycle captures the exact retained adapter's retirement handle, fences further admission, cancels reconnect, and waits for outstanding initialization, status writes, and event work as applicable. It forgets the handle after verified teardown and durable retirement. Failure or a mismatched proof keeps the handle fenced.
4. Logout and permanent deletion retain their existing controls and durable guards. Purge reserves known namespaces across providers before checking browser locks or deleting directories, rechecks managed leases before removal, verifies directory absence, and releases reservations. A directory that remains causes the purge to fail.
5. A global engine change requires maintenance and restart. Stop sessions before switching, preserve their existing credential roots, and pair again where the selected engine has no valid credentials. The prior provider's auth state remains available for a later switch back.

The tracked attempt and its local handle move through these transitions.

```mermaid
stateDiagram-v2
    [*] --> Reserved
    Reserved --> Initializing: Publish exact handle
    Initializing --> Active: Admit initialized runtime
    Initializing --> Quarantined: Startup fails or becomes uncertain
    Active --> Quarantined: Fence further work and capture retirement
    Quarantined --> Retired: Verify teardown and commit proof
    Retired --> [*]: Forget exact handle
```

If construction fails before a handle is published, the durable reservation remains open. A quarantined handle also remains retained if teardown or the proof commit fails.

The HTTP session DTOs and event payloads retain their existing shapes. Existing errors include `PROXY_CONFIGURATION_INVALID` for mixed normalized and legacy route inputs, `PROXY_ROUTING_UNSUPPORTED` for explicitly registered providers with no proxy capability, and `RUNTIME_ATTEMPT_UNVERIFIED` at the durable runtime fence. The engine listing exposes provider ID, name, activation state, feature names, and library name and version.


## QR pairing

See [QR pairing and browser login](qr-pairing.md) for the login sequence, client lifecycle, recovery rules and verification procedure.
