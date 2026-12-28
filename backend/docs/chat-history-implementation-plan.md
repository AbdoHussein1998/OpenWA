# Chat history implementation roadmap

**Status** Proposed for implementation. No application code, configuration, schema or tests have changed as part of this plan. Inspection baseline is the working tree at Git revision `7059524f`, including local changes. All paths are repository-relative. Keep existing uncommitted logging, documentation and locale work intact.

## Product contract

| Operation | Authorized users | Result | Limit |
| --- | --- | --- | --- |
| Open a chat | Existing permitted chat readers | Latest 300 distinct available messages, stored data first | No manual quota |
| Load 500 older | Admin and Operator with access to the session | Prepend up to 500 messages strictly before the displayed boundary | One accepted start per session every 180 seconds AND three per session and conversation in a rolling 86,400 seconds |
| Refetch | Admin and Operator with access to the session | Force one fresh engine request with `limit=300`, merge it into the current view | One accepted start per session and conversation every 600 seconds |
| Fetch All | Nobody | No button, endpoint, loop, scheduled job or quota | Excluded |

All actors and browser tabs share the same limits. A Refetch does not consume an Older slot, and vice versa. Session A never delays session B. Only one manual operation may run in a session across both actions. No automatic retry of a WhatsApp call.

**Decision to confirm before implementation.** Use the explicit three-click requirement for the baseline. Each accepted Older click counts, including a page satisfied entirely from the database. The subsequent suggestion to exempt local reads was not approved. Under that alternative, admit a fully local page without spending either Older limit and check both limits immediately before any engine fallback. This also changes button availability during cooldown. Ship one policy, without a user-selectable bypass. Tests below assume the strict rule.

**Other proposed defaults.** Count accepted attempts from their start, including timeouts and empty engine responses. Do not charge rejected requests, malformed or stale cursors, offline/unsupported engine calls rejected before admission, or a known local end with no possible engine work. A timed-out call might already have reached WhatsApp. Retain consumed slots across reloads and restarts. Keep the current 2,000-message live ceiling and existing media limits. More than 2,000 stored messages remain readable in pages over time. An available page can be shorter than 500. No count is a promise of complete WhatsApp history or protection against an account restriction.

### Example with two users on the same session

| Server time | Request | Expected outcome |
| --- | --- | --- |
| 10:00 | Admin, chat A, Older | Accepted, two A slots left. With contiguous history the target goes from 300 to 800 |
| 10:01 | Operator, chat B, Older | 429, retry at 10:03. B still has three slots |
| 10:01 | Operator, chat A, Refetch | Allowed if idle. Request exactly 300. Next Refetch for A at 10:11 |
| 10:03 and 10:06 | Operator then Admin, chat A, Older | Targets 1,300 then 1,800 if no intervening messages or gaps |
| 10:09 | Either user, chat A, Older | 429 until 10:00 next day. B may use the session |
| Next day 10:00 | Chat A, Older | One slot restored. A live window may reach 2,000, yielding at most 200 additional rows in this example |

## Architecture verified in the repository

| Current path | Consequence for the design |
| --- | --- |
| `frontend/src/hooks/useChatMessages.ts`, `frontend/src/services/api.ts` | React Query currently runs two 100-row requests in parallel with a first-result preview. Cache keys contain session and chat, stale time is infinite and garbage collection is five minutes. WebSocket resubscription invalidates cached slices. Preserve early rendering and recovery. |
| `backend/src/modules/message/message.controller.ts`, `backend/src/modules/message/message.service.ts` | The stored list has offset pagination, a 50 default, a 100 ceiling, descending createdAt order, JID alias expansion and an inline media budget. Live history defaults to 50, caps ordinary reads at 100 and supports `deep=true` up to 2,000 without media. Merely changing frontend constants fails. |
| `backend/src/engine/interfaces/whatsapp-engine.interface.ts`, `backend/src/engine/adapters/wwebjs-messaging.ts`, `backend/src/engine/adapters/baileys.adapter.ts` | WhatsApp Web JS calls `chat.fetchMessages({ limit })`. This is a latest-window request with no older-than cursor. The abort signal is checked during mapping after that call. Baileys returns unsupported for this operation. No new adapter or engine interface is needed. |
| `backend/src/modules/session/message-history-projector.ts`, `backend/src/modules/session/message-projector.service.ts`, `backend/src/modules/message/entities/message.entity.ts` | The importer filters invalid/status/opted-out disappearing rows, de-duplicates IDs in memory, checks the database in chunks of 400, stamps historical time and uses conflict-ignore against unique (sessionId, waMessageId). The existing inserted counter counts attempted rows under races. History never replays live notifications. |
| `frontend/src/utils/chatMessages.ts`, `frontend/src/components/chats/ChatThread.tsx` | The merge key is waMessageId with local ID fallback. DB metadata wins. Keep the 100-payload memory cap and existing per-message download for persisted bytes. A history placeholder does not guarantee downloadable media. |
| `backend/src/modules/auth/guards/api-key.guard.ts`, `backend/src/modules/access-control/session-tenant-access.service.ts`, `backend/src/modules/access-control/policies/role-capability.policy.ts` | A legacy Operator requirement also admits Team Leaders. CHAT_READ and CHAT_OPERATE are broader than the manual-action audience. Keep session scope independent of the new capability. HistoricalSessionRead is for stored reads only. |
| `backend/src/database/data-entities.ts`, `backend/src/database/migration-files.ts`, `backend/src/app.module.ts` | The data connection discovers message entities and timestamped migrations automatically. Support SQLite and PostgreSQL. Do not change the main database or enable synchronize. |

### Scope and compatibility boundary

The proposed limits govern the new dashboard manual actions and direct HTTP calls to them. The existing `GET /sessions/:sessionId/messages/:chatId/history` accepts custom limits and deep reads under CHAT_READ. The `MessageHistory` tool in `backend/src/core/agent-tools/tools/message.tools.ts` calls MessageService directly. `backend/src/core/plugins/plugin-capability-context.ts` uses a separate engine path. These integrations can still request history independently. Hiding buttons cannot enforce an account-wide traffic limit.

**Release decision** Keep those contracts unchanged for this dashboard rollout unless policy requires all raw history access to be restricted. Before release, inventory credentials that can invoke the older interfaces. If the manual quotas must govern all equivalent requests, block release until an explicit compatibility change is approved. That change would require routing raw REST and tool requests through the same authorization and reservation service, defining how arbitrary limits and media requests are classified, and reviewing plugin access separately. Do not silently break SDKs or claim global protection. Do not expose a new unrestricted `limit`, `deep`, `force` or `includeMedia` escape hatch.

## Phase 1 — Fix the contract and authorization boundary

**Objectives** Define one enforceable policy, stable API shapes and a deterministic test oracle before adding persistence.

**Dependencies** Confirm the quota interpretation above and the legacy API boundary. Record baseline test failures separately. Use existing NestJS, TypeORM, React Query, Jest and Node test tooling. No new runtime packages.

**Implementation tasks**

- [ ] Add `CHAT_HISTORY_MANAGE` to the capability enum and grant only Admin and Operator. Verify all five roles explicitly. Require ordinary session authorization on every live action, including status. Use the authenticated principal ID from CurrentApiKey. Never trust actor, role, session ownership or timestamps in the body.
- [ ] Centralize policy constants 300, 500, 2,000, 180 s, 600 s, 86,400 s and three accepted Older starts. Implement pure eligibility functions using a supplied clock. Return independent reasons, slot count and retry times. A busy session blocks both buttons regardless of the time left.
- [ ] Define the following routes under `/sessions/:sessionId/messages/:chatId`. Encode each path component. Validate individual and group JIDs, reject status, broadcast and channel identifiers and invalid input. Reuse the project's WA identity parsing. Validate bodies with the global validation pipeline.

| Route | Purpose and access |
| --- | --- |
| GET `window` | CHAT_READ plus HistoricalSessionRead. DB-only latest 300 with opaque oldest cursor and whether earlier stored rows exist. No caller-supplied depth |
| POST `window/fill` | CHAT_READ, live session only. Server rechecks whether the stored window is short, suppresses repeated attempts and requests at most 300. No force mode |
| GET `history-actions` | CHAT_HISTORY_MANAGE. Return availability, constraints and quota state without contacting WhatsApp |
| POST `history-actions/older` | CHAT_HISTORY_MANAGE. Accept only a validated oldest cursor. Return up to 500 older stored rows after any authorized backfill |
| POST `history-actions/refetch` | CHAT_HISTORY_MANAGE. Fixed engine parameter 300, no caller-selected depth. Return the fresh batch merged with its stored counterparts |

- [ ] Define window responses with `messages`, `oldestCursor`, `hasOlderStored`, `source`, `outcome` and optional `limits`. Return stored rows in the existing ChatMessage shape. For transient engine-only results use a separate typed `history` array mapped by mapEngineHistoryMessage. Do not place raw engine objects in the DB-row array.
- [ ] Return `serverNow`, `olderSessionUntil`, `olderRemaining24h`, `nextOlderSlotAt`, `refetchUntil`, `busy`, `liveSupported`, `liveReady` and `blockedReason` as appropriate. Use UTC ISO timestamps or null. GET status is cheap and reads no message bodies. Keep generic API throttles distinguishable from manual quotas.

**Existing files to modify**

- `backend/src/modules/auth/capabilities/api-capability.ts` — declare the dedicated capability.
- `backend/src/modules/access-control/policies/role-capability.policy.ts` — grant it to exactly two roles.
- `backend/src/modules/access-control/policies/role-capability.policy.spec.ts` — assert the full role matrix.

**New files to create**

- `backend/src/modules/message/chat-history.policy.ts` — constants, reason codes, deadline calculations and policy types.
- `backend/src/modules/message/chat-history.policy.spec.ts` — table-driven timing and scope cases.
- `backend/src/modules/message/dto/chat-history-actions.dto.ts` — validated input and documented Swagger response classes using existing message types.

**Testing and validation**

- [ ] Test one millisecond before, at and after each boundary. Simulate a session delay extending beyond a chat slot expiry and the reverse. Test same IDs under different sessions.
- [ ] Run backend Jest focused on `role-capability.policy`, `role-coverage` and `chat-history.policy`. Compile the backend. Proceed only when a Team Leader cannot obtain the new capability through legacy role inheritance.

**Deliverables** Reviewed contract, permission matrix and executable policy tests. No live routes enabled yet.

## Phase 2 — Durable quotas, mutual exclusion and audit data

**Objectives** Make admission atomic across operators, processes, tabs and restarts without holding a transaction open during WhatsApp I/O.

**Dependencies** Phase 1 policy. A disposable SQLite file and isolated PostgreSQL database for real concurrency tests. Follow the short SQLite write reservation pattern in `backend/src/modules/teamleader/agent-template-quota.service.ts` while using the **data** connection.

**Implementation tasks**

- [ ] Create a session guard row keyed by sessionId with active operation UUID, lease expiry and optional upstream pause deadline/reason. Create an attempt table keyed by operation UUID with sessionId, normalized chat key, action, actor ID, start and finish, state, source, requested depth, returned count, result code, optional returned oldest row UUID for continuation, and elapsed time. Use UTC integer epoch milliseconds with safe bigint conversion. Never store the API key secret, message bodies, attachments or raw provider errors.
- [ ] Index attempts by (sessionId, action, startedAt), (sessionId, chatKey, action, startedAt) and completion time for cleanup. Keep history independent of session deletion. Match column types to both drivers. Use an additive migration with a reversible down path and check the proposed timestamp is still free.
- [ ] Derive the same conversation key for the phone dialects and known LID mappings. Preserve group IDs verbatim. Query currently equivalent aliases for prior attempts, including previously unresolved LIDs. Never manufacture a phone from LID digits. Keep the actual engine chat ID separate.
- [ ] Within a short transaction create the guard row if missing and lock it. PostgreSQL uses conflict-safe insert and SELECT FOR UPDATE. SQLite serializes the shared connection and uses BEGIN IMMEDIATE with bounded retries for lock acquisition only. Capture server time after lock acquisition. Re-evaluate eligibility inside the lock. Use one transaction manager or runner for every statement.
- [ ] Reject an active lease first. Older uses the latest session Older start plus 180 s and all accepted chat Older starts in `(now − 24h, now]`. If three are present the next slot opens at the oldest plus 24h. Return the later applicable deadline. Refetch uses only that chat's last Refetch plus 600 s. No midnight reset. Rejections never insert a charged attempt.
- [ ] For an accepted action insert the attempt and claim the guard in the same commit. Use an initial 120 s lease renewed every 30 s while work is outstanding. A DB-only accepted Older page counts under the strict policy. Automatic fills use the same guard with a distinct action and no manual charge. Never queue background retries.
- [ ] Finalize by operation UUID, update outcome and release only a matching guard. On lease loss discard late results before persistence. Reclaim abandoned rows as interrupted while retaining charges. If ownership or engine completion is uncertain, fail closed until verified or the session engine is retired. Keep a local in-flight reference for calls that outlive the HTTP request.
- [ ] Keep recent completed attempts for a proposed seven days and prune in bounded indexed batches on a periodic maintenance pass. Preserve every active or unresolved record and all rows inside the quota horizon. Emit sanitized events through the existing logger, including denials and recovery. Use the existing log retention policy for longer investigation.

**Existing files to modify**

- `backend/src/modules/message/message.module.ts` — register both entities on data and the admission service.
- `backend/src/database/data-entities.spec.ts` — verify both entities load on data only.

**New files to create**

- `backend/src/modules/message/entities/chat-history-guard.entity.ts` — session lease and provider pause.
- `backend/src/modules/message/entities/chat-history-attempt.entity.ts` — indexed attempt records.
- `backend/src/database/migrations/1798043600000-AddChatHistoryControls.ts` — both tables and indexes for SQLite and PostgreSQL.
- `backend/src/modules/message/chat-history-admission.service.ts` — reserve, observe, renew, finish, reclaim and prune.
- `backend/src/modules/message/chat-history-admission.service.spec.ts` — clock, crash, cleanup and race tests on both drivers.

**Testing and validation**

- [ ] Migrate empty and pre-populated test databases up, down and up. Verify data preservation and run the existing migration-drift gate without weakening its snapshot.
- [ ] Race two independent database connections on the final slot and across different chats in one session. Exactly one starts. Verify other sessions proceed, rejected attempts cost nothing and stale completions cannot unlock a newer operation.
- [ ] Simulate a restart, expired leases, upstream pause, out-of-order completion and a long call that exceeds three minutes. Confirm transactions finish before I/O. Test alias resolution before and after a LID mapping appears.

**Deliverables** Durable admission service, migration, privacy-conscious audit records and evidence of concurrency safety.

## Phase 3 — Stored windows, backfill and duplicate prevention

**Objectives** Produce stable 300-row openings and 500-row older pages, minimize engine calls, and preserve the existing history persistence rules.

**Dependencies** Phase 2 admission. Use the existing Message repository, LidMappingStoreService, MessageProjector, EngineRegistry, ConfigService and SessionRestrictionStore. Keep the existing public getMessages and getChatHistory contracts.

**Implementation tasks**

- [ ] Add an internal stored-window query to MessageService. Reuse resolveJidCandidates and the same session filter as getMessages. Use descending (createdAt, id) order with a strict lexicographic before predicate. Fetch page size plus one to detect more stored rows. Use bounded chunks of at most 100 when hydrating large metadata and spend one aggregate inline-media budget across the final response. Return older pages with inline base64 omitted. Do not modify offset semantics for existing callers.
- [ ] Use the oldest returned persisted row UUID as an opaque cursor. Resolve it under the authorized session and chat before performing any work. Use its exact database timestamp in the predicate, preserving driver precision and the UUID tie-breaker. Reject foreign or missing anchors without revealing another chat. Keep cursor order independent of the frontend display sort. With no stored rows permit an explicit empty-window sentinel only after verifying the window is empty.
- [ ] For a request that would increase live depth, verify the cursor is the current initial window boundary or a boundary from an authorized successful Older attempt for this principal and conversation. Return a stale-window error before charging if the first boundary moved due to new arrivals. Refresh the stored window and let the user retry. For the optional continuation design expose the latest such successful cursor in status as resumeCursor, expiring with attempt retention. Do not return another actor's cursor.
- [ ] Opening always reads the newest 300 from the database first. If 300 exist, skip live fill. When fewer exist, return the preview immediately. An eligible fill rechecks the count under admission and consults the latest fill attempt. Coalesce concurrent calls and suppress further fills for that chat for ten minutes after an attempt, including an empty result. This proposed automatic suppression is distinct from the manual Refetch cooldown. Disabled or unsupported live reads must leave DB access intact.
- [ ] On confirmed WebSocket resubscription refresh the latest stored window and merge it into the existing slice. A DB reread recovers missed UI events already persisted by the backend. If a known engine outage may have left a gap even in a full window, use the explicit Refetch action. Never turn route remounts into forced live fetches.
- [ ] Older first reads up to 500 strictly earlier rows. If the page is full, spend only the accepted click, return the page and issue zero engine requests. Otherwise calculate the current stored rank of the anchor (newer rows plus the anchor) within that conversation. Request `min(2000, rank + 500)` once if the engine can extend the window. The rank includes new arrivals and must not come from a browser count or a daily attempt counter. Example: 300 newer/current rows and 200 already stored earlier rows still need an 800-wide live window.
- [ ] If rank already reaches 2,000, return earlier stored rows only. If none exist, report the ceiling without making a futile request. If live history is unavailable but some earlier rows exist, serve that partial page. Distinguish local exhaustion, unsupported provider, live ceiling and no additional results. A sparse DB or retention policy may distort rank. Never loop until 500 are found or assert the entire conversation is complete.
- [ ] After a successful backfill, rerun the same before-cursor query and use its new oldest row for the next page. Newer rows returned by overlapping live windows must not appear as older rows. Partial backfills may discover gaps above the cursor. Refresh the recent window on the next normal sync. Persisted rows survive page reloads. A fresh uncached opening shows the latest 300 again. See Phase 5 for the proposed continuation decision under strict counting.
- [ ] Refetch always passes exactly 300 to the live adapter, even after three Older actions. Never issue a second request for overflow. If the engine returns extra valid rows, persist and merge them. Keep all older rows in the current cache. Re-read overlapping stored rows for authoritative delivery status, edits, revocations and media.
- [ ] Add an internal operation that calls the existing engine contract with media off and an AbortSignal. Share the persistence helper with the existing live method while preserving that method's array response, optional media and best-effort behavior. Verify the exact engine instance is still live and the lease is valid before storing results. For a persistence error return a partial outcome and available stored rows. Do not advance a cursor past unsaved rows or report them saved.
- [ ] Reuse the projector unchanged. A repeated (sessionId, waMessageId) is one message even if history and the live event race. Distinct IDs with identical text both survive. Never match on body or timestamp alone. Keep ID-less local pending rows by local UUID. Exclude unidentifiable engine rows from durable history and preserve the ephemeral policy. Never overwrite a newer live edit with an older snapshot. Audit returned and visible counts separately. Do not use attempted insert counts as exact new-row totals.
- [ ] Use the configured engine type from the backend, EngineRegistry readiness and SessionRestrictionStore.get. For Baileys allow stored paging only. Deny unsupported live work before charging. Stop further engine calls on explicit provider restrictions. Respect an upstream retry deadline where supplied. For confirmed restrictions without an expiry, persist a pause until reviewed. Document a conditional administrative clearance procedure in Phase 6. Do not mistake local 429 responses for provider restrictions.
- [ ] Use a bounded HTTP wait, initially 60 seconds subject to deployed proxy timeouts. On timeout or disconnect signal abort and skip retries. The underlying WhatsApp Web fetch can continue. Maintain the guard until settlement or confirmed engine retirement, then reconcile the attempt. Never release simply because the browser navigated away.

**Existing files to modify**

- `backend/src/modules/message/message.service.ts` — internal scoped cursor reads, rank, alias resolution for quota identity and shared live fetch/persist result.
- `backend/src/modules/message/message.service.spec.ts` — query order, cursor isolation, budgets and unchanged legacy clamps.
- `backend/src/modules/message/message-history-backfill.spec.ts` — persistence failures, duplicate delivery and absence of live dispatch.
- `backend/src/modules/session/session.module.ts` — export the existing SessionRestrictionStore singleton. Do not construct a second store.
- `backend/src/modules/message/message.module.ts` — provide the orchestration service.

**New files to create**

- `backend/src/modules/message/chat-history.service.ts` — window, fill, status, Older and Refetch orchestration with admission, provider checks and outcome mapping.
- `backend/src/modules/message/chat-history.service.spec.ts` — fake engine, real policy, controlled clock and window fixtures.

**Testing and validation**

- [ ] Seed 0, 1, 299, 300, 800, 1,300, 1,800, 2,000 and 2,500 rows. Assert actual adapter calls, arguments and zero-call local cases. Verify the 2,000 ceiling applies only to live requests.
- [ ] Exercise identical timestamps across a page boundary, a concurrent arrival, partial overlap, a deleted anchor, alias changes, duplicate WebSocket delivery, pending sends, group authors, omitted media, ephemeral opt-out and same text with distinct IDs.
- [ ] Exercise unsupported engine, stale engine replacement, rate warnings, timeout followed by late resolution and partial database writes. Run the existing message-history-projector and message-projector.service tests. Require zero historical webhook or WebSocket redispatch.

**Deliverables** Tested, bounded history orchestration with no extra provider requests on complete local pages and no changes to the engine protocol.

## Phase 4 — HTTP integration and denial handling

**Objectives** Expose only the agreed dashboard operations and prove backend enforcement independently of the UI.

**Dependencies** Phases 1–3, global validation, real API key guard and existing exception handling.

**Implementation tasks**

- [ ] Register a dedicated controller alongside MessageController. Use the same sessionId route parameter and the paths in Phase 1. Bind the new DTOs, CurrentApiKey and explicit capabilities. Only GET window receives HistoricalSessionRead. All other routes require a live session record. Exclude status and channels regardless of browser input.
- [ ] Annotate Swagger with success shapes and typed errors. Return 200 for accepted synchronous results, including partial or empty pages. Use 400 for malformed input, 403 for insufficient rights, 409 for busy, unavailable or stale window, 429 for quota limits, 501 for unsupported live history and 504 for timeout. Use the existing scoped missing-session behavior. Return stable codes such as HISTORY_SESSION_COOLDOWN, HISTORY_CHAT_QUOTA and HISTORY_REFETCH_COOLDOWN.
- [ ] For timed denials return Retry-After rounded up to whole seconds plus JSON retryAfterSeconds, code and a refreshed limits snapshot. Ensure the frontend can fall back to GET status if error serialization drops the snapshot. Set private no-store response caching. Forward response-close signals and prevent duplicate work after disconnect.
- [ ] Make live-read decisions and audit records on the server. GET status never initiates a fetch or consumes quota. All failed authorization and validation checks must occur before reservation. Prevent users from changing limits by sending unknown body or query fields.

**Existing files to modify**

- `backend/src/modules/message/message.module.ts` — register the new controller after the services are ready.

**New files to create**

- `backend/src/modules/message/chat-history.controller.ts` — HTTP and OpenAPI bindings, request cancellation and response codes.
- `backend/src/modules/message/chat-history.controller.spec.ts` — decorator metadata, parameter parsing, headers and response tests.
- `backend/test/chat-history-actions.e2e-spec.ts` — real HTTP guard and database tests with stubbed WhatsApp, following the session-scope suite.

**Testing and validation**

- [ ] Exercise Admin, Operator, Viewer, Team Leader and Agent, scoped keys, foreign sessions, deleted sessions and invalid cursors. Verify retained history remains readable only through authorized stored routes. Issue direct HTTP requests without the frontend.
- [ ] Race different users on one session. Verify busy while active, correct 429 deadlines after completion and immediate independence of another session. Confirm one refused action never spends another chat's quota.
- [ ] Verify the original list, history, agent tool and media routes retain their contracts, including existing defaults. Verify ordinary message sends, incoming events and read receipts continue during a long operation.

**Deliverables** Version-compatible dashboard endpoints, verified denial semantics and reproducible end-to-end tests.

## Phase 5 — Dashboard cache, controls and scroll behavior

**Objectives** Deliver two accessible controls for Admin and Operator, fast opening for all authorized readers and stable reading positions during history updates.

**Dependencies** Phase 4 response and error contracts. Retain React Query and the existing socket subscription, optimistic send, message update and media paths.

**Implementation tasks**

- [ ] Add typed API methods for the five routes. Use the existing request helper, URL encoding and AbortSignal. Preserve the public legacy methods and existing error mapping. Manual POST mutations use retry false. No automatic repeated engine call on React remount, reconnect, focus, double click or mutation error.
- [ ] Change useChatMessages to read the 300-row window first, publish the stored preview and call fill only for a short live-session window. Render an empty success separately from a failed read. Skip fill for archived sessions. Keep the preview if fill fails and expose a non-blocking warning. Never invoke the old unrestricted history endpoint as an error fallback.
- [ ] Keep the existing message array and messagesQueryKey contract for socket, ACK and optimistic writers. Store page cursor, last outcome and availability separately by session and chat. On completion update the captured key only, merge against the latest cache contents and ignore superseded generations. Never replace expanded history on Refetch or WebSocket invalidation. Prevent a slow window response from erasing an intervening live event or edit.
- [ ] Merge by waMessageId with local UUID fallback. Keep richer stored media, status, authors and pending fields. Respect newer edits and revoked rows. Sort stably with a deterministic ID tie-breaker. Preserve the 100-payload cache cap independent of the 300-message window. Use existing omitted media download only for stored bytes. Display unavailable feedback on a missing attachment.
- [ ] Scope the status query to authorized actors with a selected chat. Cache session busy and Older deadlines across chat switches, keep remaining slots and Refetch deadlines per chat. Invalidate session status after each action or rejection, revalidate on focus, chat change and deadline expiry. Use serverNow to correct countdown drift. Tick locally once a second, with no per-second HTTP polling. A second operator can race stale UI, so server checks always win.
- [ ] Render **Load 500 older · 3/3** and **Refetch** inside the active chat header. No Fetch All. Hide both and skip status requests for other roles, channels and statuses. Do not request the Admin-only infrastructure engine endpoint for Operator. Show disabled reasons for busy, cooldown, daily exhaustion, live unsupported, restrictions and no more rows. Permit stored-only Older pages when available. Give accessible labels, keyboard focus and localized status feedback without announcing every countdown tick.
- [ ] Before prepending capture the first visible bubble's data-wa-message-id or stable local fallback and pixel offset at commit time. After render adjust scrollTop by its geometry delta in a layout effect, with a height-delta fallback. Do not fight the existing bottom pin, late-media handling, user scrolling, search-hit jump or a chat switch. Key scroll memory by session and chat.
- [ ] **Proposed continuation for strict limits** After cache eviction, offer a localized “Continue from last position” option beside Older only if status contains a valid resumeCursor for this actor. Default to the latest 300. Selecting the option only changes which boundary the next Older click uses. It sends no request. Use the same charged action, mark any gap visibly, and retain the existing scroll-to-bottom affordance. Without this option revisiting the first three stored pages can consume every slot each day. Under the local exemption alternative omit continuation and page through stored messages freely.
- [ ] Keep the selected continuation in actor-scoped React Query state cleared by the existing logout cleanup. Test a different actor, invalidated cursor and expired attempt. Revert to the current window on invalid resume without charging a slot. No additional manual fetch button or browser persistence.

**Existing files to modify**

- `frontend/src/services/api.ts` — window, status, mutation clients and typed results.
- `frontend/src/hooks/useChatMessages.ts` — database-first preview, fill, merge, socket recovery and window metadata.
- `frontend/src/utils/chatMessages.ts` and `frontend/src/utils/chatMessages.test.ts` — deterministic merge, media and duplicate regressions.
- `frontend/src/hooks/useChatScrollPosition.ts` and `frontend/src/hooks/useChatScrollPosition.test.ts` — anchor restore and geometry tests.
- `frontend/src/pages/Chats.tsx` — role check, selected session/chat wiring, header and lifecycle integration.
- `frontend/src/pages/Chats.css` — responsive header, disabled states, gap marker, focus and RTL styling.
- `frontend/src/components/chats/ChatThread.tsx` — stable fallback anchor and clearly separated resumed history segment. Reuse existing media handling.
- `frontend/src/pages/Chats.test.ts` — replace parallel-history fetch mocks and preview assumptions, preserve leave/cancellation assertions and test both controls.
- Each of the following existing locale files receives the same new action, delay, quota, partial, resume, error and accessibility keys with translated values.
  - `frontend/src/i18n/locales/ar.json`, `frontend/src/i18n/locales/de.json`, `frontend/src/i18n/locales/en.json`
  - `frontend/src/i18n/locales/es.json`, `frontend/src/i18n/locales/fr.json`, `frontend/src/i18n/locales/he.json`
  - `frontend/src/i18n/locales/it.json`, `frontend/src/i18n/locales/ko.json`, `frontend/src/i18n/locales/pt-BR.json`
  - `frontend/src/i18n/locales/te.json`, `frontend/src/i18n/locales/tr.json`, `frontend/src/i18n/locales/zh-CN.json`, `frontend/src/i18n/locales/zh-HK.json`

**New files to create**

- `frontend/src/hooks/useChatHistoryActions.ts` — status reconciliation, mutation lifecycle, session deadlines and resume handling.
- `frontend/src/hooks/useChatHistoryActions.test.ts` — fake clock and request-state tests.
- `frontend/src/components/chats/ChatHistoryActions.tsx` — presentation of the two controls and status text.

**Testing and validation**

- [ ] Test each role and archived, offline and unsupported sessions. Confirm exactly two controls on permitted chat headers. Check rapid clicks, other tabs, session changes, returning after cache eviction, exhausted quotas, timer drift and network uncertainty. Ensure no unwanted engine requests.
- [ ] Simulate 300 → 800 → 1,300 → 1,800, then Refetch 300 and confirm older rows remain. Repeat with a partial response and simultaneous socket edits, revocations and ACKs. Verify repeated IDs appear once.
- [ ] In a real browser check the anchor remains in place when media loads. Check keyboard navigation, mobile width, Arabic RTL, English, pending messages, search jumps and gap markers. Verify no sensitive data remains after sign-out.
- [ ] Run frontend typecheck, locale parity, Node tests and production build before proceeding.

**Deliverables** Two role-gated controls, durable server-backed limits, responsive localized states and stable message history during refresh.

## Phase 6 — End-to-end acceptance, rollout and rollback

**Objectives** Prove the complete behavior under realistic concurrency and document recovery before deployment.

**Dependencies** Phases 1–5 complete, approved quota and resume decisions, migration backup and a test environment disconnected from production WhatsApp accounts.

**Implementation tasks**

- [ ] Publish the dashboard contract, strict counting policy, supported engines, old API boundary, retention rules and operator troubleshooting. Record the actual commands and test results for each database driver. Include how to inspect a paused guard, confirm the provider restriction has cleared, verify no operation remains live, and conditionally clear only that pause under authorized maintenance. Preserve quotas, audit the action and avoid an extra UI control.
- [ ] Compare an instrumented fake engine before and after. Track engine calls per opening and manual action, duration, busy and quota rejections, incomplete pages, storage failures, late completions and lease recovery. Keep identifiers and message content out of metric labels. A single engine call can involve multiple internal WhatsApp loads.
- [ ] Check peak process memory, response size and browser rendering for media-heavy 300 and 500 pages. Check query plans for the session, JID and cursor predicates before adding any indexes beyond the planned guard and attempt indexes. Verify production proxy deadlines against the chosen wait budget.
- [ ] Back up data, apply the data migration once, deploy the backend to all workers, verify routes and status, then release the frontend to a pilot group. Avoid mixed workers with missing endpoints. Monitor for permission regressions, provider warnings, elevated memory and duplicated rows. Do not load-test a real account.
- [ ] Roll back the frontend first, drain in-flight calls, then revert backend binaries if necessary. Preserve additive tables and active quotas through ordinary rollback. Run a down migration only after backup and explicit approval to discard recent operation state. Never delete messages as part of rollback.

**Existing files to modify**

- `backend/README.md` — document the new endpoint contract, role scope, limitations and link to the runbook.
- `backend/docs/05-database-design.md` — document the two data tables, indexes, lifetimes and migration order.
- `frontend/README.md` — describe the two buttons, cooldowns, partial results, resume and media limitations.

**New files to create**

- `backend/docs/chat-history-operations.md` — deployment checklist, test matrix, diagnostic fields, provider pause recovery, rollback and evidence template.

**Testing and validation**

Use the repository's package scripts from the indicated package directory. These are future verification commands. Run migration commands only on isolated test databases during validation.

| Directory | Command | Required evidence |
| --- | --- | --- |
| backend | `npm run build` | NestJS compiles and dependency injection boots in the e2e suite |
| backend | `npm test -- --runInBand chat-history message.service message-history message-projector role-capability role-coverage data-entities migration-drift message.tools` | Policy, projector, alias, legacy, authorization and schema tests pass |
| backend | `npm run test:e2e -- --runInBand chat-history-actions session-scope sqlite-chain-boot` | Real guards, migration boot and concurrent HTTP behavior |
| backend | `npm run migration:show`, `npm run migration:run`, `npm run migration:revert`, then `npm run migration:run` | Latest migration identified, reversible and repeatable on disposable SQLite and PostgreSQL databases |
| backend | `npm run test:pg-smoke` plus the new admission suite configured against isolated PostgreSQL | Existing smoke gate and dedicated race tests both pass. Smoke alone does not test quotas |
| frontend | `npm run typecheck`, `npm run i18n:check`, `npm test`, `npm run build` | Typed clients, all locales, component behavior and production bundle pass |

- [ ] Repeat the two-user example with time advanced by a controlled clock. Restart the backend mid-cooldown, switch browser, change session and verify daily slots return independently.
- [ ] Capture an acceptance trace showing no WhatsApp call for a complete local opening, one bounded call on a short opening, one 300 call per accepted Refetch and at most one bounded engine call per Older. Verify denials produce zero engine calls and that no Fetch All path exists in the new feature.
- [ ] Exercise crash recovery and rollback on staging. Verify audit records have no secrets or message content. Record baseline failures separately and resolve every new regression before rollout.

**Deliverables** Signed-off acceptance results, release and recovery instructions, migration evidence, updated operator documentation and an explicit record of the legacy integration boundary.

## Completion checklist

- [ ] Confirm quota charging, manual versus global API scope, resume behavior and proposed operational timeouts before coding.
- [ ] Complete each phase's verification gate in order. Keep changes limited to the listed files. If repository checks reveal a generated contract or registration requirement, amend the inventory before changing it.
- [ ] Confirm no new dependency, engine replacement, bulk media downloader, Fetch All control or automated deep-fetch loop was introduced.
- [ ] Verify every acceptance case and record any remaining operational limitation before enabling the controls.



