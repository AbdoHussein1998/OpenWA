> **Current delivery behavior (27 December 2026).** The WebSocket carries a validated segment basename and byte offset. The sanitized envelope stays in the spool. Storage levels, redaction and record limits apply before notification. See [streaming and shutdown](10-realtime-streaming-and-shutdown.md).

# Phase 2 — schema, configuration and sanitization

## Scope

This phase adds a versioned normalized log envelope, independent storage filtering, bounded error serialization and security hardening before either sink. It does not implement operational context propagation (Phase 3), priority queues/crash persistence (Phase 4), rolling indexed storage (Phase 5), archive migration (Phase 6), or additional subsystem instrumentation.

## Event contract

`ApplicationLogEntry` is retained for compatibility with unversioned records; `ApplicationLogEntryV2` requires schemaVersion=2, processId, sequenceNumber, component and eventType. Existing event names are preserved if syntactically valid. Unstructured legacy calls receive eventType=application.log. Component currently follows sanitized logger context. Sequence is process-local, increases across logger instances, and is not a distributed ordering guarantee. Event ID, timestamp, boot ID, instance ID, level, source, actor and request identity are constructed by the logger. Actor identity is obtained from the existing request context; an actor type supplied by a call site without authenticated context is not proof of identity.

Canonical keys are reserved even if absent. Operational fields are promoted only after validation. Metadata cannot replace the normalized envelope. Existing noncanonical metadata remains at the top level as well as in `metadata`, unless it must be removed to fit the record ceiling. Phase 3 will generate and propagate operational identifiers rather than relying on call sites. Existing request attribution behavior is retained. Legacy `trace` is kept when possible, and a separately supplied error is not replaced by trace.

## Sanitization

- Redact secret-named fields recursively, omit unknown text/array strings, omit binary data, skip dangerous object keys, and avoid evaluating arbitrary metadata getters and object string coercion. Guard native Error.stack access (Node 22 exposes it as a lazy accessor).
- Preserve safe browser/provider/version/platform/signal tokens. Treat new canonical IDs as bounded identifier tokens; malformed identifiers are omitted rather than truncated into a potentially different identity.
- Redact known credential patterns, quoted credential assignments, URL credentials/query strings, CDP/WebSocket URLs, private keys, JWTs and known QR/blob patterns. Strip control characters except newline/tab/carriage return. Free-form diagnostic messages and stack traces are still pattern-redacted, not a guarantee of recognizing every secret or personal-data format. Never pass raw payloads, authentication state or credentials to the logger. Existing raw console/third-party output paths are out of scope.
- Cause depth, shared stack byte budget, metadata depth, per-object keys, array length, node count and input text size are bounded. Cyclic causes receive a marker. The record ceiling applies before console and storage fanout; extreme events preserve canonical identity/root error ahead of duplicated metadata or trace. Writer applies the same bound defensively and rejects an oversized direct entry if it still does not fit.

## Storage and API compatibility

Storage threshold defaults to `trace` (all levels `fatal` through `trace` are captured into the spool and persisted in the shared `data` database unless explicitly narrowed via `LOG_STORAGE_LEVEL`). Console threshold remains managed by the existing `LOG_LEVEL`/Infrastructure code. Database storage uses the shared `data` TypeORM connection (PostgreSQL or SQLite) with camelCase entity columns matching `Session` and `Message`. `archiveLevel` is widened from a literal trace to a string/level because an operator can now select another threshold; downstream clients with an exact literal type may need to widen it too. Existing archive readers consume JSON, not a strict V2-only schema.

## Limitations and follow-up

The source archive contains no package manifest, lockfile, full build/test configuration or frontend. Standalone verification and isolated strict core type checking are not full integration validation. Actual latency, throughput, privacy against application-specific raw strings and third-party outputs, and frontend compatibility require verification in the real deployment. A lower storage threshold may filter some existing DEBUG lifecycle events; maintain trace until Phase 7 classifies essential evidence. The current writer still drops events under overload and uses UTC daily files; these are deliberately unchanged until Phase 4. A rolling 24-hour query is not implemented yet.
