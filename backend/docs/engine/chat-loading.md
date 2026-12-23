# Chat loading and navigation

[Architecture](architecture.md) · [Workflow](workflow.md) · [QR pairing](qr-pairing.md)

## Incident on 23 December 2026

Docker logs recorded repeated Puppeteer protocol timeouts in `getChats` while the browser remained responsive. Nine chat-list requests finished in roughly 3.5 seconds after the stall. The logs contain no completed room history requests in that interval. They establish a sidebar bottleneck but do not measure browser paint time.

The library's full chat enumeration refreshes group metadata and can fetch missing messages per row. The live profile contained 169 chats including 60 groups. The dashboard could request the list on session selection, subscription confirmation and incoming events.

## Request workflow

| Component | Behavior |
| --- | --- |
| [Chats](../../../frontend/src/pages/Chats.tsx) | Share a pending list request for the selected session. Keep the sidebar visible on background refresh. Abort obsolete requests on session change or unmount. |
| [WwebjsChats](../../src/engine/adapters/wwebjs-chats.ts) | Check readiness and share a pending read for the same client. Read only loaded sidebar fields from WhatsApp Web. Fall back to the library if the collection API is unavailable. Release the pending promise on success or failure. |
| [Session service](../../src/modules/session/session.service.ts) | Apply existing session checks, timestamp ordering and pagination. |
| [Message hook](../../../frontend/src/hooks/useChatMessages.ts) | Fetch stored rows and WhatsApp history concurrently. Display the first nonempty slice while waiting. Merge both sources using the existing database precedence and media cap. Keep partial previews outside the completed query cache. |
| [API client](../../../frontend/src/services/api.ts) | Forward cancellation to fetch when the last observer leaves. This releases the frontend request. Server work already started can continue. |

Some sidebar previews can be empty when WhatsApp has not loaded the last message. Media previews use captions. Opening a room still requests its message history. No new storage or schema change is required.

## Verification

Both production images built successfully. Three local authenticated list requests returned 169 rows in 121, 28 and 29 ms. For one already-read room the database returned zero rows in 16 ms and WhatsApp returned eight in 123 ms. These are API samples on one profile. They exclude network transit to the user's browser and rendering.

The [backend regression](../../src/engine/adapters/wwebjs-chats.spec.ts) checks concurrent reads, client replacement and fallback. The [dashboard regression](../../../frontend/src/pages/Chats.test.ts) holds history open, checks that the stored message is visible, unmounts the page and confirms cancellation. Run the frontend checks from the frontend directory with Node 24.

```powershell
node --experimental-strip-types --test src/pages/Chats.test.ts src/utils/chatMessages.test.ts src/utils/chatList.test.ts
```

After deployment verify the live browser and a successful list response even when the persisted session status says Ready. Stop active sessions cleanly before future container replacements. Never remove a profile lock while its owner may still be running. The previous API and dashboard images carry the local tag `before-chat-list` for rollback.
