# WhatsApp engine classes and contracts

Baseline commit `803f7f66865123f2622bab28750f212ef8adddef`. Implementation contract revision `engine-provider-v1`.

| Symbol | Source | Responsibility |
| --- | --- | --- |
| `EngineModule`, `ENGINE_PROVIDERS` | `src/engine/engine.module.ts`, `src/engine/engine-provider-catalog.service.ts` | Compose provider singletons in Nest, sharing browser selection and persistence dependencies. |
| `EngineProviderCatalog` | `src/engine/engine-provider-catalog.service.ts` | Verify IDs and required methods. `list` returns registered providers. `require` rejects unknown IDs. |
| `EngineFactory` | `src/engine/engine.factory.ts` | Activate the selected provider, construct adapters, delegate purge reservations, and project safe metadata and the internal allocation snapshot. |
| `EngineProvider`, `EngineCreateOptions` | `src/engine/interfaces/engine-provider.interface.ts` | Typed provider creation, plugin compatibility, capabilities, runtime descriptor, recovery, and storage. |
| `EngineInstanceRuntime`, `EngineRetirementHandle`, `RetirementOutcome` | `src/engine/interfaces/engine-runtime.interface.ts` | Capture a local retirement handle and report verified, unverified, or unsupported outcomes. |
| `EngineAuthStorage`, `EngineAuthPurgeReservation` | `src/engine/interfaces/engine-auth-storage.interface.ts` | Reserve all known session directories, validate ownership, and release after purge. |
| `WhatsAppWebJsPlugin`, `BaileysPlugin` | `src/engine/builtin/whatsapp-web-js/index.ts`, `src/engine/builtin/baileys/index.ts` | Provide engine-specific configuration, credentials, and adapter creation. Both retain the plugin loader's `createEngine` entry point. |
| `WhatsAppWebJsAdapter`, `BaileysAdapter` | `src/engine/adapters/` | Implement the operational capabilities and capture retirement of an exact browser or socket. |
| `SessionEngineLifecycle`, `EngineRegistry` | `src/modules/session/session-engine-lifecycle.service.ts`, `src/engine/engine-registry.service.ts` | Own session ordering and exact live or quarantined handle identity. |

To add an engine, implement `EngineProvider` and an adapter implementing `IWhatsAppEngine`, then register the provider in the `ENGINE_PROVIDERS` list. Advertise only supported features. Supply runtime identity only where the provider has a defined runtime policy. A new durable retirement format requires corresponding ledger and recovery validation. Use the factory contract specs to verify selection, activation, metadata, and unsupported outcomes. The mock provider runs without a WhatsApp link or external network.


## QR pairing

See [QR pairing and browser login](qr-pairing.md) for the login sequence, client lifecycle, recovery rules and verification procedure.
