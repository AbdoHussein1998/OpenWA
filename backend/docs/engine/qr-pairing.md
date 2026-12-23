# QR pairing and browser login

[Architecture](architecture.md) · [Classes and contracts](classes.md) · [Workflow](workflow.md)

Implementation contract `engine-provider-v1` · 23 December 2026 · whatsapp-web.js 1.34.8 · Brave

## Incident and evidence

The supplied log covers different attempts on a direct session. Two early attempts failed during DNS resolution of web.whatsapp.com with `net::ERR_NAME_NOT_RESOLVED`. In a later attempt Brave opened the page but the login wait expired after 90 seconds. The Start request returned HTTP 504 with `ENGINE_AUTH_TIMEOUT`. The browser process was then terminated and its profile lease released.

A separate reproduction on the same session found a visible 228 × 228 WhatsApp QR canvas while the application remained in initialization. WhatsApp Web reported build `2.3000.1060514021`. The page module loader listed `WAWebSocketModel` with an unresolved dependency through `WAWebAddMeContactAction` to `WAWebBackendRuntime`. The library waits for the socket state before installing its QR listener. This explains why a fresh browser could work while the saved profile showed a timeout. The reproduction does not establish the cause of the earlier DNS outages.

## Responsibilities

| Component | Responsibility |
| --- | --- |
| [Sessions](../../../frontend/src/pages/Sessions.tsx) | Start the selected session, display the code and switch to progress after linking. |
| [useSessionPairing](../../../frontend/src/hooks/useSessionPairing.ts) | Fetch an initial code when ready, accept pushed rotations and discard late responses. |
| [SessionService](../../src/modules/session/session.service.ts) | Apply ownership rules and return the current QR through the authenticated API. |
| [WwebjsLifecycle](../../src/engine/adapters/wwebjs-lifecycle.ts) | Own the browser client, encode the QR and reject stale callbacks after teardown or authentication. |
| [Rendered QR adapter](../../src/engine/adapters/wwebjs-rendered-qr.ts) | Observe the visible WhatsApp pairing reference if the library cannot see its socket model yet. |
| [Session engine event wiring](../../src/modules/session/session-engine-event-wiring.ts) | Publish the existing session QR event through the configured delivery channels. |
| [WwebjsReadyReconcile](../../src/engine/adapters/wwebjs-reconcile.ts) | Check identity, synchronization, runtime and event listener readiness before reporting Ready. |

## Pair a phone

1. Open [Sessions](http://localhost:2886/sessions) on the local dashboard. Confirm the session name and route. For a stopped session, choose **Start** once. For `qr_ready`, choose **Show QR** directly.
2. On the account owner's phone, open WhatsApp → **Linked devices** → **Link a device**. Scan the latest image and keep the session running while WhatsApp synchronizes.
3. Confirm **Ready** for the expected account. A scan can still leave OpenWA waiting for synchronization or the browser event bridge.
4. Treat the QR as a temporary login credential. Keep images, references, API keys and webhook bodies out of logs and tickets. Restrict access to dashboard clients and configured QR webhook receivers.

## Request and event workflow

```mermaid
sequenceDiagram
    actor Owner
    participant UI as Sessions
    participant API as Session service
    participant Engine as WwebjsLifecycle
    participant WA as WhatsApp Web
    Owner->>UI: Start
    UI->>API: POST /api/sessions/:sessionId/start
    API->>Engine: Start permitted runtime
    Engine->>WA: Open session profile
    alt Socket available
        Engine->>WA: Run native client injection
        WA-->>Engine: Native QR or existing login
    else Visible pairing canvas before socket
        WA-->>Engine: Changed pairing reference
        Engine->>Engine: Emit existing client QR event
    end
    opt Pairing required
        Engine-->>API: Encoded PNG and qr_ready
        API-->>UI: session:qr rotations
        UI->>API: GET /api/sessions/:sessionId/qr
        UI-->>Owner: Show latest code
        Owner->>WA: Link device using phone
    end
    WA-->>Engine: Socket available and authenticated
    Engine->>Engine: Clear QR and check synchronization
    Engine-->>API: Ready after runtime checks pass
    UI->>API: GET /api/sessions/:sessionId
    API-->>UI: Current session status
```

Start may return an initializing session before the first image. The hook accepts updates for the selected session and ignores superseded requests. The server also dispatches `session.qr` to configured webhooks. Existing endpoints, database schema and proxy eligibility rules remain unchanged.

## Browser lifecycle and limits

- The directly launched browser installs the adapter before `client.initialize()`. It wraps the library's internal `inject` method and preserves navigation handling. Managed CDP, Baileys and live proxy routing are outside this verification.
- Each injection checks the login view every 400 ms for up to 12 seconds before the first code. A socket state immediately selects native injection. If neither signal appears, native injection resumes with existing timeout handling.
- The fallback reads a visible canvas inside a `data-ref` element only at `https://web.whatsapp.com`. It requires 80–2048 characters with at least four comma-separated parts and no whitespace or control characters. These checks validate shape only. WhatsApp determines whether a code is current.
- After the first code the adapter checks every second for a changed reference or the native socket. It ignores repeats. A new injection supersedes the previous check. Teardown cancels the timer and restores the original method. The lifecycle checks the source client and state again after asynchronous PNG encoding.
- If the socket never loads, linking may stall even after a code appears. Authentication clears the image. Only the normal readiness checks can promote the session to Ready.

## Post-scan recovery on a read-only API

On 23 December the phone owner scanned a code for the direct session `ssssss`. The dashboard reached **Account identity loaded**. The submitted log ends before the readiness deadline. Live inspection subsequently showed `CONNECTED`, `hasSynced=true` and the chat list, while `window.WWebJS` and the message callback were absent. Invoking the existing sync handler on that linked page surfaced `ENOENT: no such file or directory, mkdir './.wwebjs_cache/'`. The container rejected directory creation because its root filesystem was read-only. After the readiness deadline OpenWA stopped the browser and retained the profile.

### Why the progress display stopped

In whatsapp-web.js 1.34.8, omitting the version cache option selects the local HTML cache. During the sync callback the library announces authentication, then attempts to persist the WhatsApp Web HTML before loading utilities and attaching listeners. The identity observed by the page probe can therefore appear in the dashboard even when this callback fails. Increasing login timeouts cannot make the cache directory writable.

### Version selection and storage

[WwebjsLifecycle](../../src/engine/adapters/wwebjs-lifecycle.ts) uses `browserVersionOptions` in both local browser and managed CDP client construction. [Version resolution](../../src/engine/wa-web-version.ts) continues to decide whether a remote pin applies.

| Resolved choice | Cache used | Expected behavior |
| --- | --- | --- |
| Native selection, including `WWEBJS_WEB_VERSION=off` | `none` | Load the first-party page without writing a local HTML snapshot. |
| Automatic or explicit remote pin | `remote` | Preserve the resolved build and remote path. |
| Eligible direct retry without an automatic pin | `none` | Use the same native options as an unpinned first attempt. |

The HTML cache is separate from the browser profile. Keep the API root read-only and retain the existing data volume. No profile deletion, permission expansion or new mount is required.

### Recovery and acceptance

1. Confirm that the account is linked and check whether the session has already reached Ready. Never repeatedly restart an active sync. If the same failure occurred, deploy the corrected API after draining active sessions.
2. Start the failed session once with its original data volume. If WhatsApp still trusts the profile, the session resumes without a scan. If it requests a code, follow the phone procedure above.
3. Observe `runtime_connected`, `identity_ready`, `event_bridge_ready` and `ready`. A short listener setup delay can occur. Confirm `GET /api/sessions/:sessionId` reports `ready` and the dashboard exits pairing. Never force a Ready state based on identity alone.
4. If setup stalls again, check the actual runtime error, cache type, sync flag and listener attachment for that browser generation. Do not copy account identifiers, QR references or chat contents into diagnostics.

The rebuilt local API resumed the same saved session without a second scan. The API recorded bridge readiness at sequence 493 and Ready at 495, followed by session readiness at 498. The page reported a connected socket and stream, completed sync, loaded utilities and the installed message callback. This verifies direct connection recovery. End-to-end delivery, managed CDP and proxy routing remain separate checks.

## Configuration and troubleshooting

| Observation | Check and recovery |
| --- | --- |
| `ERR_NAME_NOT_RESOLVED` | Check DNS inside the API container using the command below. Restore DNS and outbound access before retrying. |
| HTTP 504 with `ENGINE_AUTH_TIMEOUT` | Check browser launch and the login build. Local `WWEBJS_AUTH_TIMEOUT_MS=90000` allows 90 seconds. The default is 30 seconds. The outer initialization budget is the greater of 60 seconds and the login window plus 30 seconds. |
| Code changes before scanning | Use the newest image. If it expires, reopen Show QR and check the session state. Restart only an unlinked, stalled session after confirming nobody else is pairing it. Preserve its profile. |
| API shows `qr_ready` but the modal stays empty | Check authenticated QR endpoint access and WebSocket delivery for the same session. Check the response type without copying the body. |
| Phone linked but session still authenticating | Check identity, sync and bridge events. The default `WWEBJS_READY_TIMEOUT_MS` is 240000. Allow sync to complete. Avoid repeated starts and profile deletion. |
| Proxy route rejected | Check route eligibility separately. The 50-second proxy test and a reachable TCP port do not establish WhatsApp access. This incident used a direct session. |

Local `WWEBJS_WEB_VERSION=off` uses native version selection. Local environment overrides are outside source control.

## Verification and maintenance

Run from the repository root with Docker Compose available.

```powershell
docker compose ps al-hakim-api
docker compose exec -T al-hakim-api node -e "require('node:dns').promises.lookup('web.whatsapp.com').then(() => console.log('DNS OK'))"
docker build --target builder -t openwa-login-qr:local ./backend
docker run --rm --init --network none openwa-login-qr:local node_modules/.bin/jest --runInBand --silent src/engine/adapters/wwebjs-rendered-qr.spec.ts src/engine/adapters/wwebjs-reconcile.spec.ts src/engine/engine-init-timeout.spec.ts
docker run --rm --init --network none openwa-login-qr:local node_modules/.bin/jest --runInBand --silent src/engine/adapters/whatsapp-web-js.adapter.spec.ts -t "native login without writing|automatically pinned socket-state|preserves .* on a socket-state"
```

| Check on 23 December 2026 | Result |
| --- | --- |
| Adapter, reconciliation and timeout suites | 31 tests passed across three suites. Cases include native delegation, rotation, duplicate suppression, teardown, missing canvas and origin checks. |
| Disposable profile in the API container | Generated a code in about 20 seconds. |
| Existing direct session after API rebuild | Reached `qr_ready` in about six seconds. The authenticated QR endpoint served a PNG data URL. The saved profile was preserved. |
| Phone scan, synchronization and Ready | Confirmed on the subsequent direct session after the cache correction. No message was sent. |
| Native cache, pin and retry checks | Four passed. The broader adapter suite moved from 480 to 481 passing tests with the same 91 failing test names. |

When upgrading whatsapp-web.js, inspect `Client.inject`, navigation handling, the socket model and the login DOM. Repeat both fresh and saved profile checks. Test a real scan with an authorized phone, confirm Ready and reopen the dashboard to check that no obsolete QR remains. Remove the wrapper when native injection reliably handles both profiles.

For rollback, drain active sessions first. The local API tag `openwa-al-hakim-api:before-sync-cache` retains QR recovery but can reintroduce the cache failure. The older `openwa-al-hakim-api:before-rendered-qr` also predates the canvas fallback. Confirm the intended tag exists before selecting it as the Compose API image and recreating only that service without rebuilding. Verify health and session state.

