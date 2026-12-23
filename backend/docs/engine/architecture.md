# WhatsApp engine architecture

Baseline commit `803f7f66865123f2622bab28750f212ef8adddef`. Implementation contract revision `engine-provider-v1`.

`EngineModule` builds the provider list under `ENGINE_PROVIDERS`. `EngineProviderCatalog` validates the list and indexes it by stable provider ID. `EngineFactory` resolves the global `engine.type` setting, initializes the existing browser selection service, and registers the provider instances with the plugin loader. The loader merges configuration and activates only the selected provider. The default is `whatsapp-web.js`. An unknown provider or failed activation prevents startup.

The provider owns adapter construction, capability metadata, runtime identity, and known auth namespaces. The browser provider still supplies the browser runtime for WhatsApp Web.js through `WwebjsBrowserPreparation` and the V3 registry. Baileys uses its socket and multi-file auth store. Reads of provider capabilities and runtime identity perform no engine launch. The operational engine contract continues to use neutral WhatsApp IDs such as `@c.us`, `@g.us`, and `@lid`.

`SessionEngineLifecycle` continues to own lifecycle intent, attempt admission, initialization, reconnect, retirement, and state projection. `SessionService` is the business façade and `EngineRegistry` is the singleton live and quarantined handle registry. A retirement handle reports its result from local adapter teardown. The session owner validates the reference and commits retirement against the durable reservation. An unsettled launch or uncertain retirement retains its obligation.

The factory validates the session name, normalizes legacy routing inputs, and passes only the session name, UUID, effective route, and route admission callback. The callback revalidates the owner's route at the I/O boundary. Provider runtime descriptors carry the existing identity key and supported ledger kind. Existing network evidence checks still govern egress admission.

Only the active provider prepares its auth directory. Explicit credential purge covers known namespaces of every registered provider, including inactive providers. It checks configured and persisted roots and historical managed browser namespaces. Prior custom roots removed from configuration are outside that inventory. Cross-process recovery and durable backup and restore require the runtime and storage workstreams. Both built-in providers currently report cross-process recovery as unsupported.


## QR pairing

See [QR pairing and browser login](qr-pairing.md) for the login sequence, client lifecycle, recovery rules and verification procedure.
